import { promptTokens } from "./cache-stats.ts";
import type { SessionEntry } from "./session-manager.ts";
import { formatLocaleInteger } from "../utils/number-format.ts";

function counters() {
	return { steps: 0, input: 0, output: 0, cacheRead: 0, reported: 0, timed: 0, durationMs: 0, delegationOffered: 0 };
}

function formatMode(name: string, usage: ReturnType<typeof counters>): string {
	if (!usage.steps) return "";
	const elapsed = usage.timed ? (usage.durationMs / 1000).toFixed(1) + "s" : "unknown";
	const coverage = usage.timed && usage.timed < usage.steps ? ` (${usage.timed} timed)` : "";
	const cached = usage.reported ? formatLocaleInteger(usage.cacheRead) : "unknown";
	const partial = usage.reported && usage.reported < usage.steps ? ` (${usage.reported} reported)` : "";
	return `${name} · ${usage.steps} ${usage.steps === 1 ? "step" : "steps"} · response time ${elapsed}${coverage}\n` +
		`  Input ${formatLocaleInteger(usage.input)} · cached ${cached}${partial} · output ${formatLocaleInteger(usage.output)}\n`;
}

/** On-demand /session report. Count actual parent responses on this branch, never inferred mode from effort. */
export function formatAstraModeUsage(branch: readonly SessionEntry[]): string {
	const persistent = counters(), ultra = counters();
	let requested = 0;
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message;
		if (message.provider !== "openai-codex" || message.api !== "openai-codex-responses" ||
			message.model !== "gpt-6.3-astra" || message.stopReason === "aborted" ||
			message.stopReason === "error" || message.stopReason === "pending") continue;
		const usage = Number.isFinite(message.codexPersistentDeadline) ? persistent :
			typeof message.codexUltraDelegation === "boolean" ? ultra : undefined;
		if (!usage) continue;
		usage.steps++;
		usage.input += promptTokens(message);
		usage.output += message.usage.output;
		if (message.usage.cacheReadReported !== false) {
			usage.reported++;
			usage.cacheRead += message.usage.cacheRead;
		}
		if (message.durationMs !== undefined && Number.isFinite(message.durationMs) && message.durationMs >= 0) {
			usage.timed++;
			usage.durationMs += message.durationMs;
		}
		if (message.codexUltraDelegation) {
			usage.delegationOffered++;
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "subagent") requested++;
			}
		}
	}
	if (!persistent.steps && !ultra.steps) return "";
	return formatMode("∞ Persistent", persistent) + formatMode("Ultra", ultra) +
		(ultra.steps ? `  Delegation available on ${ultra.delegationOffered} of ${ultra.steps} steps · subagent calls requested ${requested}\n` : "");
}
