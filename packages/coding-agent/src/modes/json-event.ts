import { omitAudioBlocks, type AssistantMessage } from "@super-pi/ai";
import type { AgentMessage } from "@super-pi/agent-core";
import type { AgentSessionEvent } from "../core/agent-session.ts";

type WithoutPartial<T> = T extends { partial: unknown } ? Omit<T, "partial"> : T;

type ToJsonEvent<T> = T extends {
	type: "message_update";
	assistantMessageEvent: infer TAssistantMessageEvent;
}
	? {
			type: "message_update";
			usage: AssistantMessage["usage"];
			assistantMessageEvent: WithoutPartial<TAssistantMessageEvent>;
		}
	: T;

/** Session event shape emitted by the JSON and RPC stdout protocols. */
export type JsonAgentSessionEvent = ToJsonEvent<AgentSessionEvent>;

type MessageUpdateEvent = Extract<AgentSessionEvent, { type: "message_update" }>;
type JsonMessageUpdateEvent = Extract<JsonAgentSessionEvent, { type: "message_update" }>;

function jsonMessage<T extends AgentMessage>(message: T): T {
	if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) return message;
	const content = omitAudioBlocks(message.content);
	return content === message.content ? message : { ...message, content };
}

/** JSONL and CLI RPC support text and images. Keep the canonical session untouched. */
export function jsonMessages<T extends AgentMessage>(messages: T[]): T[] {
	let view: T[] | undefined;
	for (let i = 0; i < messages.length; i++) {
		const message = jsonMessage(messages[i]!);
		if (message === messages[i]) continue;
		view ??= messages.slice();
		view[i] = message;
	}
	return view ?? messages;
}

function jsonToolResult(result: unknown): unknown {
	if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return result;
	const content = omitAudioBlocks(result.content);
	return content === result.content ? result : { ...result, content };
}

function hasAudio(blocks: readonly { type: string }[] | undefined): boolean {
	if (blocks) for (let i = 0; i < blocks.length; i++) if (blocks[i]?.type === "audio") return true;
	return false;
}

/**
 * Remove cumulative assistant snapshots from streaming wire events.
 * `message_start` provides the initial message, deltas build it, and
 * `message_end` provides the final authoritative message.
 */
export function toJsonEvent(event: MessageUpdateEvent): JsonMessageUpdateEvent;
export function toJsonEvent(event: AgentSessionEvent): JsonAgentSessionEvent;
export function toJsonEvent(event: AgentSessionEvent): JsonAgentSessionEvent {
	switch (event.type) {
		case "message_start":
		case "message_end": {
			const message = jsonMessage(event.message);
			// A projected presentation has offsets into the original blocks. Omit it as a unit.
			if (event.type === "message_end" && event.toolResultPresentation &&
				(message !== event.message || hasAudio(event.toolResultPresentation.modelContent) || hasAudio(event.toolResultPresentation.uiContent))) {
				const { toolResultPresentation: _presentation, ...rest } = event;
				return { ...rest, message };
			}
			return message === event.message ? event : { ...event, message };
		}
		case "entry_appended": {
			if (event.entry.type !== "message") return event;
			const message = jsonMessage(event.entry.message);
			return message === event.entry.message ? event : { ...event, entry: { ...event.entry, message } };
		}
		case "tool_execution_update": {
			const partialResult = jsonToolResult(event.partialResult);
			return partialResult === event.partialResult ? event : { ...event, partialResult };
		}
		case "tool_execution_end": {
			const result = jsonToolResult(event.result);
			return result === event.result ? event : { ...event, result };
		}
		case "turn_end": {
			const message = jsonMessage(event.message);
			const toolResults = jsonMessages(event.toolResults);
			return message === event.message && toolResults === event.toolResults ? event : { ...event, message, toolResults };
		}
		case "agent_end": {
			const messages = jsonMessages(event.messages);
			return messages === event.messages ? event : { ...event, messages };
		}
		case "message_update": break;
		default: return event;
	}

	const assistantMessageEvent = event.assistantMessageEvent;
	const usage = (event.message as AssistantMessage).usage;
	if (!("partial" in assistantMessageEvent)) {
		return { type: "message_update", usage, assistantMessageEvent };
	}

	const { partial: _partial, ...deltaEvent } = assistantMessageEvent;
	return { type: "message_update", usage, assistantMessageEvent: deltaEvent };
}
