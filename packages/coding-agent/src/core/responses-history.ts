import type { AgentMessage } from "@super-pi/agent-core";
import type { ResponsesHistory } from "@super-pi/ai";
import { legacyRetainedEntry, sessionEntryToContextMessages, type SessionEntry, type SessionManager } from "./session-manager.ts";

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

// An ID lookup alone would accept an older checkpoint or one from another branch.
function activeCheckpoint(manager: SessionManager, history: ResponsesHistory) {
	let entry = manager.getLeafEntry();
	while (entry && entry.type !== "compaction") entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
	if (!entry || entry.id !== history.checkpointId) throw new Error("Stale Responses compaction checkpoint");
	return entry;
}

/** Only the current committed checkpoint may replace its own materialized prefix. */
export function selectResponsesSuffix(manager: SessionManager, messages: AgentMessage[], history: ResponsesHistory,
	projection?: { source: AgentMessage[]; projected: AgentMessage[] }): AgentMessage[] {
	const checkpoint = activeCheckpoint(manager, history);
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
		// Legacy journals replay only the range preceding this checkpoint, in
		// forward order. A missing cut contributes no entries, as in buildContextEntries.
		const kept: SessionEntry[] = [];
		let id = checkpoint.parentId;
		while (id) {
			const entry = manager.getEntry(id);
			if (!entry) break;
			kept.push(entry);
			if (entry.id === checkpoint.firstKeptEntryId) {
				for (let i = kept.length - 1; i >= 0; i--) {
					for (const message of sessionEntryToContextMessages(legacyRetainedEntry(kept[i]))) verify(message);
				}
				break;
			}
			id = entry.parentId;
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
	if (manager.getLeafId() !== leafId) activeCheckpoint(manager, history);
	assertNoCompactionSummary(messages, 0);
}
