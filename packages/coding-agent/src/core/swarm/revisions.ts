import type { SessionManager } from "../session-manager.ts";
import { BOARD_RECORDS, PAGE_BYTES, POST_BYTES } from "./protocol.ts";
import { excerpt } from "./reports.ts";
import type { VerificationRequest } from "./verification.ts";

type Kind = "instruction" | "amend" | "withdraw" | "clarify" | "conflict";
interface Source {
	id: number;
	revision: number;
	kind: Kind;
	target?: number;
	entryId?: string;
	preview: string;
	replacedBy?: number;
}

// Only whole, unambiguous user messages can retire an earlier requirement.
// Plain prose remains available to the coordinator. Never infer permission from it.
const progress = /^(?:进度|进展|进度如何|现在进度如何|进度怎么样了?|目前进度|怎么样了|status|progress|any updates?)[?？!！。.]?$/i;
const continuation = /^(?:继续|继续执行|continue)[?？!！。.]?$/i;
const amendment = /^(修订要求|修改要求|澄清要求|revise requirement|clarify requirement)\s*#([1-9]\d*)[\s:：]+(\S[\s\S]*)$/i;
const clarification = /^(?:澄清|clarify)/i;
const withdrawal = /^(?:撤回要求|withdraw requirement)\s*#([1-9]\d*)[。.]?$/i;
const unresolved = /^(?:撤回要求|修订要求|修改要求|澄清要求|(?:revise|withdraw|clarify) requirement)\s*#/i;

export function inputKind(value: string): "revision" | "progress" | "continue" {
	return !value || progress.test(value) ? "progress" : continuation.test(value) ? "continue" : "revision";
}

/** Source numbers never repeat in a team. Keep only a bounded index into existing session messages. */
export class TaskRevisions {
	readonly #sources = new Map<number, Source>();
	#lastId = 0;
	#root?: Source;
	#revision = 0;
	#changed = 0;
	#conflicts = 0;
	#required = 0;
	#incomplete = false;
	#session?: Pick<SessionManager, "getEntry">;
	get revision(): number { return this.#revision; }
	get sequence(): number { return this.#lastId; }
	/** Only changed source previews cross an ordinary handoff. A checkpoint restores the active window. */
	context(after: number) {
		if (after >= this.#revision) return;
		const root = this.#root, latest = this.#sources.get(this.#lastId);
		let middle, omitted = 0, remaining = POST_BYTES;
		const start = this.#lastId - Math.min(this.#sources.size, this.#revision - after) + 1;
		for (let id = start; id < this.#lastId; id++) {
			const row = this.#sources.get(id)!;
			if (row === root || row.replacedBy || row.kind === "withdraw" && !after) continue;
			if (row.kind === "clarify" && row.target && !this.requiredSource(row.target)) continue;
			remaining -= Buffer.byteLength(row.preview) + 64;
			if (remaining < 0) { omitted++; continue; }
			(middle ??= []).push({ sourceId: id, kind: row.kind, target: row.target, excerpt: row.preview });
		}
		return { goalExcerpt: root && root.revision > after ? root.preview : undefined,
			otherSources: middle, latestExcerpt: latest !== root ? latest?.preview : undefined,
			omittedSources: omitted || undefined,
			sourceGuidance: omitted ? "Read earlier instructions with read(sourceId), following previousSourceId before drawing conclusions." : undefined };
	}
	get rootId(): number | undefined { return this.#root?.id; }
	// A rolling window cannot evict the active task's original constraints.
	#find(id: number): Source | undefined {
		return this.#root?.id === id ? this.#root : this.#sources.get(id);
	}
	get lastChange(): number { return this.#changed; }
	get latest(): number | undefined { return this.#revision ? this.#lastId : undefined; }
	get incomplete(): boolean { return this.#incomplete; }
	get conflicts(): number { return this.#conflicts; }
	get required(): number { return this.#required; }
	requiredSource(id: number): boolean {
		const source = this.#find(id);
		return !!source && !source.replacedBy && (source.kind === "instruction" || source.kind === "amend");
	}

	reset(task: string): void {
		this.#sources.clear();
		this.#revision = this.#changed = this.#conflicts = this.#required = 0;
		this.#incomplete = false;
		this.#session = undefined;
		this.#root = undefined;
		if (task) this.#append(task, "instruction");
	}

	#append(text: string, kind: Kind, entryId?: string, target?: number): void {
		if (this.#sources.size === BOARD_RECORDS) {
			const oldest = this.#sources.values().next().value!;
			if (oldest.kind === "conflict" && !oldest.replacedBy) this.#conflicts--;
			this.#sources.delete(oldest.id);
			this.#incomplete = true;
		}
		const id = ++this.#lastId;
		const row = { id, revision: ++this.#revision, kind, target, entryId, preview: excerpt(text, this.#revision === 1 ? 384 : 256) };
		this.#sources.set(id, row);
		if (kind === "instruction") this.#required++;
		if (row.revision === 1 || target === this.#root?.id && target !== undefined) {
			if (kind === "withdraw") this.#root = undefined;
			else if (kind === "instruction" || kind === "amend") this.#root = row;
		}
	}

	/** Bind the accepted /swarm task to its persisted message without counting it twice. */
	attachTask(entryId: string, session: Pick<SessionManager, "getEntry">): void {
		const initial = this.#sources.get(this.#lastId);
		if (initial?.revision === 1 && !initial.entryId) {
			initial.entryId = entryId;
			this.#session = session;
		}
	}

	user(text: string, entryId?: string, session?: Pick<SessionManager, "getEntry">): boolean {
		const value = text.trim();
		if (inputKind(value) !== "revision") return false;
		if (session) this.#session = session;
		const remove = withdrawal.exec(value);
		const edit = remove ? null : amendment.exec(value);
		const target = remove ? Number(remove[1]) : edit ? Number(edit[2]) : undefined;
		const prior = target && this.#find(target);
		if (!prior || prior.replacedBy || prior.kind === "withdraw" || prior.kind === "clarify") {
			if (unresolved.test(value)) {
				this.#append(text, "conflict", entryId, Number.isSafeInteger(target) ? target : undefined);
				this.#conflicts++;
			} else this.#append(text, "instruction", entryId);
		} else if (edit && clarification.test(edit[1])) {
			this.#append(text, "clarify", entryId, target);
		} else {
			this.#append(text, remove ? "withdraw" : "amend", entryId, target);
			if (prior.kind !== "conflict") this.#required--;
			if (!remove) this.#required++;
			prior.replacedBy = this.#lastId;
			this.#changed = this.#revision;
			// In a full window #append may already have retired this exact conflict.
			if (prior.kind === "conflict" && this.#sources.has(prior.id)) this.#conflicts--;
		}
		return true;
	}

	/** A declared link can narrow relevance, never the authority of user restrictions. */
	issue(request: Pick<VerificationRequest, "sourceId" | "taskRevision">): "source_changed" | "source_unavailable" | undefined {
		if (request.sourceId === undefined)
			return request.taskRevision < this.#changed ? "source_changed" : undefined;
		const item = this.#find(request.sourceId);
		if (!item || item.revision > request.taskRevision || item.kind !== "instruction" && item.kind !== "amend")
			return "source_unavailable";
		return item.replacedBy ? "source_changed" : undefined;
	}

	read(id: number, offset = 0): string {
		const row = this.#find(id);
		if (!row) throw Error("Unknown or expired user source. Check status and the original user instructions.");
		const entry = row.entryId && this.#session?.getEntry(row.entryId);
		const content = entry && entry.type === "message" && entry.message.role === "user" ? entry.message.content : undefined;
		const first = typeof content === "string" ? content : content?.[0];
		const original = typeof first === "string" ? first : first?.type === "text" ? first.text : undefined;
		const text = original ?? row.preview;
		if (offset && (offset >= text.length || ((text.charCodeAt(offset - 1) & 0xfc00) === 0xd800 &&
			(text.charCodeAt(offset) & 0xfc00) === 0xdc00))) throw Error("Use the returned source offset");
		// Like reportPage, leave room for the envelope and the worst JSON escape expansion.
		let end = Math.min(text.length, offset + Math.floor(PAGE_BYTES / 8));
		if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(end) & 0xfc00) === 0xdc00) end--;
		return JSON.stringify({ sourceId: id, revision: row.revision, kind: row.kind, target: row.target,
			replacedBy: row.replacedBy, entryId: row.entryId, previousSourceId: this.#find(id - 1)?.id,
			incomplete: this.#incomplete || original === undefined, text: text.slice(offset, end), offset,
			nextOffset: end < text.length ? end : undefined });
	}
}
