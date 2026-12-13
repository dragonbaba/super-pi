import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { getModel } from "@super-pi/ai/compat";
import type { MediaInfo } from "../packages/coding-agent/src/utils/local-media.mjs";
import { createReadMediaToolDefinition } from "../packages/coding-agent/src/core/tools/read-media.ts";
import { fixtureWav } from "./helpers/media-wav.ts";

const model = getModel("openai-codex", "gpt-6.3-astra");
const info = { path: "track.mp3", mode: "info" as const };
const clip = { ...info, mode: "clip" as const, start: 0.25, end: 0.5, audioTrack: 3 };
const tracks = { format: { duration: "1" }, streams: [
	{ index: 0, codec_type: "audio", sample_rate: "44100", channels: 2 },
	{ index: 1, codec_type: "video", disposition: { attached_pic: 1 } },
	{ index: 3, codec_type: "audio", sample_rate: "48000", channels: 1, tags: { title: "private title" } },
] };
const input = Buffer.from("664c6143000000220000000000000000", "hex");

function fake(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "media-decoder-"));
	const cwd = join(root, "workspace"), bin = join(root, "bin");
	const programs = new Map<string, string>();
	const oldPath = process.env.PATH, oldCwd = process.cwd();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		process.chdir(oldCwd);
		if (oldPath === undefined) delete process.env.PATH;
		else process.env.PATH = oldPath;
		rmSync(root, { recursive: true, force: true });
	});
	for (const folder of [cwd, bin]) {
		mkdirSync(folder);
		for (const name of ["ffmpeg", "ffprobe"]) {
			const program = join(folder, process.platform === "win32" ? name + ".exe" : name);
			writeFileSync(program, "fixture");
			chmodSync(program, 0o755);
			if (folder === bin) programs.set(name, realpathSync.native(program));
		}
	}
	process.chdir(cwd);
	// A short runner TEMP path or a differently cased PATH can resolve to a long canonical executable.
	process.env.PATH = [".", cwd, process.platform === "win32" ? join(root, "BIN") : bin].join(delimiter);
	const filename = join(cwd, info.path);
	writeFileSync(filename, input);
	const state = { kills: 0, calls: 0, output: Buffer.alloc(8000, 11), probe: JSON.stringify(tracks),
		onProbe: undefined as (() => void) | undefined, cancel: undefined as AbortController | undefined };
	t.mock.method(childProcess, "spawn", (program: string, args: string[], options: any) => {
		state.calls++;
		const probe = args.includes("-show_entries");
		assert.equal(program, programs.get(probe ? "ffprobe" : "ffmpeg"), "only the expected installed program can run");
		assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "fd");
		assert.equal(args[args.indexOf("-i") + 1], "fd:");
		assert.ok(!args.includes(info.path) && !args.includes(filename));
		assert.ok(!args[args.indexOf("-format_whitelist") + 1]!.includes("hls"));
		assert.equal(options.env.PATH, undefined);
		assert.equal(options.env.FFREPORT, undefined);
		assert.equal(options.shell, undefined);
		const header = Buffer.alloc(4);
		readSync(options.stdio[0], header, 0, 4, null);
		assert.equal(header.toString(), "fLaC", "each descriptor starts at zero");
		if (!probe) {
			assert.equal(args[args.indexOf("-map") + 1], "0:3");
			assert.ok(args.some(a => a.includes("start_sample=4000:end_sample=8000")));
		}
		const stdout = new EventEmitter(), child = Object.assign(new EventEmitter(), {
			stdout, exitCode: null, killed: false,
			kill() { child.killed = true; state.kills++; queueMicrotask(() => child.emit("close", null)); },
		});
		queueMicrotask(() => {
			if (probe) state.onProbe?.();
			else if (state.cancel) { state.cancel.abort(); return; }
			stdout.emit("data", probe ? Buffer.from(state.probe) : state.output);
			if (!child.killed) child.emit("close", 0);
		});
		return child;
	});
	syncBuiltinESMExports();
	const tool = createReadMediaToolDefinition(cwd);
	return { cwd, filename, state, async execute(args: any, signal?: AbortSignal, target = model) {
		const result = await tool.execute("fixture", args, signal, undefined, { model: target } as any);
		return { ...result, details: result.details as MediaInfo };
	} };
}

test("only the authorized fd enters an installed decoder and only numeric media facts leave it", async t => {
	const { state, execute } = fake(t);
	for (const end of [0, 0.1, Infinity, NaN]) await assert.rejects(execute({ ...clip, end }), /interval/);
	assert.equal(state.calls, 0);
	const result = await execute(info);
	assert.equal(result.details?.tracks?.length, 2);
	assert.doesNotMatch(JSON.stringify(result), /private title/);
	const read = await execute({ ...clip, version: result.details?.version });
	assert.equal(read.details?.audioTrack, 3);
	assert.equal(read.details?.clipSeconds, 0.25);
	const audio = read.content[1]!;
	assert.equal(audio.type, "audio");
	assert.deepEqual(Buffer.from(audio.data, "base64").subarray(44), state.output);
	state.output = Buffer.alloc(3200);
	const shorter = await execute(clip);
	assert.equal(shorter.details?.short, true);
	assert.equal(shorter.details?.endSeconds, 0.35);
	assert.match(JSON.stringify(shorter.content[0]), /before the requested endpoint/);
	await assert.rejects(execute({ ...clip, audioTrack: 1 }), /No matching/);
	const onlyInfo = await execute(clip, undefined, { ...model, baseUrl: "https://example.invalid" });
	assert.equal(onlyInfo.content.length, 1);
	assert.equal(state.calls, 7);
});

test("missing tools and invalid probes retain header info without external file fallback", async t => {
	const { cwd, state, execute } = fake(t);
	const installed = process.env.PATH;
	process.env.PATH = cwd;
	assert.equal((await execute(info)).details?.decoder, "missing");
	await assert.rejects(execute(clip), /decoder unavailable/);
	writeFileSync(join(cwd, "native.mp3"), fixtureWav());
	assert.equal((await execute({ ...clip, path: "native.mp3", audioTrack: 0 })).content[1]?.type, "audio");
	assert.equal(state.calls, 0);
	process.env.PATH = installed;
	state.probe = "bad metadata";
	assert.equal((await execute(info)).details?.decoder, "probe failed");
	state.probe = "x".repeat(1024 * 1024);
	await assert.rejects(execute(clip), /decoder failed/);
	assert.equal(state.kills, 1);
});

test("abort and oversize stop the child, changed files abort before decoding, next call can recover", async t => {
	const { filename, state, execute } = fake(t);
	state.cancel = new AbortController();
	await assert.rejects(execute(clip, state.cancel.signal), /abort/i);
	assert.equal(state.kills, 1);
	state.cancel = undefined;
	state.output = Buffer.alloc(8002);
	await assert.rejects(execute(clip), /decoder failed/);
	assert.equal(state.kills, 2);
	state.output = Buffer.alloc(8000);
	state.onProbe = () => writeFileSync(filename, Buffer.concat([input, input]));
	await assert.rejects(execute(clip), /changed/);
	assert.equal(state.calls, 5);
	state.onProbe = undefined;
	assert.equal((await execute(clip)).content[1]?.type, "audio");
	assert.equal(state.calls, 7);
});

test("installed FFmpeg decodes six audio fixtures and separates two tracks", {
	skip: process.env.SUPERPI_MEDIA_LIVE !== "1", timeout: 60000,
}, async t => {
	const cwd = mkdtempSync(join(tmpdir(), "media-ffmpeg-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const tool = createReadMediaToolDefinition(cwd);
	const ctx = { model } as any;
	for (const [ext, codec] of [["flac", "flac"], ["m4a", "aac"], ["aac", "aac"], ["mp3", "libmp3lame"],
		["ogg", "libvorbis"], ["mka", "flac"]]) {
		const path = "test." + ext;
		const multi = ext === "mka";
		const inputs = ["-f", "lavfi", "-i", "sine=f=600:r=16000:d=1"];
		if (multi) inputs.push("-f", "lavfi", "-i", "sine=f=1200:r=16000:d=1", "-map", "0:a", "-map", "1:a");
		childProcess.execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...inputs, "-metadata", "title=private title",
			"-c:a", codec!, join(cwd, path)], { windowsHide: true });
		const metadata = await tool.execute("info", { ...info, path }, undefined, undefined, ctx);
		const details = metadata.details as MediaInfo;
		assert.equal(details.tracks?.length, multi ? 2 : 1, path);
		assert.doesNotMatch(JSON.stringify(metadata), /private title/);
		const result = await tool.execute("test", { ...clip, path, version: details.version, audioTrack: multi ? 1 : 0 }, undefined, undefined, ctx);
		const audio = result.content[1]!;
		assert.equal(audio.type, "audio");
		const pcm = Buffer.from(audio.data, "base64");
		assert.equal(pcm.length, 8044);
		assert.equal(pcm.readUInt32LE(24), 16000);
		let crossings = 0;
		for (let i = 46; i < pcm.length; i += 2) if (pcm.readInt16LE(i) > 0 && pcm.readInt16LE(i - 2) <= 0) crossings++;
		assert.ok(Math.abs(crossings - (multi ? 300 : 150)) <= 1, path + " " + crossings);
	}
});
