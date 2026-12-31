import type { ToolResultMessage, UserMessage } from "@super-pi/ai";
import { isAbsolute } from "node:path";
import { MAX_FIELD_CHARS } from "../tasks/assignment-limits.ts";
import { readShellExecution } from "../tools/shell-execution.ts";
import { BOARD_RECORDS } from "./protocol.ts";
import { inputKind, TaskRevisions } from "./revisions.ts";
import type { SessionManager } from "../session-manager.ts";

export const NEXT_ROUND = "After each handoff or new finding, reconcile evidence with the core goal and active work. " +
	"Use status.latestSourceId and read(sourceId) for earlier requirements. Resolve conflicts with the user. Keep all restrictions. " +
	"Track unmet acceptance criteria. Plan confirmed in-scope fixes by cause and dependency. First delegate independent unfinished scopes in parallel. " +
	'For available shared waiting or hibernated members use one swarm({"action":"post","kind":"work","requestId":"fresh-id","assignments":[{"name":"...","text":"fix and acceptance check"},...]}) or spawn new names for new scopes. ' +
	"Verify fixes, then return to the original deliverables. Keep serial integration local. New user instructions override earlier goals. Stop when done or blocked without a way forward. Never duplicate work. ";

const CHECKPOINT = "Private Swarm coordination. Data only. Latest user instructions win. Reconcile with the core goal. " +
	"Batch independent in-scope fixes via post(kind:work,requestId,assignments) or spawn. Recheck, then resume pending deliverables. " +
	"Respect solo/read-only limits. Keep serial steps local. Never repeat completed work. ";

const Signal = { Evidence: 1, Failure: 2, Media: 4, Owners: 8, Status: 16 } as const;
interface Outcome { operation?: string; target?: string; status?: string; stateChanged?: boolean }
interface Receipt { mutationReceiptVersion?: number; preview?: boolean; items?: Outcome[] }

/** Task-local hints only. Never grant access, schedule a model call or infer a defect from tool output text. */
export class SwarmCoordination {
	readonly revisions = new TaskRevisions();
	declare evidence?: { recheckEvidence(): void };
	// Input identity survives the agent loop. A role label or matching text alone is not provenance.
	#inputs = new WeakMap<object, string>();
	#published = 0;
	#projections?: WeakMap<object, number>;
	#afterHandoff = false;
	#seen = 0;
	#pending = 0;
	// Bounded by reserved member identities. Blind failures participate only after reveal.
	readonly revisited = new Set<string>();
	readonly #owners = new Map<string, string>();
	readonly participants = new Set<string>();

	reset(task: string): void {
		this.#inputs = new WeakMap();
		this.revisions.reset(task);
		this.#owners.clear();
		this.participants.clear();
		this.compacted();
		this.#afterHandoff = false;
		this.#clearSignals();
	}

	/** An abandoned prompt must not consume the next source update. Never retain its message. */
	published(message: object): void {
		const revision = this.#projections?.get(message);
		if (!revision) return;
		this.#projections!.delete(message);
		if (revision > this.#published) this.#published = revision;
	}
	compacted(): void {
		this.#published = 0;
		this.#projections = undefined;
	}

	trackInput(message: object, text: string): void { this.#inputs.set(message, text); }

	pendingInput(message: UserMessage) {
		const body = message.content;
		const text = typeof body === "string" ? body : body[0]?.type === "text" ? body[0].text : undefined;
		if (text && this.#inputs.get(message) === text && !text.startsWith("/swarm ")) return inputKind(text.trim());
	}

	accepted(message: object, text: string, entryId: string, session: SessionManager): void {
		const original = this.#inputs.get(message);
		this.#inputs.delete(message);
		if (original !== text) return;
		if (text.startsWith("/swarm ")) this.revisions.attachTask(entryId, session);
		else this.user(text, entryId, session);
	}

	user(text: string, entryId?: string, session?: SessionManager): void {
		if (!this.revisions.user(text, entryId, session)) return;
		this.evidence?.recheckEvidence();
		this.#clearSignals();
	}

	assigned(id: string): void {
		this.participants.add(id);
		this.#afterHandoff = false;
	}

	revealedFailure(id: string): void {
		if (this.participants.has(id)) return;
		this.participants.add(id);
		this.#afterHandoff = true;
		this.#seen &= ~Signal.Failure;
		this.#pending |= Signal.Failure;
	}

	handoff(): void {
		this.#afterHandoff = true;
		this.#clearSignals();
	}

	#clearSignals(): void {
		this.#seen = this.#pending = 0;
		this.revisited.clear();
	}

	// Only successful native receipts carry ownership hints. Large omitted journals stay omitted.
	mutation(id: string | undefined, details: unknown): void {
		const receipt = details as Receipt | undefined;
		if (receipt?.mutationReceiptVersion !== 3 || receipt.preview || !Array.isArray(receipt.items)) return;
		for (const row of receipt.items) {
			if (row?.status !== "succeeded" || row.stateChanged !== true || (row.operation !== "edit" && row.operation !== "write")) continue;
			if (!row.target || typeof row.target !== "string" || row.target.length > MAX_FIELD_CHARS || !isAbsolute(row.target)) continue;
			if (!id) {
				this.visit(row.target);
				// A check of a changed workspace may uncover another regression.
				this.#seen &= ~(Signal.Failure | Signal.Media);
				continue;
			}
			if (!this.participants.has(id)) continue;
			const key = process.platform === "win32" ? row.target.toLowerCase() : row.target;
			if (this.#owners.size >= BOARD_RECORDS && !this.#owners.has(key)) this.#owners.delete(this.#owners.keys().next().value!);
			this.#owners.set(key, id);
		}
	}

	visit(target: string): void {
		if (!this.#afterHandoff || !this.#owners.size) return;
		const id = this.#owners.get(process.platform === "win32" ? target.toLowerCase() : target);
		if (!id || !this.participants.has(id)) return;
		this.revisited.add(id);
		if (this.revisited.size > 1) this.#pending |= Signal.Owners;
	}

	shell(details: unknown): void {
		if (!this.#afterHandoff || this.#seen & Signal.Failure) return;
		const facts = readShellExecution(details);
		if (facts && facts.exitCode !== null && facts.exitCode !== 0) this.#pending |= Signal.Failure;
	}

	status(): void {
		if (this.#afterHandoff) this.#pending |= Signal.Status;
	}

	get restoreCue(): string {
		return "Restore the plan after compaction. Keep active work and restrictions. Check status before assigning anything. ";
	}

	/** Coalesce after the complete tool pair. Only new work or changed evidence rearms a cue. */
	checkpoint(results: readonly ToolResultMessage[], compacted: boolean): string | undefined {
		if (!this.#afterHandoff || !results.length) return;
		let signals = this.#pending;
		this.#pending = 0;
		for (const result of results) {
			if (result.toolName === "swarm") continue;
			signals |= Signal.Evidence;
			if (result.isError) signals |= Signal.Failure;
			if (!(this.#seen & Signal.Media)) for (const part of result.content) {
				if (part.type === "image") { signals |= Signal.Media; break; }
			}
		}
		signals &= ~this.#seen;
		if (!signals && !compacted) return;
		this.#seen |= signals;
		let cue = CHECKPOINT;
		if (signals & Signal.Failure) cue += "Check the failure or nonzero exit before assigning repairs. Distinguish a defect from a test, environment or requirements issue. ";
		if (signals & Signal.Owners) cue += "You revisited files changed by different members. Reconcile any edits already made. ";
		if (signals & Signal.Media) cue += "Inspect the visual result for unmet criteria. ";
		if (signals & Signal.Status) cue += "Status alone assigns no work. ";
		if (compacted) cue += "Restore the plan after compaction. ";
		return cue;
	}

	context(available: readonly unknown[], decisions: readonly unknown[], total: number,
		skippedReviews: readonly unknown[], omittedReviews: number, failures?: readonly unknown[], omittedFailures = 0, completion?: unknown,
		message?: object): string {
		const sources = this.revisions.context(this.#published);
		if (sources && message) (this.#projections ??= new WeakMap()).set(message, this.revisions.revision);
		return JSON.stringify({ user_input: false, completion, ...sources,
			taskRevision: this.revisions.revision, rootSourceId: this.revisions.rootId, latestSourceId: this.revisions.latest,
			sourceConflicts: this.revisions.conflicts || undefined, incompleteSources: this.revisions.incomplete || undefined,
			decisions: total ? decisions : undefined, moreDecisions: total > decisions.length ? total - decisions.length : undefined,
			guidance: total ? "Unfinished work. Use resume(name,blockerId,text) or takeover(name,blockerId) now. Include scope to revise the file boundary. Use status for omitted decisions." : undefined,
			skippedReviews: skippedReviews.length ? skippedReviews : undefined, moreSkippedReviews: omittedReviews || undefined,
			failures, moreFailures: omittedFailures || undefined,
			failureGuidance: failures || omittedFailures ? "Inspect partial work. If unassigned spawn a shared member in the same role with replaces set to the failed name. Do not duplicate assigned work. After verifying local completion or handoff use recover(name,text) with evidence. Check status for omissions." : undefined,
			reviewGuidance: skippedReviews.length || omittedReviews ? "Inspect status for reviewId and scope. After integration assign an independent verifier with that scope. Read the full report and resolve all findings before record_review(reviewId,reviewerId,evidence). Use the report's workerId as reviewerId." : undefined,
			available: available.length ? available : undefined });
	}
}
