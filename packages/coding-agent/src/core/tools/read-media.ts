import { realpath } from "node:fs/promises";
import path from "node:path";
import { Type, type Static } from "typebox";
import {
	acceptsAudio, MAX_AUDIO_SECONDS, MAX_DECODED_AUDIO_BYTES, reserveAudioBytes,
	RESERVED_AUDIO_BYTES_PER_SECOND, type AudioContent, type InputContent,
} from "@super-pi/ai";
import { readLocalMedia, type MediaInfo, type MediaLimits } from "../../utils/local-media.mjs";
import { MAX_CODEMODE_AUDIO_CHARS, MAX_CODEMODE_IMAGE_CHARS, MAX_KEPT_IMAGES } from "../codemode-result.ts";
import { IMAGE_LIMIT } from "../sandbox/mxc-file-limits.mjs";
import { FRAME_SECONDS } from "../codemode-images.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { consumeToolPathBinding } from "../files/tool-path-authorization.ts";
import { remainingToolAudioBytes } from "../request-audio-budget.ts";
import { resolveReadPathAsync } from "./path-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

export const readMediaParameters = Type.Object({
	path: Type.String({ minLength: 1, description: "One local media file" }),
	mode: Type.Union([Type.Literal("info"), Type.Literal("clip")]),
	start: Type.Optional(Type.Number({ minimum: 0, description: "First included time in seconds, default 0" })),
	end: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Excluded end in seconds, default file end" })),
	audioTrack: Type.Optional(Type.Integer({ minimum: 0, description: "Stream index from info, defaults to the first audio track" })),
	audio: Type.Optional(Type.Boolean({ description: "Include a video soundtrack when available, default false" })),
	fps: Type.Optional(Type.Integer({ minimum: 1, description: "Video sampling rate, default one per second" })),
	crop: Type.Optional(Type.Object({
		x: Type.Integer({ minimum: 0 }), y: Type.Integer({ minimum: 0 }),
		width: Type.Integer({ minimum: 1 }), height: Type.Integer({ minimum: 1 }),
	}, { additionalProperties: false, description: "Pixels after rotation, before scaling" })),
	version: Type.Optional(Type.String({ description: "Source version from info. Reuse to detect a changed recording." })),
}, { additionalProperties: false });

export type ReadMediaInput = Static<typeof readMediaParameters>;
export const readMediaDescription = "Inspect local tracks with info, then clip [start,end) seconds. Pass the info version to detect changes. PCM16 WAV works directly. FFmpeg returns mono audio or timestamped video frames. Video defaults to 1 fps without audio. Request up to " + MAX_KEPT_IMAGES + " sample points, optional crop and audio:true. Use await show(result.ref) to attach the group. No edit snapshot.";

export type MediaUsage = () => { images: number; chars: number; audioChars: number; remaining?: number; block: boolean; capacity: number };

export function mediaLimits(ctx: ExtensionContext | undefined, mode: unknown, usage?: MediaUsage, userWav = false): MediaLimits {
	const used = usage?.();
	const model = ctx?.model;
	const audio = !!model && acceptsAudio(model, userWav ? "user" : "toolResult");
	const remaining = audio && mode === "clip" ? used?.remaining ?? remainingToolAudioBytes(ctx, model) : MAX_DECODED_AUDIO_BYTES;
	const images = !used?.block && model?.input?.includes("image") === true;
	const imageChars = Math.max(0, Math.min(MAX_CODEMODE_IMAGE_CHARS, used?.capacity ?? Infinity) - (used?.chars ?? 0));
	const frames = Math.max(0, MAX_KEPT_IMAGES - (used?.images ?? 0));
	const bytes = Math.floor((MAX_CODEMODE_AUDIO_CHARS - (used?.audioChars ?? 0)) / 4) * 3;
	return { userWav, audio, bytes, remaining, seconds: MAX_AUDIO_SECONDS, images, imageChars, frames, artifactBytes: IMAGE_LIMIT,
		byteRate: RESERVED_AUDIO_BYTES_PER_SECOND };
}

function videoContent(content: InputContent[], info: MediaInfo, limits: MediaLimits, bytes?: Buffer): Buffer | undefined {
	const video = info.video!;
	if (video.frames.length > limits.frames || video.frames.length && !limits.images || (bytes?.length ?? 0) > limits.artifactBytes)
		throw new Error("Unexpected video artifact.");
	let text = limits.images ? "Selected " + video.frames.length + " of " + video.points + " frame slots. Slots start at 0. Gaps have no source frame."
		: "Image input unavailable. No frames sent.";
	text += " Video interval [" + video.start + ", " + video.end + ") seconds. Display crop " + JSON.stringify(video.crop) + ".";
	if (video.audioNotice) text += " " + video.audioNotice;
	content.push({ type: "text", text });
	let offset = 0, chars = 0, previous = -1;
	for (const frame of video.frames) {
		if (!bytes || !Number.isSafeInteger(frame.bytes) || frame.bytes < 33 || offset + frame.bytes > bytes.length ||
			!Number.isSafeInteger(frame.slot) || frame.slot <= previous || frame.slot >= video.points || !Number.isFinite(frame.seconds) ||
			bytes.readBigUInt64BE(offset) !== 0x89504e470d0a1a0an) throw new Error("Invalid video frame.");
		previous = frame.slot;
		chars += Math.ceil(frame.bytes / 3) * 4;
		if (chars > limits.imageChars) throw new Error("Frame budget exceeded. Choose fewer frames.");
		const image = { type: "image" as const, mimeType: "image/png", data: bytes.toString("base64", offset, offset + frame.bytes) };
		Object.defineProperty(image, FRAME_SECONDS, { value: frame.seconds });
		content.push({ type: "text", text: "Frame slot " + frame.slot + " at " + frame.seconds + "s, " + frame.width + "x" + frame.height }, image);
		offset += frame.bytes;
	}
	if (offset !== video.bytes) throw new Error("Frame byte accounting mismatch.");
	return bytes && offset < bytes.length ? bytes.subarray(offset) : undefined;
}

export function mediaResult(input: ReadMediaInput, info: MediaInfo, limits: MediaLimits, bytes?: Buffer, sandbox = false) {
	if (!info || info.toolAudio !== limits.audio || typeof info.format !== "string" ||
		!Number.isSafeInteger(info.bytes) || info.bytes <= 0 || (input.version && input.version !== info.version)) {
		throw new Error("Invalid media result.");
	}
	const content: InputContent[] = [];
	let text = info.format + ", " + info.bytes + " bytes. Source version " + info.version + ".";
	if (info.nativeWav) text += " PCM16, " + info.sampleRate + " Hz, " + info.channels + " channel(s), " + info.durationSeconds + " seconds.";
	else if (info.tracks) {
		text += " Duration in seconds " + (info.durationSeconds ?? "unknown") + ". Tracks " + JSON.stringify(info.tracks) + ".";
		if (info.decoder === "missing") text += " FFmpeg unavailable for clips.";
	} else {
		text += " Container signature only. Track details and duration unknown.";
		if (info.decoder) text += " FFmpeg decoder " + info.decoder + ".";
	}
	if (info.video) {
		if (input.mode !== "clip" || info.toolImages !== limits.images) throw new Error("Unexpected video result.");
		content.push({ type: "text", text });
		bytes = videoContent(content, info, limits, bytes);
		if (!bytes && info.audioTrack === undefined) return { content, details: { ...info, sandbox } };
		if (!input.audio) throw new Error("Unexpected video audio.");
		text = "Soundtrack.";
	}
	if (bytes) {
		if (!limits.audio || input.mode !== "clip" || !Number.isInteger(info.audioTrack) || !Number.isFinite(info.startSeconds) ||
			!info.clipSeconds || bytes.length > limits.bytes) throw new Error("Unexpected audio artifact.");
		const audio: AudioContent = { type: "audio", mimeType: "audio/wav", data: bytes.toString("base64"),
			source: path.basename(input.path), startSeconds: info.startSeconds, durationSeconds: info.clipSeconds };
		if (reserveAudioBytes(audio) > limits.remaining) throw new Error("Compact the session or choose a shorter interval.");
		if (info.outputHz) text += " Track " + info.audioTrack + " converted to mono PCM16 at " + info.outputHz + " Hz.";
		text += " Prepared [" + info.startSeconds + ", " + info.endSeconds + ") seconds.";
		if (info.short) text += " Decoded samples ended before the requested endpoint.";
		content.push({ type: "text", text }, audio);
	} else {
		if (input.mode === "clip" && limits.audio) throw new Error("Missing audio artifact.");
		text += limits.audio ? " This route supports tool audio." : " This route cannot receive tool audio. No audio sent.";
		content.push({ type: "text", text });
	}
	return { content, details: { ...info, sandbox } };
}

export function createReadMediaToolDefinition(cwd: string, remote = false, usage?: MediaUsage, userWav = false): ToolDefinition<typeof readMediaParameters> {
	return {
		name: "read_media", label: "Read media", description: readMediaDescription, parameters: readMediaParameters,
		executionMode: "sequential",
		async execute(id, input, signal, _update, ctx) {
			if (remote) throw new Error("This file backend does not provide media reads.");
			signal?.throwIfAborted();
			const grant = consumeToolPathBinding(input, "read_media", id);
			const filename = grant?.canonical ?? await resolveReadPathAsync(input.path, cwd, signal);
			signal?.throwIfAborted();
			const canonical = await realpath(filename);
			if (grant && path.relative(grant.canonical, canonical)) throw new Error("Authorized media path changed.");
			const limits = mediaLimits(ctx, input.mode, usage, userWav);
			grant?.assertCurrent();
			const { info, artifact } = await readLocalMedia(canonical, input, limits, signal, undefined, [cwd, ...(grant?.scope?.directories ?? [])]);
			if (path.relative(canonical, await realpath(filename))) throw new Error("Authorized media path changed.");
			grant?.assertCurrent();
			signal?.throwIfAborted();
			return mediaResult(input, info, limits, artifact);
		},
	};
}

export function createReadMediaTool(cwd: string, remote = false, usage?: MediaUsage) {
	return wrapToolDefinition(createReadMediaToolDefinition(cwd, remote, usage));
}
