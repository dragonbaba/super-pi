import type { AssistantMessage, Context, InputContent, Message, Tool, Usage } from "../types.ts";
import { estimateAudioTokens } from "../audio.ts";

const HISTORICAL_CONTEXT_USAGE = Symbol.for("pi.historical-context-usage.v1");
const CURRENT_CONTEXT_USAGE = Symbol.for("pi.current-context-usage.v1");
type EpochMessage = AssistantMessage & { [HISTORICAL_CONTEXT_USAGE]?: boolean; [CURRENT_CONTEXT_USAGE]?: boolean };

/** Compaction setup only. Preserve billing/content; exclude retained usage from the new request epoch.
 * The enumerable symbol survives object spreads but never enters JSON/provider wire payloads.
 */
export function withHistoricalContextUsage(message: AssistantMessage): AssistantMessage {
	if ((message as EpochMessage)[HISTORICAL_CONTEXT_USAGE] && !(message as EpochMessage)[CURRENT_CONTEXT_USAGE]) return message;
	const historical = { ...message, [HISTORICAL_CONTEXT_USAGE]: true, [CURRENT_CONTEXT_USAGE]: false };
	return historical;
}

/** One metadata view of the response selected by the session's current-epoch owner. */
export function withCurrentContextUsage(message: AssistantMessage): AssistantMessage {
	const current = { ...message, [HISTORICAL_CONTEXT_USAGE]: false, [CURRENT_CONTEXT_USAGE]: true };
	return current;
}

export interface ContextUsageEstimate {
	/** Estimated total context tokens. */
	tokens: number;
	/** Tokens reported by the most recent applicable assistant usage block. */
	usageTokens: number;
	/** Estimated tokens after the most recent applicable assistant usage block. */
	trailingTokens: number;
	/** Index of the applicable message that provided usage, or null when none exists. */
	lastUsageIndex: number | null;
}

// Conservative request headroom heuristic; provider-reported usage stays authoritative.
const CHARS_PER_TOKEN = 3.5;
// Text calibration must not change the existing 1200-token image placeholder.
const ESTIMATED_IMAGE_CHARS = 1200 * CHARS_PER_TOKEN;

export function calculateContextTokens(usage: Usage, api?: AssistantMessage["api"]): number {
	// Some Converse totals exclude both cache buckets. Correct the read view of
	// older checkpoints as well, without rewriting their original billing data.
	if (api === "bedrock-converse-stream") {
		const parts = (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
		return Math.max(usage.totalTokens || 0, parts);
	}
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
}

function estimateTextAndImageContentChars(content: string | Array<InputContent>): number {
	if (typeof content === "string") return content.length;

	let chars = 0;
	for (const block of content) chars += block.type === "text" ? block.text.length :
		block.type === "audio" ? estimateAudioTokens(block) * CHARS_PER_TOKEN : ESTIMATED_IMAGE_CHARS;
	return chars;
}

export function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateTextAndImageContentTokens(content: string | Array<InputContent>): number {
	return Math.ceil(estimateTextAndImageContentChars(content) / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(message: Message, toolCalling = true): number {
	let chars = 0;

	if (message.role === "user") return estimateTextAndImageContentTokens(message.content);
	if (message.role === "toolResult") {
		if (toolCalling) return estimateTextAndImageContentTokens(message.content);
		// Count contextForModelCapabilities' plain history without joining or
		// copying the complete result just to estimate it.
		let outputChars = Math.max(0, message.content.length - 1);
		for (const block of message.content) outputChars += block.type === "text" ? block.text.length : 16 + block.mimeType.length;
		return Math.ceil((15 + message.toolName.length + (outputChars || 11)) / CHARS_PER_TOKEN);
	}

	for (const block of message.content) {
		if (block.type === "text") {
			chars += block.text.length;
		} else if (block.type === "thinking") {
			chars += block.thinking.length;
		} else {
			const args: unknown = block.arguments;
			chars += block.name.length + (!toolCalling && typeof args === "string" ? args.length : safeJsonStringify(args).length) + (toolCalling ? 0 : 13);
		}
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

function getLastAssistantUsageIndex(messages: readonly Message[], toolCalling = true): number {
	let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
	let usageIndex = -1;
	let explicitEpoch = false;

	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "assistant") {
			const assistant = message as AssistantMessage;
			const currentEpoch = (assistant as EpochMessage)[CURRENT_CONTEXT_USAGE] === true;
			if (currentEpoch) { explicitEpoch = true; usageIndex = -1; }
			if (!toolCalling) {
				let retained = false;
				for (const block of assistant.content) if (block.type !== "thinking" || block.thinking) { retained = true; break; }
				if (!retained) continue;
			}
			// A newer prefix message was inserted after this response (for example, a
			// compaction summary), so its usage cannot describe the current prefix.
			// An explicit epoch owner already verified the canonical prefix by identity;
			// historical clock skew cannot invalidate that committed response.
			const usageAppliesToPrefix = currentEpoch || assistant.timestamp >= latestPrefixTimestamp;
			if (
				usageAppliesToPrefix &&
				!(assistant as EpochMessage)[HISTORICAL_CONTEXT_USAGE] &&
				(!explicitEpoch || currentEpoch) &&
				assistant.stopReason !== "aborted" &&
				assistant.stopReason !== "error" &&
				calculateContextTokens(assistant.usage, assistant.api) > 0
			) {
				usageIndex = i;
			}
		}
		latestPrefixTimestamp = Math.max(latestPrefixTimestamp, message.timestamp);
	}

	return usageIndex;
}

function estimateMessages(messages: readonly Message[], toolCalling = true): ContextUsageEstimate {
	const usageIndex = getLastAssistantUsageIndex(messages, toolCalling);
	if (usageIndex >= 0) {
		const latest = messages[usageIndex] as AssistantMessage;
		const usageTokens = calculateContextTokens(latest.usage, latest.api);
		let trailingTokens = 0;
		for (let i = usageIndex + 1; i < messages.length; i++) {
			trailingTokens += estimateMessageTokens(messages[i], toolCalling);
		}
		return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: usageIndex };
	}

	let tokens = 0;
	for (const message of messages) tokens += estimateMessageTokens(message, toolCalling);
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

function estimateToolsTokens(tools: readonly Tool[] | undefined): number {
	if (!tools || tools.length === 0) return 0;
	return estimateTextTokens(safeJsonStringify(tools));
}

function addToolIndexesByName(tools: readonly Tool[], toolName: string, selectedIndexes: bigint): bigint {
	for (let toolIndex = 0; toolIndex < tools.length; toolIndex++) {
		if (tools[toolIndex].name === toolName) selectedIndexes |= 1n << BigInt(toolIndex);
	}
	return selectedIndexes;
}

function estimateAddedToolsTokens(
	messages: readonly Message[],
	startIndex: number,
	tools: readonly Tool[] | undefined,
): number {
	if (!tools || tools.length === 0) return 0;
	let selectedIndexes = 0n;
	for (let messageIndex = startIndex; messageIndex < messages.length; messageIndex++) {
		const message = messages[messageIndex];
		if (message.role !== "toolResult") continue;
		const addedToolNames = message.addedToolNames;
		if (!addedToolNames) continue;
		for (let nameIndex = 0; nameIndex < addedToolNames.length; nameIndex++) {
			selectedIndexes = addToolIndexesByName(tools, addedToolNames[nameIndex], selectedIndexes);
		}
	}
	if (selectedIndexes === 0n) return 0;
	let chars = 2;
	let selectedCount = 0;
	let toolBit = 1n;
	for (let toolIndex = 0; toolIndex < tools.length; toolIndex++) {
		const tool = tools[toolIndex];
		if ((selectedIndexes & toolBit) !== 0n) {
			if (selectedCount > 0) chars++;
			chars += safeJsonStringify(tool).length;
			selectedCount++;
		}
		toolBit <<= 1n;
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

function isMessageArray(value: Context | readonly Message[]): value is readonly Message[] {
	return Array.isArray(value);
}

export function estimateContextTokens(context: Context | readonly Message[], toolCalling = true): ContextUsageEstimate {
	if (isMessageArray(context)) return estimateMessages(context, toolCalling);
	const estimate = estimateContextTokensFromParts(context.systemPrompt, context.messages, context.tools, toolCalling);
	if (context.responsesHistory && estimate.lastUsageIndex === null) {
		estimate.tokens += context.responsesHistory.reservedTokens;
		estimate.trailingTokens += context.responsesHistory.reservedTokens;
	}
	return estimate;
}

export function estimateContextTokensFromParts(
	systemPrompt: string | undefined,
	messages: readonly Message[],
	tools: readonly Tool[] | undefined,
	toolCalling = true,
): ContextUsageEstimate {
	const estimate = estimateMessages(messages, toolCalling);
	if (!toolCalling) tools = undefined;
	if (estimate.lastUsageIndex !== null) {
		const addedToolTokens = estimateAddedToolsTokens(messages, estimate.lastUsageIndex + 1, tools);
		return {
			tokens: estimate.tokens + addedToolTokens,
			usageTokens: estimate.usageTokens,
			trailingTokens: estimate.trailingTokens + addedToolTokens,
			lastUsageIndex: estimate.lastUsageIndex,
		};
	}

	const prefixTokens =
		(systemPrompt ? estimateTextTokens(systemPrompt) : 0) + estimateToolsTokens(tools);

	return {
		tokens: estimate.tokens + prefixTokens,
		usageTokens: estimate.usageTokens,
		trailingTokens: estimate.trailingTokens + prefixTokens,
		lastUsageIndex: estimate.lastUsageIndex,
	};
}
