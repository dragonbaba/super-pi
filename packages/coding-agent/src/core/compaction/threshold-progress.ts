import { createHash } from "node:crypto";
import { calculateContextTokens, type AssistantMessage, type Model } from "@super-pi/ai";
import { sessionEntryToContextMessages, type CompactionEntry, type SessionEntry } from "../session-manager.ts";
import { estimateTokens } from "./compaction.ts";
import { isLocalCompactionMaintenance } from "./normalize-checkpoint.ts";

export type ThresholdAction = "compact" | "summarize" | "stalled" | "unknown";
interface CheckpointDetails {
	maintenance?: string;
	remoteCompaction?: { requestScope?: string };
	contextAccounting?: {
		reason?: string;
		owner?: { provider: string; model: string; api?: string };
		contextWindow?: number;
		thresholdTokens?: number;
		endpoint?: string;
		prefixTokens?: number;
		materializedTokensAfter?: number;
	};
}

export function compactionEndpoint(model: Model<any>): string {
	return createHash("sha256").update(model.baseUrl ?? "").digest("hex");
}

function trustedInput(message: AssistantMessage): number | undefined {
	if (message.usage.inputUnverified) return undefined;
	const { input, cacheRead, cacheWrite, output } = message.usage;
	if (!(input >= 0 && cacheRead >= 0 && cacheWrite >= 0 && output >= 0)) return undefined;
	const tokens = input + cacheRead + cacheWrite;
	if (!Number.isSafeInteger(tokens) || tokens === 0 || !Number.isSafeInteger(output) ||
		calculateContextTokens(message.usage, message.api) !== tokens + output) return undefined;
	return tokens;
}

function ordinary(entry: SessionEntry, model: Model<any>): AssistantMessage | undefined {
	if (entry.type !== "message" || entry.message.role !== "assistant") return undefined;
	const message = entry.message;
	if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "pending" ||
		message.provider !== model.provider || message.api !== model.api || message.model !== model.id || !message.usage) return undefined;
	const total = calculateContextTokens(message.usage, message.api);
	return Number.isFinite(total) && total > 0 ? message : undefined;
}

function previousCheckpoint(branch: SessionEntry[], end: number): number {
	for (let i = end - 1; i >= 0; i--) {
		if (branch[i].type === "compaction" && !isLocalCompactionMaintenance(branch[i])) return i;
	}
	return -1;
}

function samePolicy(details: CheckpointDetails | undefined, model: Model<any>, threshold: number, endpoint: string): boolean {
	const accounting = details?.contextAccounting;
	const owner = accounting?.owner;
	return accounting?.reason === "threshold" && owner?.provider === model.provider && owner.model === model.id &&
		(!owner.api || owner.api === model.api) && accounting.thresholdTokens === threshold &&
		(accounting.contextWindow === undefined || accounting.contextWindow === model.contextWindow) &&
		(!accounting.endpoint || endpoint === accounting.endpoint);
}

/** Called only for an already over-threshold provider estimate. Never on status/usage reads.
 * Replay at most two adjacent generations, ignoring local rewrites of the same checkpoint.
 * The first valid ordinary response proves progress. Later growth can reopen the decision.
 */
export function thresholdProgress(branch: SessionEntry[], model: Model<any>, threshold: number, prefixTokens: number): ThresholdAction {
	const index = previousCheckpoint(branch, branch.length);
	if (index < 0) return "compact";
	const checkpoint = branch[index] as CompactionEntry;
	const details = checkpoint.details as CheckpointDetails | undefined;
	const endpoint = compactionEndpoint(model);
	if (!samePolicy(details, model, threshold, endpoint)) return "compact";
	const accounting = details!.contextAccounting!;
	let first: AssistantMessage | undefined;
	let added = accounting.prefixTokens === undefined ? 0 : Math.max(0, prefixTokens - accounting.prefixTokens);
	let generatedAndTrailing = 0;
	for (let i = index + 1; i < branch.length; i++) {
		const entry = branch[i];
		const response = ordinary(entry, model);
		if (response) {
			const input = trustedInput(response);
			if (input !== undefined && input < threshold) return "compact";
			if (!first) first = response;
			// Include the first output in new history, never in the input comparison.
			if (Number.isSafeInteger(response.usage.output) && response.usage.output > 0)
				generatedAndTrailing += response.usage.output;
		} else {
			const message = entry.type === "message" ? entry.message :
				entry.type === "branch_summary" || entry.type === "custom_message" ? sessionEntryToContextMessages(entry)[0] : undefined;
			if (!message || message.role === "assistant" || message.role === "compactionSummary" ||
				(message.role === "bashExecution" && message.excludeFromContext)) continue;
			if (!first) added += estimateTokens(message);
			else generatedAndTrailing += estimateTokens(message);
		}
	}
	if (!first) return "compact";
	const input = trustedInput(first);
	// A chars/4 prune can overstate savings. Give the real summarizer its first attempt.
	if (details?.maintenance === "tool-result-prune-v1") return "summarize";
	if (!accounting.owner?.api || input === undefined || (details?.remoteCompaction?.requestScope && details.remoteCompaction.requestScope !== first.responsesScope))
		return "unknown";
	const prior = previousCheckpoint(branch, index);
	let before: AssistantMessage | undefined;
	for (let i = index - 1; i > prior; i--) {
		before = ordinary(branch[i], model);
		if (before) break;
	}
	const previousInput = before && trustedInput(before);
	if (!before || previousInput === undefined || before.responseModel !== first.responseModel ||
		(before.responsesScope && first.responsesScope !== before.responsesScope)) return "unknown";
	// Only pre-request additions can explain a first input already above the line.
	if (added > input - threshold) return "compact";
	// A large new history may warrant another cut even if the first input never fell.
	// Never credit more estimated retained history than actual new work. In particular
	// a checkpoint estimated just below threshold cannot turn a short reply into growth.
	const growth = added + generatedAndTrailing;
	const baseline = accounting.materializedTokensAfter;
	if (baseline != null && baseline < threshold && growth + Math.min(growth, baseline) >= threshold) return "compact";
	if (input >= previousInput) return "stalled";
	// A measurable decrease above threshold buys at most one additional summary.
	if (prior >= 0) {
		const previous = (branch[prior] as CompactionEntry).details as CheckpointDetails | undefined;
		if (previous?.maintenance !== "tool-result-prune-v1" && samePolicy(previous, model, threshold, endpoint)) {
			for (let i = prior + 1; i < index; i++) {
				const response = ordinary(branch[i], model);
				if (!response) continue;
				const priorInput = trustedInput(response);
				if (priorInput !== undefined && priorInput < threshold) return "summarize";
			}
			return "stalled";
		}
	}
	return "summarize";
}
