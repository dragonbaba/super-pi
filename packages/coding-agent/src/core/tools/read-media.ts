import { realpath } from "node:fs/promises";
import path from "node:path";
import { Type, type Static } from "typebox";
import {
	acceptsAudio, MAX_AUDIO_SECONDS, MAX_DECODED_AUDIO_BYTES, projectAudioHistory, reserveAudioBytes,
	RESERVED_AUDIO_BYTES_PER_SECOND, type AudioContent, type InputContent,
} from "@super-pi/ai";
import { readLocalMedia, type MediaInfo, type MediaLimits } from "../../utils/local-media.mjs";
import { MAX_CODEMODE_AUDIO_CHARS } from "../codemode-result.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { consumeToolPathBinding } from "../files/tool-path-authorization.ts";
import { convertToLlm } from "../messages.ts";
import { sessionEntryToContextMessages } from "../session-manager.ts";
import { resolveReadPathAsync } from "./path-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

export const readMediaParameters = Type.Object({
	path: Type.String({ minLength: 1, description: "One local media file" }),
	mode: Type.Union([Type.Literal("info"), Type.Literal("clip")]),
	start: Type.Optional(Type.Number({ minimum: 0, description: "First included time in seconds, default 0" })),
	end: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "Excluded end in seconds, default file end" })),
	version: Type.Optional(Type.String({ description: "Source version from info. Reuse to detect a changed recording." })),
}, { additionalProperties: false });

export type ReadMediaInput = Static<typeof readMediaParameters>;
export const readMediaDescription = "Inspect local audio or video headers with mode info. For 16-bit PCM WAV, use clip with start and end in seconds to hear a short interval on a supported route. Pass the info version to detect changes. In CodeMode use await show(result.ref) for the actual audio. No edit snapshot.";

export function mediaLimits(ctx: ExtensionContext | undefined, mode: unknown): MediaLimits {
	const model = ctx?.model;
	const audio = !!model && acceptsAudio(model, "toolResult");
	let remaining = MAX_DECODED_AUDIO_BYTES;
	if (audio && mode === "clip" && ctx?.sessionManager) {
		const messages = [];
		for (const entry of ctx.sessionManager.buildContextEntries()) {
			for (const message of sessionEntryToContextMessages(entry)) messages.push(message);
		}
		const projected = projectAudioHistory({ messages: convertToLlm(messages) }, model);
		for (const message of projected.messages) {
			if ((message.role === "user" || message.role === "toolResult") && Array.isArray(message.content)) {
				for (const block of message.content) if (block.type === "audio") remaining -= reserveAudioBytes(block);
			}
		}
	}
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
	else text += " Container signature only. Track details and duration unknown.";
	if (bytes) {
		if (!limits.audio || input.mode !== "clip" || !info.nativeWav || !Number.isFinite(info.startSeconds) ||
			!info.clipSeconds || bytes.length > limits.bytes) throw new Error("Unexpected audio artifact.");
		const audio: AudioContent = { type: "audio", mimeType: "audio/wav", data: bytes.toString("base64"),
			source: path.basename(input.path), startSeconds: info.startSeconds, durationSeconds: info.clipSeconds };
		if (reserveAudioBytes(audio) > limits.remaining) throw new Error("Compact the session or choose a shorter interval.");
		text += " Prepared [" + info.startSeconds + ", " + info.endSeconds + ") seconds.";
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
			const { info, audio } = await readLocalMedia(canonical, input, limits, signal);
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
