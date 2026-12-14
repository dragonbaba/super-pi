// Shared with the MXC worker. Open one ordinary file and copy only selected samples.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { MEDIA_HEADER_BYTES, mediaKind } from "./media-signature.mjs";
import { mediaPrograms, probeTracks, chooseAudio, decodeTrack, OUTPUT_HZ, videoDuration, videoWindow, decodeFrames, decodeTimedAudio } from "./media-decoder.mjs";

const HEADER = 44;
const CHANGED = "Media source changed. Request fresh info before reading a clip.";
const BAD_WAV = "Invalid or truncated WAV. Check the file before retrying.";

function requireMedia(condition, message) {
	if (!condition) throw new Error(message);
}

function sameFile(a, b) {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function fill(file, bytes, offset, length, position, signal) {
	let used = 0;
	while (used < length) {
		signal?.throwIfAborted();
		const { bytesRead } = await file.read(bytes, offset + used, length - used, position + used);
		requireMedia(bytesRead > 0, CHANGED);
		used += bytesRead;
	}
}

const FMT_CHUNK = 0x666d7420; // "fmt "
const DATA_CHUNK = 0x64617461; // "data"

// A file and a bounded MCP buffer share the same RIFF reader. The in-memory
// path never schedules per-block or per-chunk I/O.
function waveStart(header, size) {
	if (size < 12 || header.toString("latin1", 0, 4) !== "RIFF" || header.toString("latin1", 8, 12) !== "WAVE") return;
	requireMedia(header.readUInt32LE(4) + 8 === size, BAD_WAV);
	return { offset: 12, size, fmt: undefined, dataStart: undefined, dataBytes: 0 };
}

function waveChunk(state, bytes, at) {
	const id = bytes.readUInt32BE(at);
	const length = bytes.readUInt32LE(at + 4);
	const body = state.offset + 8;
	requireMedia(body + length <= state.size, BAD_WAV);
	state.offset = body + length + (length % 2);
	if (id === FMT_CHUNK) {
		requireMedia(!state.fmt && length >= 16, BAD_WAV);
		return true;
	}
	if (id === DATA_CHUNK) {
		requireMedia(state.fmt && state.dataStart === undefined && length > 0, BAD_WAV);
		state.dataStart = body;
		state.dataBytes = length;
	}
	return false;
}

function waveFormat(bytes, at) {
	return { codec: bytes.readUInt16LE(at), channels: bytes.readUInt16LE(at + 2), sampleRate: bytes.readUInt32LE(at + 4),
		byteRate: bytes.readUInt32LE(at + 8), align: bytes.readUInt16LE(at + 12), bits: bytes.readUInt16LE(at + 14) };
}

function waveEnd({ offset, size, fmt, dataStart, dataBytes }) {
	requireMedia(offset === size && fmt && dataBytes && fmt.channels && fmt.sampleRate, BAD_WAV);
	if (fmt.codec !== 1 || fmt.channels > 2 || fmt.bits !== 16) return;
	requireMedia(fmt.align === 2 * fmt.channels && fmt.byteRate === fmt.sampleRate * fmt.align && dataBytes % fmt.align === 0, BAD_WAV);
	return { ...fmt, dataStart, frames: dataBytes / fmt.align };
}

// Read only chunk headers and the sample format before selecting a file interval.
async function wave(file, header, size, signal) {
	const state = waveStart(header, size);
	if (!state) return;
	const bytes = Buffer.allocUnsafe(16);
	while (state.offset + 8 <= size) {
		const at = state.offset;
		await fill(file, bytes, 0, 8, at, signal);
		if (waveChunk(state, bytes, 0)) {
			await fill(file, bytes, 0, 16, at + 8, signal);
			state.fmt = waveFormat(bytes, 0);
		}
	}
	return waveEnd(state);
}

function sampleAtOrAfter(seconds, sampleRate) {
	const sample = Math.round(seconds * sampleRate);
	return sample / sampleRate < seconds ? sample + 1 : sample;
}

function clipWindow(wav, input, limits) {
	const start = input.start ?? 0;
	const end = input.end ?? wav.frames / wav.sampleRate;
	requireMedia(Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start < end &&
		end <= wav.frames / wav.sampleRate, "Choose a nonempty interval inside the source duration.");
	// Round exact sample boundaries back to their integer after floating point multiplication.
	const first = sampleAtOrAfter(start, wav.sampleRate);
	const last = sampleAtOrAfter(end, wav.sampleRate);
	requireMedia(last > first && first >= 0 && last <= wav.frames, "The interval contains no complete sample.");
	const length = (last - first) * wav.align;
	const seconds = (last - first) / wav.sampleRate;
	requireMedia(seconds <= limits.seconds && HEADER + length <= limits.bytes, "Clip exceeds the audio limit. Choose a shorter interval.");
	requireMedia(Math.max(HEADER + length, Math.ceil(seconds * limits.byteRate)) <= limits.remaining,
		"Audio history is near its limit. Compact the session or choose a shorter interval.");
	return { first, last, length, seconds };
}

function wavBuffer(wav, length, out = Buffer.allocUnsafe(HEADER + length)) {
	out.write("RIFF", 0); out.writeUInt32LE(out.length - 8, 4); out.write("WAVEfmt ", 8);
	out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(wav.channels, 22);
	out.writeUInt32LE(wav.sampleRate, 24); out.writeUInt32LE(wav.byteRate, 28);
	out.writeUInt16LE(wav.align, 32); out.writeUInt16LE(16, 34);
	out.write("data", 36); out.writeUInt32LE(length, 40);
	return out;
}

/** Input has already passed MCP byte and Base64 admission. Keep only the PCM samples.
 * Write the rebuilt header just before them in the private decoded buffer. */
export function pcmAttachment(data, maxSeconds) {
	const bytes = Buffer.from(data, "base64");
	const state = waveStart(bytes, bytes.length);
	if (!state) return;
	while (state.offset + 8 <= state.size) {
		const at = state.offset;
		if (waveChunk(state, bytes, at)) state.fmt = waveFormat(bytes, at + 8);
	}
	const wav = waveEnd(state);
	if (!wav || wav.frames / wav.sampleRate > maxSeconds) return;
	const length = wav.frames * wav.align;
	const out = bytes.subarray(wav.dataStart - HEADER, wav.dataStart + length);
	wavBuffer(wav, length, out);
	return { data: out.toString("base64"), durationSeconds: wav.frames / wav.sampleRate };
}

async function clip(file, wav, window, signal) {
	const out = wavBuffer(wav, window.length);
	await fill(file, out, HEADER, window.length, wav.dataStart + window.first * wav.align, signal);
	return out;
}

async function decodeSource(source, track, window, operation, limits) {
	const { canonical, before, stop, programs } = source;
	stop.throwIfAborted();
	// A prior reader consumed its descriptor's offset. Keep the original open
	// while comparing every new decoder handle against the same source.
	const file = await open(canonical, READ_FLAGS);
	try {
		requireMedia(sameFile(before, await file.stat({ bigint: true })), CHANGED);
		const decoded = await operation(file, programs, track, window, stop, limits);
		requireMedia(sameFile(before, await file.stat({ bigint: true })), CHANGED);
		stop.throwIfAborted();
		return decoded;
	} finally {
		await file.close();
	}
}

async function decodedAudio(source, input, info, limits, video, align) {
	const track = chooseAudio(info, input.audioTrack);
	const interval = video ?? input;
	const duration = video ? info.durationSeconds : track.duration ?? info.durationSeconds;
	requireMedia(duration || interval.end !== undefined, "Duration unknown. Supply a bounded end in seconds.");
	const wav = { channels: 1, sampleRate: OUTPUT_HZ, align: 2, byteRate: OUTPUT_HZ * 2,
		frames: sampleAtOrAfter(duration ?? interval.end, OUTPUT_HZ) };
	const window = clipWindow(wav, interval, limits);
	requireMedia(Number.isSafeInteger(window.last), "Choose a shorter interval inside the recording.");
	let first = window.first, samples;
	if (video) {
		const decoded = await decodeSource(source, track, window, decodeTimedAudio);
		if (!decoded.bytes.length && !align) return;
		first = decoded.first ?? window.first;
		samples = decoded.bytes;
	} else samples = await decodeSource(source, track, window, decodeTrack);
	// After a successful timed decode and manifest check, preserve the client window
	// even if all of its samples precede or follow the track. Pad only the final WAV.
	const length = align ? window.length : samples.length;
	const offset = align ? (first - window.first) * wav.align : 0;
	requireMedia(offset >= 0 && offset + samples.length <= length, "Audio samples exceed the selected interval.");
	if (align) first = window.first;
	info.audioTrack = track.index;
	info.outputHz = wav.sampleRate;
	info.startSeconds = first / wav.sampleRate;
	info.clipSeconds = length / wav.byteRate;
	info.endSeconds = (first + length / wav.align) / wav.sampleRate;
	info.short = first + length / wav.align < window.last;
	const audio = wavBuffer(wav, length);
	if (offset) audio.fill(0, HEADER, HEADER + offset);
	samples.copy(audio, HEADER + offset);
	if (offset + samples.length < length) audio.fill(0, HEADER + offset + samples.length);
	return audio;
}

function audioOnly(input) {
	requireMedia(input.fps === undefined && input.crop === undefined && input.audio === undefined,
		"Frame rate, crop and the audio switch apply only to videos.");
}

async function decodedClip(file, canonical, before, input, info, limits, signal, directories, client) {
	const programs = mediaPrograms(directories);
	const timeout = AbortSignal.timeout(30_000);
	const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
	await probeTracks(file, programs, info, stop);
	let track, hasAudio = false;
	for (const item of info.tracks ?? []) {
		if (item.type === "video" && !track) track = item;
		if (item.type === "audio") hasAudio = true;
	}
	if (track) info.durationSeconds = videoDuration(track, info);
	if (input.mode === "info") return;
	const source = { canonical, before, stop, programs };
	if (!track) {
		if (info.tracks) audioOnly(input);
		if (!limits.audio) return;
		return decodedAudio(source, input, info, limits);
	}
	const window = videoWindow(track, info, input, limits, client);
	const video = info.video = { ...window, track: track.index, frames: [], bytes: 0 };
	requireMedia(input.audioTrack === undefined || input.audio === true, "Set audio to true to select a video soundtrack.");
	let wav;
	if (!hasAudio) video.audioNotice = "No audio track.";
	else if (!input.audio) video.audioNotice = "Audio not requested.";
	else if (!limits.audio) video.audioNotice = "Tool audio unavailable on this route.";
	else {
		wav = await decodedAudio(source, input, info, limits, window, !!client);
		if (!wav) video.audioNotice = "No audio samples in the selected interval.";
	}
	if (!limits.images) return wav;
	const result = await decodeSource(source, track, window, decodeFrames, limits);
	video.frames = result.frames;
	video.bytes = result.bytes.length;
	if (!video.bytes) return wav;
	if (!wav) return result.bytes;
	requireMedia(video.bytes + wav.length <= limits.artifactBytes, "Combined media exceeds the artifact budget. Request a shorter interval.");
	return Buffer.concat([result.bytes, wav]);
}

const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export async function readLocalMedia(filename, input, limits, signal, workspace, directories = [], client) {
	signal?.throwIfAborted();
	requireMedia(input.mode === "info" || input.mode === "clip", "Choose info or clip.");
	if (input.mode === "info") audioOnly(input);
	requireMedia(input.audio === undefined || typeof input.audio === "boolean", "Use a boolean for audio.");
	requireMedia(input.mode === "clip" || (input.start === undefined && input.end === undefined), "Intervals require clip mode.");
	const start = input.start ?? 0;
	requireMedia(Number.isFinite(start) && start >= 0 && (input.end === undefined || Number.isFinite(input.end) && input.end > start),
		"Choose a finite, nonempty interval.");
	requireMedia(input.audioTrack === undefined || input.mode === "clip" && Number.isSafeInteger(input.audioTrack) && input.audioTrack >= 0,
		"Use an audio stream index from info in clip mode.");
	const canonical = await realpath(filename);
	requireMedia(path.relative(filename, canonical) === "", "Media path is redirected. Use the authorized real path.");
	if (workspace) {
		const relative = path.relative(workspace, canonical);
		requireMedia(relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative), "Workspace escape");
	}
	const before = await lstat(canonical, { bigint: true });
	requireMedia(before.isFile() && before.size >= 4n && before.size <= BigInt(Number.MAX_SAFE_INTEGER), "Expected an ordinary media file.");
	const version = createHash("sha256").update([before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].join("/")).digest("hex");
	requireMedia(input.version === undefined || version === input.version, CHANGED);
	const file = await open(canonical, READ_FLAGS);
	try {
		requireMedia(sameFile(before, await file.stat({ bigint: true })), CHANGED);
		const size = Number(before.size);
		const header = Buffer.allocUnsafe(Math.min(size, MEDIA_HEADER_BYTES));
		await fill(file, header, 0, header.length, 0, signal);
		const format = mediaKind(header, header.length, size);
		requireMedia(format, "Unrecognized media header. Use read for text or images.");
		const wav = format === "WAV" ? await wave(file, header, size, signal) : undefined;
		if (limits.userWav) requireMedia(wav, "Audio attachments require a PCM16 WAV file.");
		const info = { format, bytes: size, version, nativeWav: !!wav, toolAudio: limits.audio, toolImages: limits.images,
			sampleRate: wav?.sampleRate, channels: wav?.channels, durationSeconds: wav ? wav.frames / wav.sampleRate : undefined };
		let artifact;
		if (!wav && format !== "AVIF image" && format !== "HEIF image container") {
			artifact = await decodedClip(file, canonical, before, input, info, limits, signal, directories, client);
		} else if (input.mode === "clip") {
			audioOnly(input);
			requireMedia(wav, "Use an image reader for HEIF and AVIF.");
			requireMedia(input.audioTrack === undefined || input.audioTrack === 0, "A native WAV has one audio track at index 0.");
			const window = clipWindow(wav, input, limits);
			if (limits.audio) {
				artifact = await clip(file, wav, window, signal);
				info.audioTrack = 0;
				info.startSeconds = window.first / wav.sampleRate;
				info.endSeconds = window.last / wav.sampleRate;
				info.clipSeconds = window.seconds;
			}
		}
		requireMedia(sameFile(before, await file.stat({ bigint: true })) && sameFile(before, await lstat(canonical, { bigint: true })) &&
			path.relative(await realpath(filename), canonical) === "", CHANGED);
		signal?.throwIfAborted();
		return { info, artifact };
	} finally {
		await file.close();
	}
}
