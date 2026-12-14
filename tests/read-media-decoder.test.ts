import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { getModel } from "@super-pi/ai/compat";
import { readLocalMedia, type MediaInfo } from "../packages/coding-agent/src/utils/local-media.mjs";
import { createReadMediaToolDefinition, mediaLimits, type ReadMediaInput } from "../packages/coding-agent/src/core/tools/read-media.ts";
import { generateMedia, timedVideo } from "./helpers/media-video.ts";
import { fixtureWav } from "./helpers/media-wav.ts";
import { searchScopeRoots, systemToolPath } from "../packages/coding-agent/src/utils/system-tool-path.mjs";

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
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "media-decoder-")));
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
	const state = { kills: 0, calls: 0, decodeExit: 0, output: Buffer.alloc(8000, 11), probe: JSON.stringify(tracks), manifest: "",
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
		if (!probe && args.includes("[f=s16le]pipe:1|[f=framecrc]pipe:2")) {
			assert.ok(args.includes("-xerror"));
			assert.equal(args[args.indexOf("-map") + 1], "0:3");
		} else if (!probe && state.manifest) {
			assert.equal(args[args.indexOf("-map") + 1], "0:1");
			assert.ok(args.includes("[f=image2pipe]pipe:1|[f=framecrc]pipe:2"));
		} else if (!probe) {
			assert.equal(args[args.indexOf("-map") + 1], "0:3");
			assert.ok(args.some(a => a.includes("start_sample=4000:end_sample=8000")));
		}
		const stdout = new EventEmitter(), stderr = new EventEmitter(), child = Object.assign(new EventEmitter(), {
			stdout, stderr, exitCode: null, killed: false,
			kill() { child.killed = true; state.kills++; queueMicrotask(() => child.emit("close", null)); },
		});
		queueMicrotask(() => {
			if (probe) state.onProbe?.();
			else if (state.cancel) { state.cancel.abort(); return; }
			if (!probe && state.manifest) stderr.emit("data", Buffer.from(state.manifest));
			stdout.emit("data", probe ? Buffer.from(state.probe) : state.output);
			if (!child.killed) child.emit("close", probe ? 0 : state.decodeExit);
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

test("client silence needs a successful empty timed decode, valid clock and audio budget", async t => {
	const { state, filename, cwd } = fake(t);
	state.probe = JSON.stringify({ format: { duration: "2" }, streams: [
		{ index: 1, codec_type: "video", width: 3840, height: 2160 }, tracks.streams[2],
	] });
	const limits = { ...mediaLimits({ model } as any, "clip"), images: false };
	const select = () => readLocalMedia(filename, { mode: "clip", start: 0.1, end: 0.6, audio: true }, limits, undefined, cwd, [cwd], {});
	state.output = Buffer.alloc(0);
	state.manifest = "#tb 0: 1/1000\n";
	await assert.rejects(select(), /decoder/);
	state.manifest = "#tb 0: 1/16000\n";
	state.decodeExit = 1;
	await assert.rejects(select(), /decoder/);
	state.decodeExit = 0;
	const budget = limits.remaining;
	limits.remaining = 1;
	await assert.rejects(select(), /Audio history/);
	limits.remaining = budget;
	const result = await select();
	assert.equal(result.artifact?.length, 16044);
	assert.ok(result.artifact?.subarray(44).every(b => b === 0));
	assert.equal(result.info.startSeconds, 0.1);
	assert.equal(result.info.clipSeconds, 0.5);
});

test("video counts half-open sampling points, keeps actual timestamps and rejects bad manifests", async t => {
	const { state, execute } = fake(t);
	const frame = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
	state.probe = JSON.stringify({ format: { duration: "2" }, streams: [{ index: 1, codec_type: "video",
		width: 100, height: 50, time_base: "1/1000", side_data_list: [{ rotation: -90 }] }] });
	const packet = (pts: number) => "0, " + pts + ", " + pts + ", 33333, " + frame.length + ", 0x00000000\n";
	const header = "#tb 0: 1/1000000\n";
	const base = { path: info.path, mode: "clip", start: 0.1, end: 0.6, fps: 30, audio: true };
	state.output = Buffer.concat([frame, frame]);
	state.manifest = header + packet(100000) + packet(133000);
	const first = await execute(base);
	assert.equal(first.details.video?.points, 15);
	const drift = await execute({ ...base, start: 0.3 - 0.2, end: 0.1 + 0.2 + 0.3 });
	assert.deepEqual(drift.details.video, first.details.video);
	assert.match(JSON.stringify(drift.content), /Video interval \[0\.1, 0\.6\)/);
	await assert.rejects(execute({ ...base, start: 0.3, end: 0.3000004 }), /nonempty/);
	await assert.rejects(execute({ ...base, start: -1e-10 }), /interval|nonnegative/i);
	assert.deepEqual(first.details.video?.frames.map(f => [f.seconds, f.slot]), [[0.1, 0], [0.133, 1]]);
	assert.equal(first.content.filter(b => b.type === "image").length, 2);
	assert.equal((await execute({ ...base, fps: 32 })).details.video?.points, 16);
	for (const fps of [34, 36]) await assert.rejects(execute({ ...base, fps }), /sampling points/);
	for (const fps of [0, NaN, Infinity, 0.5]) await assert.rejects(execute({ ...base, fps }), /positive integer/);
	await assert.rejects(execute({ ...base, crop: { x: 45, y: 0, width: 10, height: 10 } }), /crop/);
	for (const last of [100000, 105000, 600000]) {
		state.manifest = header + packet(100000) + packet(last);
		await assert.rejects(execute(base), /decoder/);
	}
	state.manifest = header + packet(100000);
	await assert.rejects(execute(base), /decoder/);
	const text = await execute(base, undefined, { ...model, input: ["text"] });
	assert.equal(text.content.some(b => b.type === "image"), false);
	assert.match(JSON.stringify(text.content), /Image input unavailable/);
});

test("Windows home scope admits installed decoders without trusting project copies or redirected package trees", {
	skip: process.platform !== "win32",
}, t => {
	const home = realpathSync.native(mkdtempSync(join(tmpdir(), "decoder-home-")));
	const cwd = process.cwd(), profile = process.env.USERPROFILE, path = process.env.PATH;
	t.after(() => {
		process.chdir(cwd);
		if (profile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = profile;
		if (path === undefined) delete process.env.PATH;
		else process.env.PATH = path;
		rmSync(home, { recursive: true, force: true });
	});
	process.env.USERPROFILE = home;
	const winget = join(home, "AppData", "Local", "Microsoft", "WinGet");
	const packages = join(winget, "Packages"), links = join(winget, "Links");
	const bin = join(packages, "test", "bin"), project = join(home, "repo");
	const apps = join(home, "scoop", "apps"), shims = join(home, "scoop", "shims");
	const scoop = join(apps, "ffmpeg", "current", "bin");
	for (const dir of [bin, project, shims, scoop, join(home, "downloads")]) {
		mkdirSync(dir, { recursive: true });
		for (const name of ["ffmpeg", "ffprobe", "rg"]) writeFileSync(join(dir, name + ".exe"), "fixture");
	}
	symlinkSync(bin, links, "junction");
	const redirect = join(packages, "redirect");
	symlinkSync(project, redirect, "junction");
	process.chdir(home);
	const roots = searchScopeRoots({ workspace: process.cwd(), directories: [project] })!;
	for (const name of ["ffmpeg", "ffprobe"]) {
		for (const dir of [project, join(home, "downloads"), redirect]) {
			process.env.PATH = dir;
			assert.equal(systemToolPath(name, roots, true), undefined);
		}
		for (const dir of [links, bin, scoop, shims]) {
			process.env.PATH = [project, redirect, dir].join(delimiter);
			const target = dir === links || dir === bin ? bin : scoop;
			assert.equal(systemToolPath(name, roots, true), join(target, name + ".exe"));
			assert.equal(systemToolPath(name, [project, home], true), join(target, name + ".exe"));
			assert.equal(systemToolPath(name, [home, target], true), undefined);
			assert.equal(systemToolPath(name, [home, dir], true), undefined);
			assert.equal(systemToolPath("rg", roots), undefined);
		}
	}
});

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

test("installed FFmpeg handles variable rate, real source times, rotation, crop, offsets and optional audio", {
	skip: process.env.SUPERPI_MEDIA_LIVE !== "1", timeout: 60000,
}, async t => {
	const cwd = mkdtempSync(join(tmpdir(), "media-frames-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	timedVideo(cwd);
	const tool = createReadMediaToolDefinition(cwd);
	async function sample(path: string, args: Omit<ReadMediaInput, "path" | "mode">) {
		const result = await tool.execute("video", { path, mode: "clip", ...args }, undefined, undefined, { model } as any);
		return { details: result.details as MediaInfo, frames: result.content.filter(x => x.type === "image"),
			audio: result.content.find(x => x.type === "audio") };
	}
	const timed = await sample("timed.mkv", { start: 0.1, end: 0.6, fps: 30, audio: true });
	const probe = await tool.execute("info", { path: "timed.mkv", mode: "info" }, undefined, undefined, { model } as any);
	assert.equal((probe.details as MediaInfo).durationSeconds, 2);
	assert.equal(timed.details.durationSeconds, 2);
	await assert.rejects(sample("timed.mkv", { start: 2.5, end: 4.5 }), /inside the recording/);
	const drift = await sample("timed.mkv", { start: 0.1 + 0.2, end: 0.3 + 0.3 + 0.3, fps: 10, audio: true });
	assert.equal(drift.details.video?.frames[0].seconds, 0.3);
	assert.equal(drift.audio?.startSeconds, 0.3);
	assert.equal(drift.audio?.durationSeconds, 0.6);
	assert.equal((await sample("timed.mkv", { start: 1 / 3, end: 0.5 })).details.video?.first, 333333);
	assert.equal(timed.details.startTime, 3);
	assert.equal(timed.details.video?.frames.length, 15);
	assert.equal(timed.frames.length, 15);
	assert.equal(timed.audio?.startSeconds, 0.2);
	assert.equal(timed.audio?.durationSeconds, 0.4);
	assert.equal(timed.details.video?.frames.at(-1)?.seconds, 0.567);
	const alternate = await sample("timed.mkv", { start: 0.1, end: 0.6, fps: 32, audio: true, audioTrack: 2 });
	assert.equal(alternate.details.video?.points, 16);
	assert.equal(alternate.frames.length, 15);
	assert.equal(alternate.audio?.startSeconds, 0.1);
	assert.equal(alternate.audio?.durationSeconds, 0.5);
	assert.equal(alternate.details.audioTrack, 2);
	const sixteen = await sample("timed.mkv", { start: 0, end: 0.533333, fps: 30 });
	assert.equal(sixteen.frames.length, 16);
	assert.equal(sixteen.details.video?.frames.at(-1)?.seconds, 0.5);
	assert.equal(sixteen.audio, undefined);
	await assert.rejects(sample("timed.mkv", { start: 0, end: 0.533334, fps: 30 }), /sampling points/);
	for (const fps of [34, 36]) await assert.rejects(sample("timed.mkv", { start: 0.1, end: 0.6, fps }), /sampling points/);
	const early = await sample("timed.mkv", { start: 0, end: 0.1, fps: 10, audio: true });
	assert.equal(early.frames.length, 1);
	assert.equal(early.audio, undefined);
	assert.match(early.details.video!.audioNotice!, /No audio samples/);

	generateMedia(cwd, ["-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=10:duration=1",
		"-vf", "select='eq(n,0)+eq(n,1)+eq(n,4)+eq(n,8)'", "-fps_mode", "passthrough", "-c:v", "ffv1", "vfr.mkv"]);
	const variable = await sample("vfr.mkv", { start: 0, end: 0.9, fps: 10, audio: true });
	assert.deepEqual(variable.details.video?.frames.map(x => [x.slot, x.seconds, x.width, x.height]),
		[[0, 0, 640, 360], [1, 0.1, 640, 360], [4, 0.4, 640, 360], [8, 0.8, 640, 360]]);
	assert.match(variable.details.video!.audioNotice!, /No audio track/);
	assert.equal(variable.audio, undefined);
	const empty = await sample("vfr.mkv", { start: 0.2, end: 0.4, fps: 10 });
	assert.equal(empty.frames.length, 0);
	assert.equal(empty.details.video?.points, 2);

	generateMedia(cwd, ["-f", "lavfi", "-i", "color=red:size=160x80:rate=2:duration=1",
		"-vf", "drawbox=x=80:y=0:w=80:h=80:c=blue:t=fill", "-c:v", "mpeg4", "original.mp4"]);
	generateMedia(cwd, ["-display_rotation", "90", "-i", "original.mp4", "-c", "copy", "rotated.mp4"]);
	const crop = { x: 10, y: 100, width: 47, height: 37 };
	const rotated = await sample("rotated.mp4", { end: 0.5, crop });
	assert.equal(rotated.details.video?.rotation, 90);
	assert.equal(rotated.details.video?.frames[0]?.width, 47);
	assert.equal(rotated.details.video?.frames[0]?.height, 37);
	const pixels = childProcess.execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
		{ input: Buffer.from(rotated.frames[0]!.data, "base64"), windowsHide: true });
	assert.ok(pixels[0]! > 220 && pixels[2]! < 20, "bottom of the rotated frame is the red left half");
	await assert.rejects(sample("rotated.mp4", { end: 0.5, crop: { ...crop, x: 40 } }), /crop/);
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
