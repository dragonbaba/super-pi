import { acceptsAudio } from "./audio.ts";
import type { Api, AudioContent, Context, Model } from "./types.ts";

const WAV_URL = "data:audio/wav;base64,";
export const MAX_INLINE_AUDIO_BYTES = 50 * 1024 * 1024;
export const MAX_DECODED_AUDIO_BYTES = 64 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 20 * 60;
export const RESERVED_AUDIO_BYTES_PER_SECOND = 24_000 * 2;
const INVALID_BASE64 = /[^A-Za-z0-9+/=]/;

function reject(reason: string): never {
	throw new Error("Audio request rejected. " + reason);
}

function invalidWav(): never {
	return reject("Expected an intact mono or stereo 16-bit PCM WAV with an accurate duration.");
}

// Decode only the fixed header of each chunk. Never allocate a decoded copy of the recording.
function header(data: string, offset: number, length: number): string {
	const skip = offset % 3;
	return atob(data.slice((offset - skip) / 3 * 4, Math.ceil((offset + length) / 3) * 4)).slice(skip);
}

function u16(bytes: string, at: number): number {
	return bytes.charCodeAt(at) + bytes.charCodeAt(at + 1) * 256;
}

function u32(bytes: string, at: number): number {
	return u16(bytes, at) + u16(bytes, at + 2) * 65536;
}

/** Local reservation. Source bytes or 24 kHz mono PCM, whichever is larger. */
export function reserveAudioBytes(audio: AudioContent): number {
	const data = audio.data;
	if (audio.mimeType !== "audio/wav" || typeof data !== "string" || data.length < 60 || data.length % 4) invalidWav();
	if (data.length + WAV_URL.length > MAX_INLINE_AUDIO_BYTES) reject("Inline audio exceeds 50 MiB. Choose a shorter clip.");
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	if (INVALID_BASE64.test(data) || data.indexOf("=") !== (padding ? data.length - padding : -1)) invalidWav();
	const size = data.length / 4 * 3 - padding;
	const riff = header(data, 0, 12);
	if (!riff.startsWith("RIFF") || u32(riff, 4) + 8 !== size || !riff.startsWith("WAVE", 8)) invalidWav();
	let byteRate = 0;
	let frameSize = 0;
	let seconds = 0;
	let offset = 12;
	while (offset + 8 <= size) {
		const chunk = header(data, offset, 8);
		const length = u32(chunk, 4);
		offset += 8;
		if (offset + length > size) invalidWav();
		if (chunk.startsWith("fmt ")) {
			if (byteRate || length < 16) invalidWav();
			const fmt = header(data, offset, 16);
			const channels = u16(fmt, 2);
			byteRate = u32(fmt, 8);
			frameSize = channels * 2;
			if (u16(fmt, 0) !== 1 || (channels !== 1 && channels !== 2) || !byteRate ||
				u32(fmt, 4) * frameSize !== byteRate || u16(fmt, 12) !== frameSize || u16(fmt, 14) !== 16) invalidWav();
		} else if (chunk.startsWith("data")) {
			if (!byteRate || !length || length % frameSize || seconds) invalidWav();
			seconds = length / byteRate;
		}
		offset += length + (length % 2);
	}
	if (!seconds || offset !== size || !Number.isFinite(audio.durationSeconds) ||
		Math.abs(seconds - audio.durationSeconds) > 1e-6) invalidWav();
	if (seconds > MAX_AUDIO_SECONDS) reject("Audio exceeds 20 minutes. Choose a shorter clip.");
	return Math.max(size, Math.ceil(seconds * RESERVED_AUDIO_BYTES_PER_SECOND));
}

export function responsesAudioPart(audio: AudioContent): { type: "input_audio"; audio_url: string } {
	return { type: "input_audio", audio_url: WAV_URL + audio.data };
}

/** Recheck the complete request after extensions, before transport-specific delta selection.
 * Only the projected messages can supply audio. An opaque external previous id has no known budget.
 * Returns whether the validated input contains any audio. */
export function assertResponsesAudio(model: Model<Api>, projected: Context, payload: unknown): boolean {
	const body = payload as { input?: unknown; model?: unknown; previous_response_id?: unknown } | undefined;
	let expected: AudioContent[] | undefined;
	let calls: (string | undefined)[] | undefined;
	for (const message of projected.messages) {
		if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part?.type !== "audio") continue;
			(expected ??= []).push(part);
			(calls ??= []).push(message.role === "toolResult" ? message.toolCallId.split("|", 1)[0] : undefined);
		}
	}
	let index = 0;
	let total = 0;
	if (Array.isArray(body?.input)) for (const item of body.input) {
		if (item?.type === "input_audio") reject("Unexpected top-level audio.");
		const tool = item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
		const parts = tool ? item.output : item?.content;
		if (!Array.isArray(parts)) continue;
		for (const part of parts) {
			if (part?.type !== "input_audio") continue;
			const audio = expected?.[index];
			const callId = calls?.[index];
			if (!audio || body.model !== model.id || body.previous_response_id != null ||
				(tool ? !callId || item.call_id !== callId : callId !== undefined || item.role !== "user") ||
				!acceptsAudio(model, tool ? "toolResult" : "user")) {
				reject("Unexpected audio route, history or output position.");
			}
			total += reserveAudioBytes(audio);
			if (total > MAX_DECODED_AUDIO_BYTES) reject("Audio history exceeds the 64 MiB reservation. Compact or shorten the clip.");
			const url = part.audio_url;
			if (typeof url !== "string" || url.length !== WAV_URL.length + audio.data.length ||
				!url.startsWith(WAV_URL) || !url.startsWith(audio.data, WAV_URL.length)) reject("Audio changed after projection.");
			index++;
		}
	}
	if (index !== (expected?.length ?? 0)) reject("A request hook removed required audio.");
	return index > 0;
}
