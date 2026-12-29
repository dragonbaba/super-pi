import type { AssistantMessage } from "@super-pi/ai";
import { promptTokens } from "./cache-stats.ts";
import type { SessionEntry } from "./session-manager.ts";

const TRACE_REASON = /^[a-z_-]{1,48}$/;
const ADAPTER_BUILD = /^(?:source|[0-9a-f]{64})$/;

function previousConnectionAge(ms?: number): string {
	return ms !== undefined && Number.isSafeInteger(ms) && ms > 0 ? ` (${Math.floor(ms / 1000)}s)` : "";
}

/** Only show locally observed transport facts from this response, including on session replay. */
export function codexFullRequestNotice(message: AssistantMessage): string {
	const trace = message.codexRequestTrace;
	if (message.api !== "openai-codex-responses" || trace?.transport !== "websocket-full") return "";
	switch (trace.fullReason) {
		case "connection-age-limit":
			return ` The client sent full input after the WebSocket reached its local age limit${previousConnectionAge(trace.previousConnectionAgeMs)}.`;
		case "server-connection-limit": return " The client sent full input after a WebSocket connection limit error.";
		case "previous-response-unavailable": return " The client sent full input after the previous response ID was rejected.";
		case "connection-closed": return " The client sent full input because the previous WebSocket was closed.";
		case "connection-changed": return " The client sent full input because the WebSocket connection settings changed.";
		case "connection-busy": return " The client sent full input because the previous WebSocket was busy.";
		default: return "";
	}
}

/** Describe the most recent response on this branch. Imported and legacy records may lack these facts. */
export function latestCodexRequestSummary(branch: readonly SessionEntry[]): string | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type === "model_change" || entry.type === "compaction" || entry.type === "branch_summary") break;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message, trace = message.codexRequestTrace;
		if (message.api !== "openai-codex-responses" || message.stopReason === "error" || message.stopReason === "aborted" || !trace ||
			typeof trace.adapterBuild !== "string" || !ADAPTER_BUILD.test(trace.adapterBuild) ||
			!["sse", "websocket-full", "websocket-delta"].includes(trace.transport) ||
			!["leading-developer", "top-level", "absent"].includes(trace.instructions) ||
			!["unavailable", "settings-changed", "compaction", "prefix-retained", "changed"].includes(trace.history)) break;
		const item = trace.firstChangedItem;
		const position = trace.history === "changed" && item !== undefined && Number.isSafeInteger(item) && item > 0 ? ` at input item ${item}` : "";
		const reason = trace.changedSetting ?? trace.fullReason;
		const recovery = trace.recovery === "reconnected" || trace.recovery === "temporary-sse" ? ` (${trace.recovery})` : "";
		const detail = typeof reason === "string" && TRACE_REASON.test(reason) ? ` (${reason})` : "";
		const age = trace.transport === "websocket-full" && reason === "connection-age-limit" ? previousConnectionAge(trace.previousConnectionAgeMs) : "";
		return `${trace.transport}${recovery}, instructions ${trace.instructions}, history ${trace.history}${position}${detail}${age}, adapter ${trace.adapterBuild.slice(0, 16)}`;
	}
	return undefined;
}

function ascending(a: number, b: number): number { return a - b; }

/** On-demand profile of adjacent completed requests on the latest route of the current branch. */
export function getCacheTurnProfile(branch: readonly SessionEntry[]) {
	const uncached: number[] = [];
	const growth: number[] = [];
	let newer: AssistantMessage | undefined;
	let newerTokens = 0;
	let reportedCache = false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "model_change") break;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const current = entry.message;
		const tokens = promptTokens(current);
		if (!tokens || current.usage.cacheReadReported === false) break;
		if (newer) {
			if (newer.api !== current.api || newer.provider !== current.provider || newer.model !== current.model ||
				(newer.responseModel ?? newer.model) !== (current.responseModel ?? current.model)) break;
			uncached.push(newer.usage.input + newer.usage.cacheWrite);
			growth.push(newerTokens - tokens);
		}
		reportedCache ||= current.usage.cacheRead > 0 || current.usage.cacheWrite > 0;
		newer = current;
		newerTokens = tokens;
	}
	if (!reportedCache || uncached.length === 0) return undefined;
	uncached.sort(ascending);
	growth.sort(ascending);
	const count = uncached.length;
	// Nearest-rank percentiles keep the values in observed whole tokens.
	const middle = Math.ceil(count / 2) - 1;
	return {
		count,
		uncachedMedian: uncached[middle]!,
		uncachedP95: uncached[Math.ceil(0.95 * count) - 1]!,
		growthMedian: growth[middle]!,
	};
}
