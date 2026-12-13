import { realpath } from "node:fs/promises";
import path from "node:path";
import { Type, type Static } from "typebox";
import {
	acceptsAudio, MAX_AUDIO_SECONDS, MAX_DECODED_AUDIO_BYTES, reserveAudioBytes,
	RESERVED_AUDIO_BYTES_PER_SECOND, type AudioContent, type InputContent,
} from "@super-pi/ai";
import { readLocalMedia, type MediaInfo, type MediaLimits } from "../../utils/local-media.mjs";
import { MAX_CODEMODE_AUDIO_CHARS } from "../codemode-result.ts";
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
	version: Type.Optional(Type.String({ description: "Source version from info. Reuse to detect a changed recording." })),
}, { additionalProperties: false });

export type ReadMediaInput = Static<typeof readMediaParameters>;
export const readMediaDescription = "Use info to inspect local audio or video tracks. For audio files, use clip with start and end in seconds from the selected track start. PCM16 WAV works directly. Other audio needs local FFmpeg and returns mono PCM. Pass the info version to detect changes. In CodeMode use await show(result.ref) to send audio on a supported route. No edit snapshot.";

export function mediaLimits(ctx: ExtensionContext | undefined, mode: unknown): MediaLimits {
	const model = ctx?.model;
	const audio = !!model && acceptsAudio(model, "toolResult");
	const remaining = audio && mode === "clip" ? remainingToolAudioBytes(ctx, model) : MAX_DECODED_AUDIO_BYTES;
	return { audio, bytes: Math.floor(MAX_CODEMODE_AUDIO_CHARS / 4) * 3, remaining, seconds: MAX_AUDIO_SECONDS,
		byteRate: RESERVED_AUDIO_BYTES_PER_SECOND };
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

export function createReadMediaToolDefinition(cwd: string, remote = false): ToolDefinition<typeof readMediaParameters> {
	return {
		name: "read_media", label: "Read media", description: readMediaDescription, parameters: readMediaParameters,
		executionMode: "sequential",
		async execute(id, input, signal, _update, ctx) {
			if (remote) throw new Error("This file backend does not provide media reads.");
			signal?.throwIfAborted();
			const grant = consumeToolPathBinding(input, "read_media", id);
			const filename = await resolveReadPathAsync(input.path, cwd);
			const canonical = await realpath(filename);
			if (grant && path.relative(grant.canonical, canonical)) throw new Error("Authorized media path changed.");
			const limits = mediaLimits(ctx, input.mode);
			grant?.assertCurrent();
			const { info, audio } = await readLocalMedia(canonical, input, limits, signal, undefined, [cwd, ...(grant?.scope?.directories ?? [])]);
			if (path.relative(canonical, await realpath(filename))) throw new Error("Authorized media path changed.");
			grant?.assertCurrent();
			signal?.throwIfAborted();
			return mediaResult(input, info, limits, audio);
		},
	};
}

export function createReadMediaTool(cwd: string, remote = false) {
	return wrapToolDefinition(createReadMediaToolDefinition(cwd, remote));
}
