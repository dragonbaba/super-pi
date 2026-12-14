// Dedicated, opt-in Responses API session. No registration on the agent or sign-in route.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import OpenAI from "openai";
import type { ResponseCreateParamsNonStreaming, ResponseInput } from "openai/resources/responses/responses.js";
import { MAX_DECODED_AUDIO_BYTES, MAX_INLINE_AUDIO_BYTES, reserveAudioBytes } from "../responses-audio.ts";
import type { AudioContent, FetchFunction } from "../types.ts";
import { observeRequestBody } from "../utils/request-body-observer.ts";

const MODEL = "gpt-6.3-astra";
const FILE_ID = /^file[-_][a-zA-Z0-9_-]+$/;
const IMAGE_PREFIX = "data:image/png;base64,";
const AUDIO_PREFIX = "data:audio/wav;base64,";
const UNAVAILABLE = "Cannot provide this selection. Try a shorter interval, fewer frames or a smaller crop.";
export const VIDEO_INLINE_LIMIT = 512 * 1024 * 1024;
export const VIDEO_FRAME_LIMIT = 16_384;
export const VIDEO_IMAGE_LIMIT = 50 * 1024 * 1024;
export const MIN_SOUNDTRACK_SECONDS = 0.0125;
// Match FFmpeg's microsecond clock for selection and output validation. Keep the original call for replay.
const MICROS = 1_000_000;

interface Size { width: number; height: number }
interface VideoMetadata extends Size { duration_seconds: number; source_fps: number; has_audio: boolean }
export interface VideoSelection {
	start: number;
	end: number;
	audio: boolean;
	frames?: { fps: number; size: Size; implicitSize?: boolean; crop?: Size & { x: number; y: number } };
}
export interface ClientVideo {
	metadata: VideoMetadata;
	read(selection: VideoSelection, signal: AbortSignal, remainingAudio: number, remainingInline: number): Promise<{
		frames?: { seconds: number; png: Uint8Array }[];
		audio?: AudioContent;
	}>;
}
export interface VideoOptions {
	apiKey: string;
	fetch?: FetchFunction;
	onRequestBodyBytes?: (bytes: number) => void;
}
export interface VideoSession {
	/** The caller supplies the maximum paid requests for this question, including follow-ups. */
	ask(question: string, options: { maxRequests: number; signal?: AbortSignal }): Promise<string>;
	compact(signal?: AbortSignal): Promise<void>;
	close(): void;
}

type Item = Record<string, unknown>;
type Budget = { inline: number; audio: number };
interface Charge extends Budget { output: unknown }
interface Window {
	input: Item[];
	attached: boolean;
	charges: Map<string, Charge>;
	used: Budget;
}

function emptyWindow(): Window {
	return { input: [], attached: false, charges: new Map(), used: { inline: 0, audio: 0 } };
}

function positive(n: unknown): n is number {
	return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function validSize(s: Size): boolean {
	return positive(s?.width) && Number.isSafeInteger(s.width) && positive(s.height) && Number.isSafeInteger(s.height);
}

function selection(call: Item, meta: VideoMetadata): VideoSelection | undefined {
	const modes = call.modalities;
	const rawStart = call.start_seconds;
	if (!Array.isArray(modes) || !modes.length || modes.some(m => m !== "frames" && m !== "audio") ||
		modes.includes("frames") !== (call.frames != null) || typeof rawStart !== "number" ||
		rawStart < 0 || !positive(call.end_seconds)) return;
	const first = Math.round(rawStart * MICROS);
	const last = Math.round(Math.min(call.end_seconds, meta.duration_seconds) * MICROS);
	if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last <= first) return;
	const start = first / MICROS, end = last / MICROS;
	const audio = modes.includes("audio") && meta.has_audio;
	if (audio && last - first < MIN_SOUNDTRACK_SECONDS * MICROS) return;
	if (call.frames == null) return audio ? { start, end, audio } : undefined;
	const { fps, crop, size } = call.frames as NonNullable<VideoSelection["frames"]>;
	if (!positive(fps) || Math.ceil((last - first) * fps / MICROS) > VIDEO_FRAME_LIMIT) return;
	if (crop != null && (!validSize(crop) || !Number.isSafeInteger(crop.x) || !Number.isSafeInteger(crop.y) ||
		crop.x < 0 || crop.y < 0 || crop.x + crop.width > meta.width || crop.y + crop.height > meta.height)) return;
	const dimensions = size ?? crop ?? meta;
	if (!validSize(dimensions)) return;
	return { start, end, audio, frames: { fps, crop: crop ?? undefined, implicitSize: size == null,
		size: { width: dimensions.width, height: dimensions.height } } };
}

async function readSelection(source: ClientVideo, call: Item, used: Budget, signal: AbortSignal): Promise<Charge> {
	const unavailable = { output: UNAVAILABLE, inline: 0, audio: 0 };
	const request = selection(call, source.metadata);
	if (!request) return unavailable;
	const limit = VIDEO_INLINE_LIMIT - 1 - used.inline;
	const available = MAX_DECODED_AUDIO_BYTES - used.audio;
	try {
		const media = await source.read(request, signal, available, limit);
		signal.throwIfAborted();
		const output: Item = {};
		let inline = 0, audio = 0;
		if (request.frames) {
			if (!media.frames?.length || media.frames.length > VIDEO_FRAME_LIMIT) return unavailable;
			const frames = [];
			let previous = -1;
			for (const { seconds, png } of media.frames) {
				if (!Number.isFinite(seconds) || seconds < request.start || seconds >= request.end || seconds <= previous ||
					!png.length || png.length > VIDEO_IMAGE_LIMIT) return unavailable;
				inline += IMAGE_PREFIX.length + Math.ceil(png.length / 3) * 4;
				if (inline > limit) return unavailable;
				frames.push({ timestamp_seconds: seconds, image_url: IMAGE_PREFIX + Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString("base64") });
				previous = seconds;
			}
			output.frames = frames;
		}
		if (request.audio) {
			const clip = media.audio;
			if (!clip || clip.startSeconds !== request.start || clip.durationSeconds < MIN_SOUNDTRACK_SECONDS) return unavailable;
			const bytes = AUDIO_PREFIX.length + clip.data.length;
			inline += bytes;
			audio = reserveAudioBytes(clip);
			if (bytes > MAX_INLINE_AUDIO_BYTES || inline > limit || audio > available) return unavailable;
			output.audio = { start_seconds: request.start, audio_url: AUDIO_PREFIX + clip.data };
		}
		return { output, inline, audio };
	} catch {
		signal.throwIfAborted();
		return unavailable;
	}
}

function addResult(window: Window, callId: string, charge: Charge): void {
	window.charges.set(callId, charge);
	window.used.audio += charge.audio;
	window.used.inline += charge.inline;
}

// The installed SDK transports the new items but does not yet type them.
function newClient(options: VideoOptions): OpenAI {
	if (!options.apiKey?.trim()) throw new Error("Provide an explicit OpenAI API key for video.");
	return new OpenAI({ apiKey: options.apiKey, baseURL: "https://api.openai.com/v1", maxRetries: 0,
		fetchOptions: { redirect: "error" }, fetch: observeRequestBody(options.fetch, options.onRequestBodyBytes) });
}

export function createVideoSession(options: VideoOptions, source: ClientVideo | { fileId: string }): VideoSession {
	let client: OpenAI | undefined = newClient(options);
	let local: ClientVideo | undefined = "metadata" in source ? source : undefined;
	const execution = local ? "client" : "server";
	const id = "metadata" in source ? randomUUID() : source.fileId;
	if (!local ? typeof id !== "string" || !FILE_ID.test(id) :
		!validSize(local.metadata) || !positive(local.metadata.duration_seconds) || !positive(local.metadata.source_fps)) {
		throw new Error("Invalid video reference or metadata.");
	}
	const reference = { type: "input_video_reference", execution, ...(local ? { video_id: id } : { file_id: id }) };
	let saved = emptyWindow();
	let active: AbortController | undefined;
	function begin(signal?: AbortSignal) {
		if (!client) throw new Error("Video session closed.");
		if (active) throw new Error("Wait for the current video request to finish.");
		signal?.throwIfAborted();
		active = new AbortController();
		return signal ? AbortSignal.any([active.signal, signal]) : active.signal;
	}
	return {
		async ask(question, { maxRequests, signal }) {
			if (!question.trim() || !Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error("Provide a question and a positive request budget.");
			const stop = begin(signal);
			try {
				// Commit only complete turns. A cancelled or failed iteration cannot leave dangling calls.
				const turn: Window = { input: saved.input.slice(), charges: new Map(saved.charges), used: { ...saved.used }, attached: true };
				const content: Item[] = [{ type: "input_text", text: question }];
				if (!saved.attached) content.push(reference);
				turn.input.push({ role: "user", content });
				for (let i = 0; i < maxRequests; i++) {
					const response = await client!.responses.create({ model: MODEL, store: false, include: ["reasoning.encrypted_content"],
						tools: [{ type: "video_read", execution }], parallel_tool_calls: false, input: turn.input,
					} as unknown as ResponseCreateParamsNonStreaming, { signal: stop });
					stop.throwIfAborted();
					if (response.status !== "completed") throw new Error("Video response did not complete.");
					const pending: Item[] = [];
					for (const item of response.output as unknown as Item[]) {
						const read = item.type === "video_read_call";
						const metadata = item.type === "video_metadata_call";
						if (local && (read || metadata)) {
							const key = item.call_id;
							if ((item.execution !== "client" && !(read && item.execution == null)) || item.video_id !== id ||
								item.file_id != null || typeof key !== "string" || !key.trim() || turn.charges.has(key) ||
								(read || item.status != null) && item.status !== "completed") throw new Error("Invalid or duplicate client video call.");
							turn.charges.set(key, { inline: 0, audio: 0, output: undefined });
							pending.push(item);
							turn.input.push({ ...item, execution: "client" });
						} else {
							if (local && item.type !== "reasoning" && item.type !== "message") throw new Error("Unexpected client video response item.");
							turn.input.push(item);
						}
					}
					if (!pending.length) {
						const answer = response.output_text || refusal(response.output);
						if (!answer) throw new Error("The video request returned no answer.");
						saved = turn;
						return answer;
					}
					if (i + 1 === maxRequests) break;
					for (const item of pending) {
						const key = item.call_id as string;
						const read = item.type === "video_read_call";
						const charge = read ? await readSelection(local!, item, turn.used, stop)
							: { output: local!.metadata, inline: 0, audio: 0 };
						stop.throwIfAborted();
						addResult(turn, key, charge);
						turn.input.push({ type: read ? "video_read_call_output" : "video_metadata_call_output",
							execution, call_id: key, ...(read ? { status: "completed" } : {}), output: charge.output });
					}
				}
				throw new Error("Video request budget exhausted. The previous turn is unchanged.");
			} finally { active = undefined; }
		},
		async compact(signal) {
			const stop = begin(signal);
			try {
				if (!saved.input.length) throw new Error("No completed video turn to compact.");
				const result = await client!.responses.compact({ model: MODEL, input: saved.input as unknown as ResponseInput }, { signal: stop });
				stop.throwIfAborted();
				const next = emptyWindow();
				next.input = result.output as unknown as Item[];
				let checkpoint = false;
				const calls: Item[] = [];
				let answered = 0;
				for (const item of next.input) {
					if (item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content) checkpoint = true;
					if (item.role === "user" && Array.isArray(item.content)) {
						for (const part of item.content) if (part.type === "input_video_reference") {
							if (part.execution !== execution || (local ? part.video_id : part.file_id) !== id) throw new Error("Unexpected compacted video reference.");
							next.attached = true;
						}
					}
					if (local && (item.type === "video_read_call" || item.type === "video_metadata_call")) {
						if (item.video_id !== id || item.execution !== "client") throw new Error("Unexpected compacted video call.");
						calls.push(item);
					}
					if (local && (item.type === "video_read_call_output" || item.type === "video_metadata_call_output")) {
						const call = calls[answered++];
						const key = item.call_id as string;
						const charge = saved.charges.get(key);
						if (!charge || next.charges.has(key) || !call || call.call_id !== key || call.type + "_output" !== item.type ||
							!isDeepStrictEqual(charge.output, item.output)) throw new Error("Unknown compacted video result.");
						addResult(next, key, { ...charge, output: item.output });
					}
				}
				if (answered !== calls.length) throw new Error("Unanswered compacted video call.");
				if (!checkpoint) throw new Error("Missing video compaction checkpoint.");
				saved = next;
			} finally { active = undefined; }
		},
		close() {
			active?.abort();
			client = undefined;
			local = undefined;
			saved = emptyWindow();
		},
	};
}

function refusal(output: OpenAI.Responses.ResponseOutputItem[]): string | undefined {
	for (const item of output) if (item.type === "message") {
		for (const part of item.content) if (part.type === "refusal") return part.refusal;
	}
	return undefined;
}
