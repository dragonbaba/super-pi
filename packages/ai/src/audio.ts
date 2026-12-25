import type { Api, AssistantMessage, AudioContent, Context, InputContent, Model, TextContent } from "./types.ts";

export function astraAudioRoute(model: Model<Api>): "subscription" | "api" | undefined {
	if (model.id !== "gpt-6.3-astra" || !model.input.includes("audio") || !model.input.includes("image")) return;
	if (model.provider === "openai-codex" && model.api === "openai-codex-responses" &&
		model.baseUrl === "https://chatgpt.com/backend-api") return "subscription";
	if (model.provider === "openai" && model.api === "openai-responses" &&
		model.baseUrl === "https://api.openai.com/v1") return "api";
}

export function acceptsAudio(model: Model<Api>, position: "user" | "toolResult"): boolean {
	if (model.capabilities?.inputModalities.audio === false) return false;
	const route = astraAudioRoute(model);
	return position === "user" ? route !== undefined : route === "subscription" && model.capabilities?.toolCalling !== false;
}

// Only a positive rejection on this model retires earlier audio. Transport and
// authentication errors can mention the field without rejecting its contents.
const AUDIO_REJECTION = /\b(?:invalid_audio(?:_format)?|unsupported_audio|audio_too_large|audio input is not supported by this model)\b|\binput_audio\b.{0,100}\b(?:not supported|unsupported|invalid|too large)\b|\b(?:unsupported|invalid value|does not support)\b.{0,80}\binput_audio\b/i;

export function audioErrorMessage(message: string, code: unknown): string {
	return typeof code === "string" && AUDIO_REJECTION.test(code) ? "Audio request rejected. " + message : message;
}

export const COMPACTED_AUDIO_REASON = "audio omitted during compaction";
export const REJECTED_AUDIO_REASON = "earlier audio request rejected";
export const UNAVAILABLE_AUDIO_REASON = "audio unavailable here";

export function rejectsEarlierAudio(message: AssistantMessage, model: Model<Api>): boolean {
	return message.stopReason === "error" && message.provider === model.provider &&
		message.model === model.id && message.api === model.api && !!message.errorMessage &&
		(message.errorMessage.startsWith("Audio request rejected.") || AUDIO_REJECTION.test(message.errorMessage));
}

export function hasAudioHistory(context: Context): boolean {
	for (const message of context.messages) {
		if ((message.role === "user" || message.role === "toolResult") && Array.isArray(message.content)) {
			for (const part of message.content) if (part?.type === "audio") return true;
		}
	}
	return false;
}

/** Approximate context size. Billing uses a separate multiplier. */
export function estimateAudioTokens(audio: { durationSeconds?: number }): number {
	const duration = audio.durationSeconds;
	return typeof duration === "number" && Number.isFinite(duration) && duration > 0 ? Math.ceil(duration * 10) : 0;
}

/** Never interpolate the data or resolve a path when projecting saved media. */
export function audioNotice(audio: Partial<AudioContent>, reason = UNAVAILABLE_AUDIO_REASON): string {
	const label = typeof audio.source === "string" ? audio.source.slice(0, 256).replace(/[\x00-\x1f\x7f-\x9f\[\]]/g, " ") : "";
	const start = audio.startSeconds ?? 0;
	const duration = audio.durationSeconds;
	const range = Number.isFinite(start) && start >= 0 && typeof duration === "number" && Number.isFinite(duration) && duration > 0
		? " [" + start + ", " + Number((start + duration).toFixed(6)) + ")s" : "";
	return "[audio" + (audio.mimeType === "audio/wav" ? " audio/wav" : "") + (label ? " " + label : "") + range +
		" omitted. " + reason + ". Request the source clip again on a compatible route if needed.]";
}

export function omittedAudio(audio: Partial<AudioContent>, reason?: string): TextContent {
	return { type: "text", text: audioNotice(audio, reason) };
}

/** Copy only arrays containing audio. Other blocks retain their original identities. */
export function omitAudioBlocks(blocks: InputContent[], reason?: string): InputContent[] {
	let content: InputContent[] | undefined;
	for (let j = 0; j < blocks.length; j++) {
		const block = blocks[j]!;
		if (block?.type !== "audio") continue;
		content ??= blocks.slice();
		content[j] = omittedAudio(block, reason);
	}
	return content ?? blocks;
}

/** Checkpoints and their remote previews share the same lightweight references. */
export function compactAudioMessage<T extends { role: string; content?: unknown }>(message: T, reason = COMPACTED_AUDIO_REASON): T {
	if ((message.role !== "user" && message.role !== "toolResult" && message.role !== "custom") ||
		!Array.isArray(message.content)) return message;
	const content = omitAudioBlocks(message.content, reason);
	return content === message.content ? message : { ...message, content };
}

/** Build a request view without changing a saved message, a tool pair or its source blocks. */
export function projectAudioHistory(context: Context, model?: Model<Api>): Context {
	let messages: Context["messages"] | undefined;
	const user = model && acceptsAudio(model, "user");
	const tools = model && acceptsAudio(model, "toolResult");
	let rejected = false;
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i]!;
		if (user && message.role === "assistant" && rejectsEarlierAudio(message, model)) {
			rejected = true;
		}
		if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) continue;
		if (!rejected && (message.role === "user" ? user : tools)) continue;
		const content = omitAudioBlocks(message.content, rejected ? REJECTED_AUDIO_REASON : undefined);
		if (content !== message.content) {
			messages ??= context.messages.slice();
			messages[i] = { ...message, content };
		}
	}
	return messages ? { ...context, messages } : context;
}
