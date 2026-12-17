import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getModel } from "@super-pi/ai/compat";
import { MAX_DECODED_AUDIO_BYTES, reserveAudioBytes } from "@super-pi/ai";
import { createToolDefinition, getDefaultToolNames, allToolNames } from "../packages/coding-agent/src/core/tools/index.ts";
import { createReadMediaToolDefinition, mediaLimits } from "../packages/coding-agent/src/core/tools/read-media.ts";
import { SessionExecutionPolicy } from "../packages/coding-agent/src/core/execution-policy.ts";
import { createExtensionRuntime } from "../packages/coding-agent/src/core/extensions/loader.ts";
import { MAX_CODEMODE_AUDIO_CHARS } from "../packages/coding-agent/src/core/codemode-result.ts";
import { WorkspaceSandboxTools } from "../packages/coding-agent/src/core/sandbox/workspace-tools.ts";
import { nativeFileSession, sandboxFileSession } from "./helpers/sandbox-file-session.ts";
import { fixtureWav } from "./helpers/media-wav.ts";
import { timedVideo } from "./helpers/media-video.ts";

const model = getModel("openai-codex", "gpt-6.3-astra");
const file = "语音 fixture.bin";
const clip = { path: file, mode: "clip" as const, start: 0.15, end: 0.25 };
const metadata = { path: file, mode: "info" as const };

async function workspace(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "media-read-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	await mkdir(cwd);
	const bytes = fixtureWav();
	await writeFile(join(cwd, file), bytes);
	return { root, cwd, bytes };
}

function checkClip(res: any, original: Buffer) {
	assert.equal(res.isError ?? false, false);
	assert.equal(res.details.snapshot, undefined);
	assert.equal(res.details.channels, 2);
	assert.equal(res.details.sampleRate, 8000);
	assert.equal(res.details.durationSeconds, original.readUInt32LE(56) / 32000);
	assert.equal(res.details.endSeconds, 0.25);
	assert.equal(res.content.length, 2);
	const audio = res.content[1];
	assert.equal(audio.type, "audio");
	assert.equal(audio.source, file);
	assert.equal(audio.startSeconds, 0.15);
	assert.equal(audio.durationSeconds, 0.1);
	assert.equal(reserveAudioBytes(audio), 4800);
	const wav = Buffer.from(audio.data, "base64");
	assert.equal(wav.length, 3244);
	assert.deepEqual(wav.subarray(44), original.subarray(60 + 1200 * 4, 60 + 2000 * 4));
	assert.equal(wav.includes("private"), false);
	assert.doesNotMatch(JSON.stringify([res.details, res.content[0]]), /UklG/);
}

test("read_media is discoverable, inactive by default and bound to read policy with versioned PCM windows", async t => {
	const { cwd, bytes } = await workspace(t);
	assert.ok(allToolNames.has("read_media"));
	assert.ok(!getDefaultToolNames().includes("read_media"));
	const f = nativeFileSession(cwd);
	t.after(() => f.close());
	f.ctx.model = model;
	const defs = { read_media: createToolDefinition("read_media", cwd) };
	const info = await f.invoke(defs, "read_media", { ...metadata });
	assert.equal(info.content.length, 1);
	assert.match(info.details.version, /^[0-9a-f]{64}$/);
	const first = await f.invoke(defs, "read_media", { ...clip, version: info.details.version });
	checkClip(first, bytes);
	assert.equal(mediaLimits(f.ctx, "clip").remaining, MAX_DECODED_AUDIO_BYTES);
	f.manager.appendMessage({ role: "toolResult", toolCallId: "one", toolName: "read_media", isError: false,
		content: first.content, timestamp: 3 });
	assert.equal(mediaLimits(f.ctx, "clip").remaining, MAX_DECODED_AUDIO_BYTES - 4800);
	for (const target of [getModel("openai", "gpt-6.3-astra"), { ...model, baseUrl: "https://example.invalid" }]) {
		f.ctx.model = target;
		const other = await f.invoke(defs, "read_media", { ...clip });
		assert.equal(other.content.length, 1);
		assert.match(other.content[0].text, /No audio sent/);
	}
	f.ctx.model = model;
	await rename(join(cwd, file), join(cwd, "old"));
	await writeFile(join(cwd, file), bytes);
	await assert.rejects(f.invoke(defs, "read_media", { ...clip, version: info.details.version }), /changed/i);
	checkClip(await f.invoke(defs, "read_media", { ...clip }), bytes);
});

test("a new literal spelling cannot redirect or invalidate an approved media read", async t => {
	const { cwd, bytes } = await workspace(t);
	const f = nativeFileSession(cwd);
	t.after(() => f.close());
	f.ctx.model = model;
	const definition = createReadMediaToolDefinition(cwd);
	const input = { ...clip, path: file.replace(" ", "\u3000") };
	const event = { type: "tool_call", toolCallId: "media", toolName: "read_media", input } as const;
	const grant = await f.policy.authorize(event, f.ctx, definition);
	const later = Buffer.from(bytes);
	later.fill(0, 60);
	try {
		grant.consume(input, "media", "read_media");
		await writeFile(join(cwd, input.path), later);
		const result = await definition.execute("media", input, undefined, undefined, f.ctx);
		assert.deepEqual(Buffer.from((result.content[1] as any).data, "base64").subarray(44),
			bytes.subarray(60 + 1200 * 4, 60 + 2000 * 4));
	} finally { grant.release(); }
	const next = await f.invoke({ read_media: definition }, "read_media", { ...input });
	assert.deepEqual(Buffer.from(next.content[1].data, "base64").subarray(44), Buffer.alloc(3200));
});

test("read denies, changed grants, cancellation, bad intervals and a remote read owner all fail closed", async t => {
	const { cwd, bytes } = await workspace(t);
	const f = nativeFileSession(cwd);
	t.after(() => f.close());
	f.ctx.model = model;
	const definition = createReadMediaToolDefinition(cwd);
	const runtime = createExtensionRuntime();
	const policy = new SessionExecutionPolicy(runtime, "trusted-host",
		{ rules: [{ tool: "read_media", decision: "allow" }, { tool: "read", decision: "deny" }] }, "host-write");
	t.after(async () => { policy.dispose(); await runtime.executionBoundary.dispose(); });
	const event = { type: "tool_call", toolCallId: "media", toolName: "read_media", input: { ...clip } } as const;
	await assert.rejects(policy.authorize(event, f.ctx, definition), /blocked|denied|禁止|拒绝/i);
	const grant = await f.policy.authorize(event, f.ctx, definition);
	try {
		grant.consume(event.input, event.toolCallId, event.toolName);
		await rename(join(cwd, file), join(cwd, "original"));
		const { symlink } = await import("node:fs/promises");
		await mkdir(join(cwd, "folder"));
		await writeFile(join(cwd, "folder", file), bytes);
		if (process.platform !== "win32") {
			await symlink(join(cwd, "folder", file), join(cwd, file));
			await assert.rejects(definition.execute("media", event.input, undefined, undefined, f.ctx), /changed/);
		} else {
			Object.assign(event.input, { path: "folder/" + file });
			await assert.rejects(definition.execute("media", event.input, undefined, undefined, f.ctx), /changed/);
		}
	} finally { grant.release(); }
	const args = { ...clip, path: "original" };
	await assert.rejects(definition.execute("cancel", args, AbortSignal.abort(), undefined, f.ctx), /abort/i);
	for (const start of [-1, NaN, Infinity, 0.25, 0.5]) {
		await assert.rejects(definition.execute("bad", { ...args, start }, undefined, undefined, f.ctx), /interval/);
	}
	await assert.rejects(createReadMediaToolDefinition(cwd, true).execute("remote", args, undefined, undefined, f.ctx), /backend/);
	assert.deepEqual(await readFile(join(cwd, "original")), bytes);
});

test("malformed WAV, non-media and oversized clips stop before disclosure", async t => {
	const { cwd, bytes } = await workspace(t);
	const tool = createReadMediaToolDefinition(cwd);
	const ctx = { model } as any;
	for (const b of [bytes.subarray(0, -1), Buffer.from("Ordinary text")]) {
		await writeFile(join(cwd, file), b);
		await assert.rejects(tool.execute("bad", clip, undefined, undefined, ctx), /WAV|Unrecognized/);
	}
	await writeFile(join(cwd, file), Buffer.from("00000018667479706d70343200000000", "hex"));
	const info = await tool.execute("info", metadata, undefined, undefined, ctx);
	assert.match(JSON.stringify(info.content), /MP4 family/);
	await assert.rejects(tool.execute("video", clip, undefined, undefined, ctx), /decoder/);
	const length = Math.floor(MAX_CODEMODE_AUDIO_CHARS / 4) * 3;
	bytes.writeUInt32LE(52 + length, 4); bytes.writeUInt32LE(length, 56);
	await writeFile(join(cwd, file), bytes);
	const { truncate } = await import("node:fs/promises");
	await truncate(join(cwd, file), 60 + length);
	await assert.rejects(tool.execute("large", { ...clip, start: 0, end: undefined }, undefined, undefined, ctx), /shorter interval/);
	checkClip(await tool.execute("small", clip, undefined, undefined, ctx), bytes);
});

for (const mode of ["read-only", "sandbox-write"] as const) test("live MXC media " + mode, {
	skip: process.platform !== "win32" || process.env.SUPERPI_MXC_LIVE !== "1", timeout: 60000,
}, async t => {
	const { cwd, bytes, root } = await workspace(t);
	const runtimeDir = join(root, "runtime");
	await mkdir(runtimeDir);
	await writeFile(join(root, "outside.wav"), bytes);
	const decode = process.env.SUPERPI_MEDIA_LIVE === "1";
	if (decode) timedVideo(cwd);
	if (decode) execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=f=600:r=16000:d=1",
		"-c:a", "flac", join(cwd, "tone.flac")], { windowsHide: true });
	const f = sandboxFileSession(cwd, mode);
	f.ctx.model = model;
	const owner = new WorkspaceSandboxTools(cwd, runtimeDir, mode, () => f.runtime, { network: "disabled" });
	const defs = owner.install({});
	for (const definition of Object.values(defs)) f.policy.registerDefinition(definition);
	try {
		const info = await f.invoke(defs, "read_media", { ...metadata });
		assert.equal(info.details.nativeWav, true, info.content[0].text);
		assert.equal(info.details.snapshot, undefined);
		const result = await f.invoke(defs, "read_media", { ...clip, version: info.details.version });
		assert.equal(result.details.sandbox, true, result.content[0].text);
		checkClip(result, bytes);
		assert.equal(owner.diagnostics.ownedArtifacts, 0);
		await assert.rejects(f.invoke(defs, "read_media", { ...clip, path: "../outside.wav" }), /workspace|sandbox|outside|工作区/i);
		if (decode) {
			const path = "tone.flac";
			const meta = await f.invoke(defs, "read_media", { ...metadata, path });
			assert.equal(meta.details.tracks?.[0].sampleRate, 16000, meta.content[0].text);
			const out = await f.invoke(defs, "read_media", { ...clip, path, version: meta.details.version });
			assert.equal(out.details?.sandbox, true, out.content[0].text);
			const pcm = Buffer.from(out.content[1].data, "base64");
			assert.equal(pcm.length, 3244);
			let count = 0;
			for (let i = 46; i < pcm.length; i += 2) if (pcm.readInt16LE(i) > 0 && pcm.readInt16LE(i - 2) <= 0) count++;
			assert.ok(Math.abs(count - 60) <= 1, String(count));
			const video = await f.invoke(defs, "read_media", { ...clip, path: "timed.mkv", start: 0.1, end: 0.6, fps: 30, audio: true });
			assert.equal(video.details?.sandbox, true, video.content[0].text);
			assert.equal(video.content.filter((p: any) => p.type === "image").length, 15);
			assert.equal(video.content.at(-1)?.type, "audio");
			assert.equal(video.details.startSeconds, 0.2);
			assert.equal(video.details.video.frames[0].seconds, 0.1);
			assert.equal(owner.diagnostics.ownedArtifacts, 0);
		}
		assert.equal(owner.diagnostics.ownedArtifacts, 0);
	} finally {
		await owner.close();
		await f.close();
	}
});
