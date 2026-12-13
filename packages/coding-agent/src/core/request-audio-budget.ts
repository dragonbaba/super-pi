import { MAX_DECODED_AUDIO_BYTES, projectAudioHistory, reserveAudioBytes, type Api, type Model } from "@super-pi/ai";
import type { ExtensionContext } from "./extensions/types.ts";
import { convertToLlm } from "./messages.ts";
import { sessionEntryToContextMessages } from "./session-manager.ts";

/** Remaining decoded bytes for a supported route, before the current parent tool result is committed. */
export function remainingToolAudioBytes(ctx: ExtensionContext, model: Model<Api>): number {
	let remaining = MAX_DECODED_AUDIO_BYTES;
	if (!ctx.sessionManager) return remaining;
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
	return remaining;
}
