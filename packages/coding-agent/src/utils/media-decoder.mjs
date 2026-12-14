// Optional installed tools. No shell, URLs, filenames, inherited FFREPORT or raw diagnostic text.
import { spawn } from "node:child_process";
import path from "node:path";
import { searchScopeRoots, systemToolPath } from "./system-tool-path.mjs";

const FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,wav,ogg,flac,mp3,avi,aac";
const INPUT = ["-v", "error", "-protocol_whitelist", "fd", "-format_whitelist", FORMATS, "-fd", "0"];
const FIELDS = "format=start_time,duration:stream=index,codec_type,sample_rate,channels,width,height,avg_frame_rate,time_base,start_time,duration:stream_disposition=attached_pic:stream_side_data=rotation";
const PROBE = [...INPUT, "-show_entries", FIELDS, "-of", "json", "-i", "fd:"];
const PROBE_BYTES = 256 * 1024;
export const OUTPUT_HZ = 16_000;
const DECODE_FAILED = "Media decoder failed. Check the recording and FFmpeg fd support.";
const UNAVAILABLE = "Media decoder unavailable. Install ffprobe and ffmpeg with fd support outside the workspace.";

export function mediaPrograms(workspaces) {
	const roots = searchScopeRoots({ workspace: process.cwd(), directories: workspaces });
	if (!roots) return {};
	return { probe: systemToolPath("ffprobe", roots, true), decode: systemToolPath("ffmpeg", roots, true) };
}

// Each child borrows a separately opened descriptor at offset zero. Closing
// stdio and terminating the child precede releasing the owner's file handle.
async function run(program, args, file, limit, signal, manifest) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn(program, args, {
			windowsHide: true, cwd: path.dirname(program), stdio: [file.fd, "pipe", manifest ? "pipe" : "ignore"],
			env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, LANG: "C" },
		});
		let failed = false, length = 0;
		const chunks = [];
		function stop() {
			failed = true;
			if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
		}
		signal.addEventListener("abort", stop, { once: true });
		child.on("error", stop);
		if (manifest) {
			child.stderr.on("error", stop);
			child.stderr.on("data", bytes => {
				if (failed) return;
				if (bytes.length + manifest.text.length > PROBE_BYTES) return stop();
				manifest.text += bytes.toString("latin1");
			});
		}
		child.stdout.on("error", stop);
		child.stdout.on("data", bytes => {
			if (failed) return;
			if (length + bytes.length > limit) return stop();
			length += bytes.length;
			chunks.push(bytes);
		});
		child.once("close", code => {
			signal.removeEventListener("abort", stop);
			if (signal.aborted) reject(signal.reason);
			else if (failed || code !== 0 || !length && !manifest) reject(new Error(DECODE_FAILED));
			else resolve(Buffer.concat(chunks, length));
		});
	});
}

function numeric(value) {
	const n = Number(value);
	return Number.isFinite(n) ? n : undefined;
}

function frameRate(value) {
	if (typeof value !== "string") return;
	const slash = value.indexOf("/");
	if (slash <= 0) return;
	const rate = Number(value.slice(0, slash)) / Number(value.slice(slash + 1));
	if (rate > 0 && Number.isFinite(rate)) return rate;
}

export async function probeTracks(file, programs, info, signal) {
	info.decoder = programs.decode && programs.probe ? "installed" : "missing";
	if (!programs.probe) return;
	try {
		const facts = JSON.parse(await run(programs.probe, PROBE, file, PROBE_BYTES, signal));
		const tracks = [];
		for (const s of facts.streams) {
			if (s.disposition?.attached_pic || !Number.isSafeInteger(s.index) || s.index < 0) continue;
			const timing = { index: s.index, start: numeric(s.start_time), duration: numeric(s.duration) };
			if (s.codec_type === "audio") {
				tracks.push({ ...timing, type: "audio", sampleRate: numeric(s.sample_rate), channels: numeric(s.channels) });
			} else if (s.codec_type === "video") {
				let rotation;
				for (const entry of s.side_data_list ?? []) if (entry.rotation !== undefined) rotation = numeric(entry.rotation);
				tracks.push({ ...timing, type: "video", width: numeric(s.width), height: numeric(s.height),
					frameRate: frameRate(s.avg_frame_rate), tickSeconds: frameRate(s.time_base), rotation });
			}
		}
		info.tracks = tracks;
		info.durationSeconds = numeric(facts.format?.duration);
		info.startTime = numeric(facts.format?.start_time);
	} catch {
		signal.throwIfAborted();
		info.decoder = "probe failed";
	}
}

export function chooseAudio(info, requested) {
	if (!info.tracks) throw new Error(info.decoder === "missing" ? UNAVAILABLE : DECODE_FAILED);
	let track;
	for (const t of info.tracks) {
		if (t.type === "audio" && !track && (requested === undefined || t.index === requested)) track = t;
	}
	if (!track) throw new Error("No matching audio track. Check the stream index in info.");
	return track;
}

export async function decodeTrack(file, programs, track, window, signal) {
	if (!programs.decode) throw new Error(UNAVAILABLE);
	// For audio-only streams, offsets count audible output samples from the
	// beginning of the selected track, including gapless decoder trimming.
	const filter = "aresample=" + OUTPUT_HZ + ",atrim=start_sample=" + window.first + ":end_sample=" + window.last;
	const args = ["-nostdin", ...INPUT, "-threads", "1", "-i", "fd:", "-map", "0:" + track.index,
		"-filter_threads", "1", "-af", filter, "-ac", "1", "-f", "s16le", "pipe:1"];
	const samples = await run(programs.decode, args, file, window.length, signal);
	if (samples.length % 2) throw new Error(DECODE_FAILED);
	return samples;
}

// Tee the same encoded packets into a binary pipe and a bounded framecrc
// manifest. This preserves source PTS across VFR gaps without log scraping.
const MICROS = 1_000_000;
const PREVIEW_EDGE = 640;
const PACKET = /^0,\s*(-?\d+),\s*(-?\d+),\s*(\d+),\s*(\d+),/;
const TOO_MANY = "Too many sampling points. Shorten the interval or reduce fps.";
function requireVideo(ok, message = DECODE_FAILED) {
	if (!ok) throw new Error(message);
}

function micros(time) {
	const value = Math.round(time * MICROS);
	requireVideo(Number.isFinite(time) && time >= 0 && Number.isSafeInteger(value), "Use nonnegative times within the decoder clock range.");
	return value;
}

// Add and subtract timestamps on the decoder clock. Matroska format duration
// can be the final timestamp including the mux offset.
export function videoDuration(track, info) {
	if (!track.duration && !info.durationSeconds) return undefined;
	const origin = Math.round((info.startTime ?? 0) * MICROS);
	const end = Math.round((info.durationSeconds ?? 0) * MICROS);
	const start = track.start === undefined ? origin : Math.round(track.start * MICROS);
	const duration = track.duration ? Math.round(track.duration * MICROS) + start - origin :
		info.format.startsWith("EBML") && origin > 0 && end > origin ? end - origin : end;
	requireVideo(Number.isSafeInteger(duration) && duration > 0);
	return duration / MICROS;
}

export function videoWindow(track, info, input, limits, client) {
	requireVideo(input.end !== undefined || info.durationSeconds !== undefined, "Video duration unknown. Supply an end time.");
	const first = micros(input.start ?? 0);
	const last = micros(input.end ?? info.durationSeconds);
	const fps = input.fps ?? 1;
	requireVideo(last > first && (info.durationSeconds === undefined || last <= micros(info.durationSeconds)),
		"Choose a nonempty video interval inside the recording.");
	if (client) requireVideo(Number.isFinite(fps) && fps > 0);
	else requireVideo(Number.isSafeInteger(fps) && fps >= 1, "Use a positive integer fps.");
	const points = Math.ceil((last - first) * fps / MICROS);
	requireVideo(Number.isSafeInteger(points) && (!limits.images || points <= limits.frames), TOO_MANY);
	const rotation = ((track.rotation ?? 0) % 360 + 360) % 360;
	requireVideo(rotation % 90 === 0, "Video display rotation must be a multiple of 90 degrees.");
	const width = rotation % 180 ? track.height : track.width;
	const height = rotation % 180 ? track.width : track.height;
	requireVideo(Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0);
	const crop = input.crop ?? { x: 0, y: 0, width, height };
	requireVideo(Number.isSafeInteger(crop.x) && Number.isSafeInteger(crop.y) && Number.isSafeInteger(crop.width) && Number.isSafeInteger(crop.height)
		&& crop.x >= 0 && crop.y >= 0 && crop.width > 0 && crop.height > 0 && crop.x + crop.width <= width && crop.y + crop.height <= height,
		"Choose a crop inside the displayed frame after rotation.");
	let clientSize;
	if (client && limits.images) {
		// Only downsample an implicit size. Use the same divisor for both axes after rotation and crop.
		const pixels = Math.floor(limits.artifactBytes / 3);
		const divisor = Math.ceil(Math.sqrt(crop.width * crop.height / pixels));
		clientSize = client.size ?? { width: Math.max(1, Math.round(crop.width / divisor)),
			height: Math.max(1, Math.round(crop.height / divisor)) };
		requireVideo(Number.isSafeInteger(clientSize.width) && clientSize.width > 0 &&
			Number.isSafeInteger(clientSize.height) && clientSize.height > 0 && clientSize.width * clientSize.height <= pixels);
	}
	// Timestamp quantization can put a 30 fps frame at 33 ms just before
	// the next slot. Round within half a source tick, only after the trim.
	const tolerance = Math.min(Math.floor(MICROS / (2 * fps)), Math.ceil((track.tickSeconds ?? 0) * MICROS / 2));
	return { first, last, start: first / MICROS, end: last / MICROS, fps, points, crop, rotation, tolerance, clientSize };
}

async function timedStream(file, programs, track, filters, output, limit, signal) {
	if (!programs.decode) throw new Error(UNAVAILABLE);
	const manifest = { text: "" };
	const args = ["-nostdin", ...INPUT, "-loglevel", "quiet", "-threads", "1", "-copyts", "-start_at_zero", "-i", "fd:",
		"-map", "0:" + track.index, "-filter_threads", "1", ...filters, "-threads", "1",
		"-f", "tee", "[f=" + output + "]pipe:1|[f=framecrc]pipe:2"];
	const bytes = await run(programs.decode, args, file, limit, signal, manifest);
	return { bytes, text: manifest.text };
}

function* packets(text, clock, size) {
	requireVideo(text.includes("#tb 0: 1/" + clock + "\n") || text.includes("#tb 0: 1/" + clock + "\r\n"));
	let used = 0;
	for (let start = 0; start < text.length;) {
		const end = text.indexOf("\n", start);
		requireVideo(end >= 0);
		const line = text.slice(start, end);
		start = end + 1;
		if (line.startsWith("#")) continue;
		const match = PACKET.exec(line);
		requireVideo(match);
		const pts = Number(match[2]), duration = Number(match[3]), length = Number(match[4]);
		requireVideo(Number.isSafeInteger(pts) && length > 0 && used + length <= size);
		yield { pts, duration, length, offset: used };
		used += length;
	}
	requireVideo(used === size);
}

export async function decodeFrames(file, programs, track, window, signal, limits) {
	const { first, last, fps, points, crop, tolerance, clientSize } = window;
	// Choose the first real frame in each occupied bin. Do not synthesize
	// duplicates for a source with a lower or variable frame rate.
	const bin = key => "min(" + (points - 1) + ",floor((" + key + "-" + first + "+" + tolerance + ")*" + fps + "/" + MICROS + "))";
	const filter = "settb=expr=1/" + MICROS + ",trim=start_pts=" + first + ":end_pts=" + last +
		",select='isnan(prev_selected_pts)+gt(" + bin("pts") + "," + bin("prev_selected_pts") + ")'" +
		",crop=" + crop.width + ":" + crop.height + ":" + crop.x + ":" + crop.y + ":exact=1" +
		(clientSize ? ",scale=" + clientSize.width + ":" + clientSize.height :
			",scale=w='min(" + PREVIEW_EDGE + ",iw)':h='min(" + PREVIEW_EDGE + ",ih)':force_original_aspect_ratio=decrease") + ",format=rgb24";
	const { bytes, text } = await timedStream(file, programs, track, ["-vf", filter, "-fps_mode", "passthrough",
		"-enc_time_base", "1:" + MICROS, "-c:v", "png"], "image2pipe", Math.floor(limits.imageChars / 4) * 3, signal);
	const frames = [];
	let encoded = 0, previous = -1;
	for (const { pts, length, offset } of packets(text, MICROS, bytes.length)) {
		const slot = Math.min(points - 1, Math.floor((pts - first + tolerance) * fps / MICROS));
		requireVideo(pts >= first && pts < last && slot > previous && slot < points && length >= 33);
		previous = slot;
		encoded += Math.ceil(length / 3) * 4;
		requireVideo(encoded <= limits.imageChars, "Frame bytes exceed the display budget. Choose a smaller crop or fewer frames.");
		const width = bytes.readUInt32BE(offset + 16), height = bytes.readUInt32BE(offset + 20);
		requireVideo(bytes.readUInt32BE(offset) === 0x89504e47 && width > 0 && height > 0 &&
			(clientSize ? width === clientSize.width && height === clientSize.height : width <= PREVIEW_EDGE && height <= PREVIEW_EDGE));
		frames.push({ slot, seconds: pts / MICROS, bytes: length, width, height });
	}
	return { frames, bytes };
}

export async function decodeTimedAudio(file, programs, track, window, signal) {
	const filter = "aresample=" + OUTPUT_HZ + ",atrim=start_pts=" + window.first + ":end_pts=" + window.last;
	const { bytes, text } = await timedStream(file, programs, track, ["-xerror", "-af", filter, "-ac", "1",
		"-enc_time_base", "1:" + OUTPUT_HZ, "-c:a", "pcm_s16le"], "s16le", window.length, signal);
	let first;
	for (const { pts, duration, offset, length } of packets(text, OUTPUT_HZ, bytes.length)) {
		first ??= pts;
		requireVideo(length === duration * 2 && pts >= window.first && pts + duration <= window.last &&
			Math.abs(pts - first - offset / 2) <= 1, "Audio timeline has gaps. Select a shorter continuous interval.");
	}
	return { first, bytes };
}
