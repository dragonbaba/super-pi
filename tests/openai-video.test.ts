import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createVideoSession, VIDEO_INLINE_LIMIT, type ClientVideo, type VideoOptions } from "../packages/ai/src/api/openai-video.ts";
import { MAX_DECODED_AUDIO_BYTES } from "@super-pi/ai";
import { openOpenAIVideo } from "@super-pi/coding-agent/openai-video";
import { fixtureWav } from "./helpers/media-wav.ts";
import { generateMedia, timedVideo } from "./helpers/media-video.ts";

type Json = Record<string, any>;
const answer = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] }];
const checkpoint = { type: "compaction", encrypted_content: "opaque" };
const metadata = { width: 192, height: 108, source_fps: 30, duration_seconds: 2, has_audio: true };
const audio = { type: "audio", mimeType: "audio/wav", startSeconds: 0, durationSeconds: 1, data: fixtureWav().toString("base64") } as const;
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "kept" };
const options = { maxRequests: 3 };
function meta(id: string, key = "metadata") {
	return { type: "video_metadata_call", execution: "client", call_id: key, video_id: id };
}
function read(id: string, key: string, more: Json = {}) {
	return { type: "video_read_call", id: "vrc_" + key, call_id: key, video_id: id, status: "completed", compression: 0.05,
		start_seconds: 0, end_seconds: 1, modalities: ["audio"], ...more };
}
function response(output: unknown[]) {
	return Response.json({ object: "response", id: "test", status: "completed", output });
}

function transport(handle: (body: Json, url: string, n: number, id: string) => Response | Promise<Response>) {
	const sent: Json[] = [], wire: number[] = [], reported: number[] = [];
	let id = "";
	const api: VideoOptions = { apiKey: "offline", onRequestBodyBytes(bytes) { reported.push(bytes); }, fetch: async (url, init) => {
		assert.equal(init?.redirect, "error");
		assert.ok(typeof init.body === "string");
		wire.push(Buffer.byteLength(init.body));
		const body = JSON.parse(init.body);
		const endpoint = String(url);
		assert.match(endpoint, /^https:\/\/api\.openai\.com\/v1\/responses(?:\/compact)?$/);
		if (!sent.length) id = body.input[0].content[1].video_id;
		sent.push(body);
		return handle(body, endpoint, sent.length, id);
	} };
	return { api, sent, wire, reported };
}

test("client video replays reasoning and ordered output, compacts safely and restores a lost reference", async t => {
	const f = transport((body, url, n, id) => {
		if (n === 1) return response([reasoning, meta(id), read(id, "one")]);
		if (n === 2) return response([read(id, "two")]);
		if (url.endsWith("/compact")) return Response.json({ object: "response.compaction", output: n === 4 ? [...body.input, checkpoint] : [checkpoint] });
		return response(answer);
	});
	const remaining: number[][] = [];
	const session = createVideoSession(f.api, { metadata, async read(_selection, _signal, bytes, inline) {
		remaining.push([bytes, inline]); return { audio };
	} });
	t.after(() => session.close());
	assert.equal(await session.ask("inspect", options), "answer");
	const [initial, reply, follow] = f.sent;
	const reference = initial.input[0].content[1];
	assert.equal(reference.type, "input_video_reference");
	assert.equal(reference.execution, "client");
	assert.match(reference.video_id, /^[0-9a-f-]{36}$/);
	const id = reference.video_id;
	assert.deepEqual(reply.input.slice(1, 5), [reasoning, meta(id), { ...read(id, "one"), execution: "client" },
		{ type: "video_metadata_call_output", execution: "client", call_id: "metadata", output: metadata }]);
	assert.deepEqual(reply.input[5], { type: "video_read_call_output", execution: "client", call_id: "one", status: "completed",
		output: { audio: { start_seconds: 0, audio_url: "data:audio/wav;base64," + audio.data } } });
	assert.deepEqual(follow.input.slice(0, 6), reply.input);
	assert.equal(follow.input.at(-1).call_id, "two");
	assert.deepEqual(remaining, [[MAX_DECODED_AUDIO_BYTES, VIDEO_INLINE_LIMIT - 1],
		[MAX_DECODED_AUDIO_BYTES - 48000, VIDEO_INLINE_LIMIT - 1 - reply.input[5].output.audio.audio_url.length]]);
	await session.compact();
	assert.deepEqual(f.sent[3].input.at(-1), answer[0]);
	assert.equal(await session.ask("continue", options), "answer");
	assert.equal(f.sent[4].input.at(-1).content.length, 1);
	await session.compact();
	await session.ask("more", options);
	assert.deepEqual(f.sent[6].input, [checkpoint, { role: "user", content: [{ type: "input_text", text: "more" }, reference] }]);
	for (const [i, body] of f.sent.entries()) {
		assert.equal(body.model, "gpt-6.3-astra");
		assert.equal("previous_response_id" in body, false);
		if (i === 3 || i === 5) continue;
		assert.equal(body.store, false);
		assert.equal(body.parallel_tool_calls, false);
		assert.deepEqual(body.tools, [{ type: "video_read", execution: "client" }]);
		assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
	}
	assert.deepEqual(f.wire, f.reported);
});

test("reject unknown, redirected, incomplete and duplicate calls before any read, never retry paid errors", async t => {
	let reads = 0;
	const f = transport((_body, _url, n, id) => {
		switch (n) {
			case 1: return response([read(id, "a"), read("C:/untrusted", "b")]);
			case 2: return response([read(id, "a", { file_id: "wrong" })]);
			case 3: return response([read(id, "a", { execution: "server" })]);
			case 4: return response([meta(id, "same"), read(id, "same")]);
			case 5: return response([read(id, "a", { status: "in_progress" })]);
			case 6: return response([meta(id, " ")]);
			case 7: return response([read(id, "a")]);
			case 8: return Response.json({ error: { message: "fixture" } }, { status: 500 });
			default: return response(answer);
		}
	});
	const session = createVideoSession(f.api, { metadata, async read() { reads++; return { audio }; } });
	t.after(() => session.close());
	for (let n = 0; n < 6; n++) await assert.rejects(session.ask("inspect", options), /Invalid or duplicate/);
	await assert.rejects(session.ask("inspect", { maxRequests: 1 }), /budget/);
	await assert.rejects(session.ask("inspect", options), /fixture/);
	assert.equal(reads, 0);
	await session.ask("fresh", options);
	assert.equal(f.sent.length, 9);
	for (const body of f.sent) assert.equal(body.input.length, 1);
});

test("client reads and validates the same microsecond interval while replaying the original call", async t => {
	const frames = { modalities: ["frames"], frames: { fps: 3 } };
	const f = transport((_body, _url, n, id) => n > 1 ? response(answer) : response([
		read(id, "drift", { ...frames, start_seconds: 0.1 + 0.2, end_seconds: 0.3 + 0.3 + 0.3 }),
		read(id, "third", { ...frames, start_seconds: 1 / 3 }),
		read(id, "collapsed", { ...frames, start_seconds: 0.1, end_seconds: 0.1000004 }),
		read(id, "negative", { ...frames, start_seconds: -1e-10 }),
		read(id, "exclusive", { ...frames, end_seconds: 0.3000001 }),
	]));
	const seen: number[][] = [];
	const session = createVideoSession(f.api, { metadata, async read({ start, end }) {
		seen.push([start, end]);
		return { frames: [{ seconds: start === 0 ? 0.3 : start, png: Buffer.from("fixture") }] };
	} });
	t.after(() => session.close());
	await session.ask("inspect", options);
	assert.deepEqual(seen, [[0.3, 0.9], [0.333333, 1], [0, 0.3]]);
	const input = f.sent[1].input;
	assert.equal(input.find((item: Json) => item.call_id === "drift").start_seconds, 0.1 + 0.2);
	assert.equal(input.at(-5).output.frames[0].timestamp_seconds, 0.3);
	assert.equal(input.at(-4).output.frames[0].timestamp_seconds, 0.333333);
	for (const result of input.slice(-3)) assert.match(result.output, /shorter/);
});

test("bad media requests and private decoder failures produce matching, sanitized diagnostics", async t => {
	const f = transport((_body, _url, n, id) => n > 1 ? response(answer) : response([
		read(id, "tiny", { end_seconds: 0.0124 }), read(id, "empty", { start_seconds: 2 }),
		read(id, "bad", { modalities: ["frames"], frames: { fps: 2, crop: { x: 1, y: 0, ...metadata } } }),
		read(id, "oversized", { modalities: ["frames"], frames: { fps: 16385 } }),
		read(id, "order", { modalities: ["frames"], frames: { fps: 3 } }), read(id, "decode"),
	]));
	let reads = 0;
	const session = createVideoSession(f.api, { metadata, async read(selection) {
		reads++;
		if (selection.audio) throw new Error("PRIVATE_PATH");
		return { frames: [0.2, 0.1].map(seconds => ({ seconds, png: Buffer.from("fixture") })) };
	} });
	t.after(() => session.close());
	await session.ask("inspect", options);
	assert.equal(reads, 2);
	const results = f.sent[1].input.slice(-6);
	assert.deepEqual(results.map((item: Json) => item.call_id), ["tiny", "empty", "bad", "oversized", "order", "decode"]);
	for (const result of results) {
		assert.equal(result.status, "completed");
		assert.match(result.output, /shorter/);
		assert.doesNotMatch(result.output, /PRIVATE_PATH/);
	}
});

test("cancelling a pending read permits a fresh question and close is terminal", async () => {
	const f = transport((_body, _url, n, id) => n === 2 ? response(answer) : response([read(id, "cancel")]));
	let enter!: () => void;
	let entered = new Promise<void>(resolve => { enter = resolve; });
	const source: ClientVideo = { metadata, async read(_, signal) {
		enter();
		return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	} };
	const session = createVideoSession(f.api, source);
	const controller = new AbortController();
	const pending = session.ask("inspect", { ...options, signal: controller.signal });
	await entered;
	await assert.rejects(session.compact(), /Wait/);
	await assert.rejects(session.ask("double", options), /Wait/);
	controller.abort();
	await assert.rejects(pending, /abort/i);
	assert.equal(await session.ask("fresh", options), "answer");
	assert.equal(f.sent[1].input.length, 1);
	entered = new Promise<void>(resolve => { enter = resolve; });
	const next = session.ask("again", options);
	await entered;
	session.close();
	await assert.rejects(next, /abort/i);
	await assert.rejects(session.compact(), /closed/);
	assert.equal(f.sent.length, 3);
});

test("hosted mode accepts only an explicit API key and a previously uploaded file reference", async t => {
	const f = transport(() => response(answer));
	const source = { execution: "server", fileId: "file-test" } as const;
	await assert.rejects(openOpenAIVideo({ ...f.api, apiKey: "", source }), /API key/);
	await assert.rejects(openOpenAIVideo({ ...f.api, source: { ...source, fileId: "" } }), /Invalid/);
	await assert.rejects(openOpenAIVideo({ ...f.api, source: { ...source, fileId: "D:/test/video.mp4" } }), /Invalid/);
	const session = await openOpenAIVideo({ ...f.api, source });
	t.after(() => session.close());
	assert.equal(f.sent.length, 0);
	await session.ask("inspect", options);
	assert.equal(f.sent.length, 1);
	assert.deepEqual(f.sent[0].input[0].content[1], { type: "input_video_reference", execution: "server", file_id: "file-test" });
	assert.deepEqual(f.sent[0].tools, [{ type: "video_read", execution: "server" }]);
});

test("packaged host uses exact dimensions, source timestamps, padded sound and one selected recording", {
	skip: process.env.SUPERPI_MEDIA_LIVE !== "1", timeout: 60000,
}, async t => {
	const workspace = mkdtempSync(join(tmpdir(), "video-api-"));
	t.after(() => rmSync(workspace, { force: true, recursive: true }));
	timedVideo(workspace);
	const size = { width: 768, height: 432 }, crop = { x: 16, y: 8, width: 96, height: 54 };
	const f = transport((_body, _url, n, id) => {
		if (n === 1) return response([meta(id), read(id, "av", { start_seconds: 0.1, end_seconds: 0.7,
			modalities: ["frames", "audio"], frames: { fps: 30, size, crop } })]);
		if (n === 3) return response([read(id, "changed")]);
		return response(answer);
	});
	const source = { execution: "client", workspace, path: "timed.mkv" } as const;
	const nested = mkdtempSync(join(workspace, "nested-"));
	await assert.rejects(openOpenAIVideo({ ...f.api, source: { ...source, workspace: nested, path: "../timed.mkv" } }), /Workspace escape/);
	const session = await openOpenAIVideo({ ...f.api, source });
	t.after(() => session.close());
	assert.equal(f.sent.length, 0);
	await session.ask("inspect", options);
	assert.deepEqual(f.sent[1].input.at(-2).output, metadata);
	const { frames, audio } = f.sent[1].input.at(-1).output;
	assert.equal(frames.length, 18);
	assert.equal(frames[0].timestamp_seconds, 0.1);
	assert.equal(frames.at(-1).timestamp_seconds, 0.667);
	let previous = -1;
	for (const frame of frames) {
		assert.ok(frame.timestamp_seconds > previous && frame.timestamp_seconds < 0.7);
		previous = frame.timestamp_seconds;
		const bytes = Buffer.from(frame.image_url.slice("data:image/png;base64,".length), "base64");
		assert.equal(bytes.readBigUInt64BE(), 0x89504e470d0a1a0an);
		assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [768, 432]);
	}
	assert.equal(audio.start_seconds, 0.1);
	const wav = Buffer.from(audio.audio_url.slice("data:audio/wav;base64,".length), "base64");
	assert.equal(wav.length, 44 + 19200);
	assert.ok(wav.subarray(44, 3244).every(b => !b));
	assert.ok(wav.subarray(3244).some(b => b));
	renameSync(join(workspace, "timed.mkv"), join(workspace, "previous.mkv"));
	timedVideo(workspace);
	await session.ask("more", options);
	assert.match(f.sent[3].input.at(-1).output, /shorter/);
	assert.doesNotMatch(JSON.stringify(f.sent), /timed\.mkv|video-api-|previous\.mkv/);
	assert.deepEqual(f.wire, f.reported);

	generateMedia(workspace, ["-f", "lavfi", "-i", "color=red:size=64x48:rate=10:duration=1", "-c:v", "ffv1", "silent.mkv"]);
	const g = transport((_body, _url, n, id) => n > 1 ? response(answer) : response([read(id, "s", {
		modalities: ["frames", "audio"], frames: { fps: 2.5 }, end_seconds: 9,
	})]));
	const silent = await openOpenAIVideo({ ...g.api, source: { ...source, path: "silent.mkv" } });
	t.after(() => silent.close());
	await silent.ask("silent", options);
	assert.notEqual(f.sent[0].input[0].content[1].video_id, g.sent[0].input[0].content[1].video_id);
	const result = g.sent[1].input.at(-1).output;
	assert.equal(result.audio, undefined);
	assert.deepEqual(result.frames.map((frame: Json) => frame.timestamp_seconds), [0, 0.4, 0.8]);
});

test("the packaged client fits implicit 4K sizes and pads windows outside an existing soundtrack", {
	skip: process.env.SUPERPI_MEDIA_LIVE !== "1", timeout: 60000,
}, async t => {
	const workspace = mkdtempSync(join(tmpdir(), "video-4k-"));
	t.after(() => rmSync(workspace, { force: true, recursive: true }));
	const path = "wide.mkv";
	generateMedia(workspace, ["-f", "lavfi", "-i", "color=blue:size=3840x2160:rate=4:duration=2",
		"-itsoffset", "0.5", "-f", "lavfi", "-i", "sine=f=440:r=16000:d=0.5", "-c:v", "ffv1", "-c:a", "pcm_s16le", path]);
	const full = { width: 3840, height: 2160 };
	const crop = { x: 20, y: 30, width: 720, height: 480 };
	const av = { modalities: ["frames", "audio"], end_seconds: 0.5 };
	const f = transport((_body, _url, n, id) => n > 1 ? response(answer) : response([
		meta(id), read(id, "before", { ...av, frames: { fps: 4 } }),
		read(id, "oversize", { ...av, frames: { fps: 2, size: full } }),
		read(id, "cropped", { ...av, frames: { fps: 2, crop } }),
		read(id, "after", { start_seconds: 1.25, end_seconds: 1.75 }),
		read(id, "tone", { start_seconds: 0.5, end_seconds: 1 }),
	]));
	const session = await openOpenAIVideo({ ...f.api, source: { execution: "client", workspace, path } });
	t.after(() => session.close());
	await session.ask("inspect", options);
	const [metaOut, before, oversized, cropped, after, tone] = f.sent[1].input.slice(-6).map((item: Json) => item.output);
	assert.deepEqual(metaOut, { ...full, duration_seconds: 2, source_fps: 4, has_audio: true });
	assert.equal(before.frames.length, 2);
	for (const [out, width, height] of [[before, 1920, 1080], [cropped, 720, 480]]) {
		const png = Buffer.from(out.frames[0].image_url.slice("data:image/png;base64,".length), "base64");
		assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height]);
	}
	assert.match(oversized, /shorter/);
	for (const [output, start, silence] of [[before, 0, true], [after, 1.25, true], [tone, 0.5, false]]) {
		assert.equal(output.audio.start_seconds, start);
		const wav = Buffer.from(output.audio.audio_url.slice("data:audio/wav;base64,".length), "base64");
		assert.equal(wav.length, 16044);
		assert.equal(wav.subarray(44).every(b => !b), silence);
	}
	assert.deepEqual(f.wire, f.reported);
});

test("offset track and container end times round trip through metadata and the last requested frame", {
	skip: process.env.SUPERPI_MEDIA_LIVE !== "1", timeout: 60000,
}, async t => {
	const workspace = mkdtempSync(join(tmpdir(), "video-offset-"));
	t.after(() => rmSync(workspace, { force: true, recursive: true }));
	for (const [path, codec] of [["clip.mkv", "ffv1"], ["clip.mp4", "mpeg4"]] as const) {
		generateMedia(workspace, ["-f", "lavfi", "-i", "color=red:size=64x48:rate=10:duration=0.7",
			"-c:v", codec, "-output_ts_offset", "3", path]);
		const f = transport((_body, _url, n, id) => n > 1 ? response(answer) : response([meta(id), read(id, "end", {
			modalities: ["frames"], frames: { fps: 10 }, end_seconds: 1,
		})]));
		const session = await openOpenAIVideo({ ...f.api, source: { execution: "client", workspace, path } });
		t.after(() => session.close());
		await session.ask("include the last frame", options);
		assert.equal(f.sent[1].input.at(-2).output.duration_seconds, 0.7);
		assert.deepEqual(f.sent[1].input.at(-1).output.frames.map((frame: Json) => frame.timestamp_seconds),
			[0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
	}
});

test("WAV reservations include prior reads and compaction releases only dropped results", async t => {
	// Slow the fixture clock to exercise the ceiling without a huge HTTP payload.
	const bytes = fixtureWav();
	bytes.writeUInt32LE(20, 24);
	bytes.writeUInt32LE(80, 28);
	const long = { ...audio, data: bytes.toString("base64"), durationSeconds: 400 };
	const f = transport((_body, url, n, id) => {
		const selection = { end_seconds: 400 };
		if (url.endsWith("/compact")) return Response.json({ object: "response.compaction", output: [checkpoint] });
		if (n === 1) return response(["a", "b", "c"].map(key => read(id, key, selection)));
		if (n === 3 || n === 6) return response([read(id, "clip-" + n, selection)]);
		return response(answer);
	});
	const session = createVideoSession(f.api, { metadata: { ...metadata, duration_seconds: 400 }, async read() { return { audio: long }; } });
	t.after(() => session.close());
	await session.ask("three", options);
	for (const item of f.sent[1].input.slice(-3)) assert.ok(item.output.audio);
	await session.ask("fourth", options);
	assert.match(f.sent[3].input.at(-1).output, /shorter/);
	await session.compact();
	await session.ask("again", options);
	assert.ok(f.sent[6].input.at(-1).output.audio);
});

test("a damaged compaction response leaves the prior settled call pair and video reference usable", async t => {
	const f = transport((body, url, n, id) => {
		if (n === 1) return response([meta(id)]);
		if (!url.endsWith("/compact")) return response(answer);
		const [user, call, result] = body.input;
		const items = n === 3 ? [user, call] : n === 4 ? [user, call, { ...result, output: {} }] :
			[{ ...user, content: [{ ...user.content[1], video_id: "other" }] }];
		return Response.json({ object: "response.compaction", output: [...items, checkpoint] });
	});
	const session = createVideoSession(f.api, { metadata, async read() { throw new Error("no read"); } });
	t.after(() => session.close());
	await session.ask("inspect", options);
	await assert.rejects(session.compact(), /Unanswered/);
	await assert.rejects(session.compact(), /Unknown/);
	await assert.rejects(session.compact(), /reference/);
	await session.ask("continue", options);
	assert.deepEqual(f.sent[5].input.slice(0, -1), f.sent[2].input);
});
