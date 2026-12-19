import type { AgentMessage } from "@super-pi/agent-core";
import type { ResponsesHistory } from "@super-pi/ai";
import { getLatestCompactionEntry, legacyRetainedEntry, sessionEntryToContextMessages, type SessionManager } from "./session-manager.ts";

// Context hooks can round-trip the journal through JSON. Ignore only metadata
// JSON would omit. In particular, never use text matching to locate a cut.
function sameJournalValue(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
	if (Array.isArray(left)) {
		if (!Array.isArray(right) || left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) if (!sameJournalValue(left[i], right[i])) return false;
		return true;
	}
	if (Array.isArray(right)) return false;
	const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
	for (const key of Object.keys(a)) if (!sameJournalValue(a[key], b[key])) return false;
	for (const key of Object.keys(b)) if (!Object.hasOwn(a, key) && b[key] !== undefined) return false;
	return true;
}

/** Only the current committed checkpoint may replace its own materialized prefix. */
export function selectResponsesSuffix(manager: SessionManager, messages: AgentMessage[], history: ResponsesHistory,
	projection?: { source: AgentMessage[]; projected: AgentMessage[] }): AgentMessage[] {
	const branch = manager.getBranch();
	const checkpoint = getLatestCompactionEntry(branch);
	if (!checkpoint || checkpoint.id !== history.checkpointId) throw new Error("Stale Responses compaction checkpoint");
	let end = 0;
	function verify(message: AgentMessage): void {
		// Submitted images may have been replaced by a committed input projection
		// or auxiliary vision. Prove both the source and the view handed to hooks.
		const changed = projection && projection.projected !== projection.source;
		if ((changed && !sameJournalValue(message, projection.source[end])) ||
			!sameJournalValue(changed ? projection.projected[end] : message, messages[end]))
			throw new Error("Responses compaction context prefix was changed by a hook");
		end++;
	}
	for (const message of sessionEntryToContextMessages(checkpoint)) verify(message);
	if (!checkpoint.retainedTail) {
		let kept = false;
		for (const entry of branch) {
			if (entry === checkpoint) break;
			if (entry.id === checkpoint.firstKeptEntryId) kept = true;
			if (kept) for (const message of sessionEntryToContextMessages(legacyRetainedEntry(entry))) verify(message);
		}
	}
	assertNoCompactionSummary(messages, end);
	return messages.slice(end);
}

function assertNoCompactionSummary(messages: AgentMessage[], start: number): void {
	for (let i = start; i < messages.length; i++) {
		if (messages[i].role === "compactionSummary") throw new Error("Responses compaction context boundary was duplicated");
	}
}

/** Hooks only receive the suffix. Reject a second boundary or a checkpoint change while they ran. */
export function assertResponsesSuffix(manager: SessionManager, messages: AgentMessage[], history: ResponsesHistory, leafId: string | null): void {
	if (manager.getLeafId() !== leafId && getLatestCompactionEntry(manager.getBranch())?.id !== history.checkpointId)
		throw new Error("Stale Responses compaction checkpoint");
	assertNoCompactionSummary(messages, 0);
}
