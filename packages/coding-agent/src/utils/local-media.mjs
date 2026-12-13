// Shared with the MXC worker. Open one ordinary file and copy only selected samples.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { MEDIA_HEADER_BYTES, mediaKind } from "./media-signature.mjs";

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

// Read chunk headers only. Skip metadata and rebuild a plain WAV so unselected
// samples, comments and arbitrary ancillary chunks cannot ride along.
async function wave(file, header, size, signal) {
	if (header.toString("ascii", 0, 4) !== "RIFF") return;
	requireMedia(header.readUInt32LE(4) + 8 === size, BAD_WAV);
	const bytes = Buffer.allocUnsafe(16);
	let offset = 12, fmt, dataStart, dataBytes;
	while (offset + 8 <= size) {
		await fill(file, bytes, 0, 8, offset, signal);
		const length = bytes.readUInt32LE(4);
		const id = bytes.toString("latin1", 0, 4);
		offset += 8;
		requireMedia(offset + length <= size, BAD_WAV);
		if (id === "fmt ") {
			requireMedia(!fmt && length >= 16, BAD_WAV);
			await fill(file, bytes, 0, 16, offset, signal);
			fmt = { codec: bytes.readUInt16LE(0), channels: bytes.readUInt16LE(2), sampleRate: bytes.readUInt32LE(4),
				byteRate: bytes.readUInt32LE(8), align: bytes.readUInt16LE(12), bits: bytes.readUInt16LE(14) };
		} else if (id === "data") {
			requireMedia(fmt && dataStart === undefined && length > 0, BAD_WAV);
			dataStart = offset;
			dataBytes = length;
		}
		offset += length + (length % 2);
	}
	requireMedia(offset === size && fmt && dataBytes && fmt.channels && fmt.sampleRate, BAD_WAV);
	if (fmt.codec !== 1 || fmt.channels > 2 || fmt.bits !== 16) return;
	requireMedia(fmt.align === 2 * fmt.channels && fmt.byteRate === fmt.sampleRate * fmt.align && dataBytes % fmt.align === 0, BAD_WAV);
	return { ...fmt, dataStart, frames: dataBytes / fmt.align };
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

async function clip(file, wav, window, signal) {
	const out = Buffer.allocUnsafe(HEADER + window.length);
	out.write("RIFF", 0); out.writeUInt32LE(out.length - 8, 4); out.write("WAVEfmt ", 8);
	out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(wav.channels, 22);
	out.writeUInt32LE(wav.sampleRate, 24); out.writeUInt32LE(wav.byteRate, 28);
	out.writeUInt16LE(wav.align, 32); out.writeUInt16LE(16, 34);
	out.write("data", 36); out.writeUInt32LE(window.length, 40);
	await fill(file, out, HEADER, window.length, wav.dataStart + window.first * wav.align, signal);
	return out;
}

export async function readLocalMedia(filename, input, limits, signal, workspace) {
	signal?.throwIfAborted();
	requireMedia(input.mode === "info" || input.mode === "clip", "Choose info or clip.");
	requireMedia(input.mode === "clip" || (input.start === undefined && input.end === undefined), "Intervals require clip mode.");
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
	const file = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		requireMedia(sameFile(before, await file.stat({ bigint: true })), CHANGED);
		const size = Number(before.size);
		const header = Buffer.allocUnsafe(Math.min(size, MEDIA_HEADER_BYTES));
		await fill(file, header, 0, header.length, 0, signal);
		const format = mediaKind(header, header.length, size);
		requireMedia(format, "Unrecognized media header. Use read for text or images.");
		const wav = format === "WAV" ? await wave(file, header, size, signal) : undefined;
		const info = { format, bytes: size, version, nativeWav: !!wav, toolAudio: limits.audio,
			sampleRate: wav?.sampleRate, channels: wav?.channels, durationSeconds: wav ? wav.frames / wav.sampleRate : undefined };
		let audio;
		if (input.mode === "clip") {
			requireMedia(wav, "This format requires a decoder. Direct reading supports mono or stereo 16-bit PCM WAV.");
			const window = clipWindow(wav, input, limits);
			if (limits.audio) {
				audio = await clip(file, wav, window, signal);
				info.startSeconds = window.first / wav.sampleRate;
				info.endSeconds = window.last / wav.sampleRate;
				info.clipSeconds = window.seconds;
			}
		}
		requireMedia(sameFile(before, await file.stat({ bigint: true })) && sameFile(before, await lstat(canonical, { bigint: true })) &&
			path.relative(await realpath(filename), canonical) === "", CHANGED);
		signal?.throwIfAborted();
		return { info, audio };
	} finally {
		await file.close();
	}
}
