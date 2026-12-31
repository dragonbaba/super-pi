import { createHash } from "node:crypto";
import { MAX_STRUCTURED_MUTATION_RECEIPTS, validMutationOutcome } from "../files/change-receipts.ts";
import { delegatedCallPrefix, delegatedPrefixEnd, FILE_RESULT_ENTRY, type FileResultEnvelope, parseFileResultEnvelope,
	parseFileResultPayload, sameResultBinding } from "../files/file-result-protocol.ts";
import type { SessionEntry, SessionManager, SessionMessageEntry } from "../session-manager.ts";
import type { SwarmCriteria } from "./criteria.ts";
import type { SwarmTeam } from "./team.ts";

// Presentation only. No source excerpts, commands, model output or replay authority.
export interface SwarmCheckpoint {
	v: 1;
	scope: string;
	taskId: string;
	previous?: string;
	revision: number;
	criteria: number;
	epoch: number;
	phase: "pending" | "revised" | "interrupted" | "reply";
	facts?: { covered: number; total: number; unmapped: number; reviews: number; complete: boolean };
}

function scope(session: SessionManager): string {
	return createHash("sha256").update(session.getSessionId()).update("\0").update(session.getCwd()).digest("hex");
}

function hasReply(entry: SessionMessageEntry): boolean {
	const message = entry.message;
	if (message.role !== "assistant" || message.stopReason !== "stop" || !Array.isArray(message.content)) return false;
	let text = false;
	for (const part of message.content) {
		if (part?.type === "toolCall") return false;
		if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) text = true;
	}
	return text;
}

/** Lives only from the first accepted condition to task replacement or team drain. */
export class SwarmDeliveryHistory {
	readonly #team: SwarmTeam;
	readonly #criteria: SwarmCriteria;
	#last?: SwarmCheckpoint;
	#previous?: string;
	#started = -1;
	#progress = false;

	constructor(team: SwarmTeam, criteria: SwarmCriteria) {
		this.#team = team;
		this.#criteria = criteria;
	}

	beginReply(): void { this.#started = this.#team.revision; }

	/** Called on the existing append, never on a delta or a render. Only terminal replies scan conditions. */
	prepare(entry: SessionMessageEntry, session: SessionManager): SwarmCheckpoint | undefined {
		const { message } = entry;
		const team = this.#team, last = this.#last, criteria = this.#criteria.revision;
		let revision = team.coordination.revisions.revision;
		const changed = last?.criteria !== criteria || last.epoch !== team.epoch || last.revision !== revision;
		let phase: SwarmCheckpoint["phase"];
		if (message.role === "user") {
			if (team.coordination.pendingInput(message) !== "revision") return;
			// accepted() applies this input only after the same append succeeds.
			revision++;
			phase = "revised";
		} else if (message.role === "toolResult") {
			if (!changed) return;
			phase = "pending";
		} else if (message.role === "assistant" && entry.swarmThinking && message.stopReason !== "toolUse") {
			if (this.#progress && !changed) return;
			phase = this.#started === team.revision && hasReply(entry) ? "reply" : "interrupted";
		} else return;

		const mark: SwarmCheckpoint = { v: 1, scope: last?.scope ?? scope(session), taskId: team.taskId,
			previous: this.#previous, revision, criteria, epoch: team.epoch, phase };
		if (phase === "reply" || phase === "interrupted") {
			const result = team.completion();
			mark.facts = { covered: result.covered, total: result.total, unmapped: result.unmappedSources,
				reviews: result.missingReviews ?? 0, complete: result.acceptance === "declared_facts_only" };
		}
		return mark;
	}

	saved(entry: SessionMessageEntry): void {
		if (entry.swarmCheckpoint) {
			this.#last = entry.swarmCheckpoint;
			this.#previous = entry.id;
			this.#progress = false;
		} else if (entry.message.role === "user") {
			this.#progress = this.#team.coordination.pendingInput(entry.message) !== "continue";
		}
		if (entry.message.role === "assistant") {
			this.#started = -1;
			if (entry.message.stopReason === "stop") this.#progress = false;
		}
	}
}

function count(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }

const identity = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const VERIFICATION_START = "swarm-verification-start-v1";

export function startedVerification(data: unknown, assistantId?: string): string | undefined {
	const start = data as { assistantId: string; verificationId: string; taskId: string; revision: number; epoch: number };
	if (assistantId && start?.assistantId === assistantId && typeof start.verificationId === "string" &&
		identity.test(start.verificationId) && typeof start.taskId === "string" && identity.test(start.taskId) &&
		count(start.revision) && count(start.epoch)) return start.verificationId;
}

/** The first receipt for a call ID is the earliest point its journal can belong to this branch. */
export function recordDispatch(spawn: string | Map<string, number> | undefined, previous: number, id: string, index: number) {
	if (!spawn) return id;
	if (typeof spawn === "string") {
		const first = delegatedCallPrefix(spawn);
		spawn = new Map<string, number>();
		spawn.set(first, previous);
	}
	const prefix = delegatedCallPrefix(id);
	if (!spawn.has(prefix)) spawn.set(prefix, index);
	return spawn;
}

/** A progress reply may precede a delegated write. Only its own result can settle an intent. */
export function swarmFileNotice(entries: SessionEntry[], spawn: string | ReadonlyMap<string, number>,
	start: number, end: number, answered: number): string {
	const owners = typeof spawn === "string" ? delegatedCallPrefix(spawn) : spawn;
	let lastId: string | undefined, acceptedAt: number | undefined;
	const uncertain = "团队文件操作未确认，副作用待查。请勿直接重试。";
	let changed = false;
	// Only unresolved intents in this replay. Never retain decoded payloads or index completed calls.
	let open: Map<string, { id: string; index: number; previous: FileResultEnvelope; changed?: boolean }> | undefined;
	for (let i = start; i <= end; i++) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== FILE_RESULT_ENTRY) continue;
		const id = (entry.data as FileResultEnvelope | undefined)?.toolCallId;
		if (typeof id !== "string") continue;
		if (id !== lastId) {
			lastId = id;
			const length = delegatedPrefixEnd(id);
			if (!length) acceptedAt = undefined;
			else if (typeof owners === "string")
				acceptedAt = length === owners.length && id.startsWith(owners) ? start - 1 : undefined;
			else acceptedAt = owners.get(id.slice(0, length));
		}
		if (acceptedAt === undefined || acceptedAt >= i) continue;
		try {
			const data = parseFileResultEnvelope(entry.data);
			const item = parseFileResultPayload(data);
			if (item.phase === "intent") {
				open ??= new Map();
				if (item.index === undefined || open.size >= MAX_STRUCTURED_MUTATION_RECEIPTS || open.has(entry.id)) return uncertain;
				open.set(entry.id, { id: entry.id, index: item.index, previous: data });
			} else if (item.phase === "commit" || item.phase === "result") {
				if (!open || typeof item.intentId !== "string") return uncertain;
				const intent = open.get(item.intentId);
				if (!intent || item.index !== intent.index || !sameResultBinding(intent.previous, data) ||
					data.previousId !== intent.id || data.previousHash !== intent.previous.hash ||
					data.sequence !== intent.previous.sequence + 1 || !validMutationOutcome(item.status, item.stateChanged, item) ||
					item.requiresVerification || item.status === "partial" || item.status === "state_unknown" ||
					item.status === "not_started") return uncertain;
				if (item.phase === "commit") {
					if (intent.id !== item.intentId) return uncertain;
					intent.id = entry.id;
					intent.previous = data;
					intent.changed = item.stateChanged === true;
				} else {
					if (intent.changed !== undefined && intent.changed !== item.stateChanged) return uncertain;
					open.delete(item.intentId);
					if (i > answered && item.stateChanged === true) changed = true;
				}
			}
		} catch { return uncertain; }
	}
	if (open?.size) return uncertain;
	return changed ? "团队派工已有文件变更记录。" : "";
}

export function swarmRecoveryNotice(entry: SessionMessageEntry, session: SessionManager, linked: boolean): string {
	const mark = entry.swarmCheckpoint;
	const uncertain = "上次团队验证记录不完整或会话、工作区已变化。验收与交付待核对。";
	if (!linked || !mark || mark.v !== 1 || mark.scope !== scope(session) || typeof mark.taskId !== "string" ||
		!identity.test(mark.taskId) || !count(mark.revision) || !mark.revision || !count(mark.criteria) || !mark.criteria ||
		!count(mark.epoch)) return uncertain;
	const { phase, facts } = mark;
	const prefix = "上次登记验证的团队任务第 " + mark.revision + " 版。";
	if (phase === "revised" && entry.message.role === "user" && !facts)
		return prefix + "要求已更新，验收需重新核对。本分支未记录对应答复。";
	if (phase === "pending" && entry.message.role === "toolResult" && !facts)
		return prefix + "验收待核对。本分支未记录对应答复。";
	if ((phase !== "reply" && phase !== "interrupted") || entry.swarmThinking !== true || entry.message.role !== "assistant" ||
		phase === "reply" && !hasReply(entry) || !facts || !count(facts.covered) || !count(facts.total) ||
		facts.covered > facts.total || facts.total > mark.criteria || !count(facts.unmapped) || !count(facts.reviews) || typeof facts.complete !== "boolean" ||
		facts.complete && (!facts.total || facts.covered !== facts.total || facts.unmapped || facts.reviews)) return uncertain;
	return prefix + "当时已覆盖 " + facts.covered + "/" + facts.total + " 项。" +
		(facts.unmapped ? "未关联要求 " + facts.unmapped + " 条。" : "") +
		(facts.reviews ? "待补审 " + facts.reviews + " 项。" : "") +
		(facts.complete ? "仅确认已登记事实，验收待核对。" : "验收尚未确认。") +
		(phase === "reply" ? "本分支已保存答复，最终交付待核对。" : "答复中断或状态变化，交付待核对。");
}
