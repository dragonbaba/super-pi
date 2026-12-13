import type { AudioContent, Context, InputContent, TextContent } from "./types.ts";

/** Approximate context size. Billing uses a separate multiplier. */
export function estimateAudioTokens(audio: { durationSeconds?: number }): number {
	const duration = audio.durationSeconds;
	return typeof duration === "number" && Number.isFinite(duration) && duration > 0 ? Math.ceil(duration * 10) : 0;
}

/** Never interpolate the data or resolve a path when projecting saved media. */
export function audioNotice(audio: Partial<AudioContent>, reason = "audio unavailable here"): string {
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
export function omitAudioBlocks(blocks: InputContent[]): InputContent[] {
	let content: InputContent[] | undefined;
	for (let j = 0; j < blocks.length; j++) {
		const block = blocks[j]!;
		if (block?.type !== "audio") continue;
		content ??= blocks.slice();
		content[j] = omittedAudio(block);
	}
	return content ?? blocks;
}

/** Build a request view without changing a saved message, a tool pair or its source blocks. */
export function projectAudioHistory(context: Context): Context {
	let messages: Context["messages"] | undefined;
	for (let i = 0; i < context.messages.length; i++) {
		const message = context.messages[i]!;
		if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) continue;
		const content = omitAudioBlocks(message.content);
		if (content !== message.content) {
			messages ??= context.messages.slice();
			messages[i] = { ...message, content };
		}
	}
	return messages ? { ...context, messages } : context;
}
