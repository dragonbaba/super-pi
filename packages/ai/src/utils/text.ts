import type { InputContent, ThinkingContent, ToolCall } from "../types.ts";
import { audioNotice } from "../audio.ts";

type Content = InputContent | ThinkingContent | ToolCall;

/** Extract and join text from message content. */
export function contentText(content: string | readonly Content[], separator = "\n"): string {
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text" || block.type === "audio")
		.map((block) => block.type === "audio" ? audioNotice(block) : block.text)
		.join(separator);
}
