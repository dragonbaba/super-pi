import { type AgentMessage, COMPACTION_CHARS_PER_TOKEN } from "@super-pi/agent-core";
import type { Model } from "@super-pi/ai/compat";
import type { CompactionEntry, SessionEntry, SessionManager } from "../session-manager.ts";
import { calculateContextTokens, estimateContextTokens, estimateTokens } from "./compaction.ts";

export function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

function isPendingPaidEntry(entry: SessionEntry, model: Model<any>): boolean {
	if (entry.type !== "custom" || entry.customType !== "compaction-usage-ledger-v2") return false;
	const data = entry.data as Record<string, unknown> | undefined;
	return !!data && typeof data === "object" && !Array.isArray(data) &&
		data.schemaVersion === 2 && data.component === "remote_compaction" &&
		data.status === "provider_completed" && data.model === `${model.provider}/${model.id}` &&
		typeof data.operationId === "string";
}

export function hasPendingPaidCompactionBoundary(entries: SessionEntry[], model: Model<any> | undefined): boolean {
	if (!model) return false;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "compaction") break;
		if (isPendingPaidEntry(entry, model)) return true;
	}
	return false;
}

// Usage and threshold checks need only the current epoch. Keep positions, never a branch
// array or an estimate: messages, model, usage and settings can change in place.
export class ContextUsageCursor {
	private readonly manager: SessionManager;
	private generation = -1;
	private leaf: string | null = null;
	private assistantId?: string;
	private ledgerId?: string;
	private checkpointId?: string;

	get checkpoint(): CompactionEntry | undefined {
		const entry = this.checkpointId ? this.manager.getEntry(this.checkpointId) : undefined;
		return entry?.type === "compaction" ? entry : undefined;
	}

	constructor(manager: SessionManager) {
		this.manager = manager;
	}

	refresh(): void {
		const manager = this.manager;
		const generation = manager.getContextGeneration();
		const leaf = manager.getLeafId();
		const rebuild = generation !== this.generation;
		if (!rebuild && leaf === this.leaf) return;
		const stop = rebuild ? null : this.leaf;
		let assistantId: string | undefined;
		let ledgerId: string | undefined;
		let entry = manager.getLeafEntry();
		while (entry && entry.id !== stop && entry.type !== "compaction") {
			if (entry.type === "message" && entry.message.role === "assistant") assistantId ??= entry.id;
			if (entry.type === "custom" && entry.customType === "compaction-usage-ledger-v2") ledgerId ??= entry.id;
			entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
		}
		if (rebuild) this.checkpointId = entry?.type === "compaction" ? entry.id : undefined;
		this.assistantId = assistantId ?? (rebuild ? undefined : this.assistantId);
		this.ledgerId = ledgerId ?? (rebuild ? undefined : this.ledgerId);
		this.generation = generation;
		this.leaf = leaf;
	}

	hasPendingBoundary(model: Model<any> | undefined): boolean {
		if (!model || !this.ledgerId) return false;
		let entry = this.manager.getEntry(this.ledgerId);
		while (entry && entry.type !== "compaction") {
			if (isPendingPaidEntry(entry, model)) return true;
			entry = entry.parentId ? this.manager.getEntry(entry.parentId) : undefined;
		}
		return false;
	}

	contains(message: AgentMessage): boolean {
		if (!this.assistantId) return false;
		let entry = this.manager.getEntry(this.assistantId);
		while (entry && entry.type !== "compaction") {
			if (entry.type === "message" && entry.message === message) return true;
			entry = entry.parentId ? this.manager.getEntry(entry.parentId) : undefined;
		}
		return false;
	}
}

function getPersistedMaterializedBaseline(latestCompaction: CompactionEntry, model?: Model<any>, policyThreshold?: number): number | null {
	const details = latestCompaction.details as
		| { contextAccounting?: { schemaVersion?: number; materializedTokensAfter?: number; thresholdTokens?: number; owner?: { provider?: string; model?: string } } }
		| undefined;
	const accounting = details?.contextAccounting;
	// The no-loop baseline belongs to one model and one threshold. A changed policy
	// gets one new attempt; the resulting checkpoint establishes its own baseline.
	if (accounting?.owner && model && (accounting.owner.provider !== model.provider || accounting.owner.model !== model.id)) return 0;
	if (policyThreshold !== undefined && Number.isFinite(accounting?.thresholdTokens) && accounting!.thresholdTokens !== policyThreshold) return 0;
	if (accounting?.schemaVersion === 1 && Number.isFinite(accounting.materializedTokensAfter)) {
		return accounting.materializedTokensAfter!;
	}
	if (!Array.isArray(latestCompaction.retainedTail)) return null;
	return Math.ceil(latestCompaction.summary.length / COMPACTION_CHARS_PER_TOKEN) + estimateMessagesTokens(latestCompaction.retainedTail);
}

export interface CompactionAwareEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
	source: "provider" | "materialized";
	epochVerified: boolean;
	materializedBaselineTokens: number | null;
	paidBoundaryPending: boolean;
}

export function isPostCompactionMessage(entries: SessionEntry[] | ContextUsageCursor, checkpointIndex: number, message: AgentMessage): boolean {
	if (!Array.isArray(entries)) return entries.contains(message);
	for (let index = entries.length - 1; index > checkpointIndex; index--) {
		const entry = entries[index];
		if (entry.type === "message" && entry.message === message) return true;
	}
	return false;
}

export function estimateCompactionAwareContextTokens(
	entries: SessionEntry[] | ContextUsageCursor, messages: AgentMessage[], model: Model<any> | undefined, policyThreshold?: number,
): CompactionAwareEstimate {
	let paidBoundaryPending: boolean;
	let checkpoint: CompactionEntry | undefined;
	let latestCompactionIndex = -1;
	if (Array.isArray(entries)) {
		paidBoundaryPending = hasPendingPaidCompactionBoundary(entries, model);
		for (let index = entries.length - 1; index >= 0; index--) {
			if (entries[index].type === "compaction") {
				latestCompactionIndex = index;
				break;
			}
		}
		checkpoint = latestCompactionIndex >= 0 ? entries[latestCompactionIndex] as CompactionEntry : undefined;
	} else {
		paidBoundaryPending = entries.hasPendingBoundary(model);
		checkpoint = entries.checkpoint;
	}
	if (!checkpoint) {
		return {
			...estimateContextTokens(messages), source: "provider", epochVerified: true,
			materializedBaselineTokens: null, paidBoundaryPending,
		};
	}
	let trailingTokens = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant" && model && message.api === model.api &&
			message.provider === model.provider && message.model === model.id &&
			message.stopReason !== "error" && message.stopReason !== "aborted" && message.usage) {
			const usageTokens = calculateContextTokens(message.usage, message.api);
			if (Number.isFinite(usageTokens) && usageTokens > 0) {
				// Retained tails carry usage from the old epoch. Trust only a response
				// actually present in this context and committed after the checkpoint.
				if (isPostCompactionMessage(entries, latestCompactionIndex, message)) return {
					tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: index,
					source: "provider", epochVerified: true, materializedBaselineTokens: null, paidBoundaryPending,
				};
			}
		}
		trailingTokens += estimateTokens(message);
	}
	return {
		tokens: trailingTokens, usageTokens: 0, trailingTokens, lastUsageIndex: null,
		source: "materialized", epochVerified: false,
		materializedBaselineTokens: policyThreshold === undefined ? null :
			getPersistedMaterializedBaseline(checkpoint, model, policyThreshold),
		paidBoundaryPending,
	};
}
