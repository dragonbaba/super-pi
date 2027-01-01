import { createHash, randomUUID } from "node:crypto";
import type { ProviderFailure } from "@super-pi/ai";
import { MAX_ADDRESS_CHARS } from "../tasks/assignment-limits.ts";
import { addressKey } from "./members.ts";
import { BOARD_BYTES, BOARD_RECORDS, BoardRejection, PAGE_BYTES, POST_BYTES, REPORT_BYTES, VERIFICATION_RECEIPTS, type Post, type WorkerDiagnostic } from "./protocol.ts";
import { excerpt } from "./reports.ts";
import { RepairHistory, repairKey, type RepairDecision } from "./repair-history.ts";
import type { Member } from "./backend.ts";
import { comparisonKey, VerificationHistory, type Attribution } from "./verification-history.ts";
import type { VerificationRequest, VerificationResult } from "./verification.ts";

export type Exit = "completed" | "failed" | "killed";
export interface Submission {
	readonly workerId: string;
	readonly name: string;
	readonly epoch: number;
	readonly route: string;
	readonly exit: Exit;
	readonly failure?: ProviderFailure;
	readonly diagnostic?: WorkerDiagnostic;
	readonly text: string;
	readonly originalBytes?: number;
	readonly expired?: true;
	readonly seq: number;
	readonly at: number;
}
interface Letter {
	id: string;
	source: "worker" | "coordinator";
	user_input: false;
	from: string;
	kind: Post["kind"] | "verification_result" | "recheck";
	scope?: string;
	text: string;
	evidence?: string;
	counterexample?: Post["counterexample"];
	checkId?: string;
	epoch?: number;
	replyTo?: string;
	verification?: VerificationRequest | VerificationResult;
}
/** A UI projection. Never expose cursors, command bodies or verification output here. */
export interface BoardView {
	expired?(item: Submission): void;
	notice(at: number, from: string, to: string, kind: string, text: string): void;
}
export interface WorkAssignment { name: string; text: string }
export type MemberIdentity = Pick<Member, "workerId" | "name" | "route" | "capability" | "visibility" |
	"charter" | "thinkingLevel" | "blindGroup" | "after">;
export interface Check {
	readonly request: VerificationRequest;
	// Omitted source on a retry must resolve exactly as on the original submission.
	readonly defaultSourceId?: number;
	identity?: { criterionId: string; criterionVersion: string };
	id: string;
	// One reference for the coordinator's request and one for the reserved or delivered reply.
	unread: number;
	gapReported?: boolean;
	assignmentChanged?: boolean;
	comparisonKey?: string;
	attribution?: Attribution;
	// Transitive closure of earlier receipt IDs only. No results or backlinks survive eviction.
	upstream?: ReadonlySet<string>;
	state: "pending" | "running" | "completed" | "cancelled";
	result?: VerificationResult;
	controller?: AbortController;
}
// Keep the measured wire representation until acknowledgement. The view and release path
// need only routing metadata and a summary, never the original request or command output.
interface Delivery {
	json: string;
	bytes: number;
	id: string;
	from: string;
	kind: Letter["kind"];
	summary: string;
	requestId?: string;
	at: number;
	sender?: Inbox;
}
interface Inbox {
	member?: MemberIdentity;
	letters: Delivery[];
	holds: number;
	alias?: string;
	nextSuffix?: number;
	workIssued: number;
	workAcknowledged: number;
	lastCoordinatorWork: number;
	page?: { cursor: string; count: number };
	ack?: string;
	final?: Submission;
	reportBytes?: number;
	nextOffset?: number;
	reserved?: Check;
	nextVerificationId?: string;
}
interface Group {
	ids: string[];
	remaining: number;
	// Undefined until the first reveal. A cached page source may expire independently.
	nextOffset?: number;
	revealed?: readonly Submission[];
}

function measure(text: string, limit = POST_BYTES, literal = false): number {
	if (typeof text !== "string" || text.length > limit || (!literal && !text.trim()) || text.includes("\0"))
		throw Error("Invalid Swarm board text");
	const bytes = Buffer.byteLength(text);
	if (bytes > limit) throw Error("Swarm board post exceeds byte budget");
	return bytes;
}

function createInbox(member?: MemberIdentity): Inbox {
	return { member, letters: [], holds: 0, workIssued: 0, workAcknowledged: 0, lastCoordinatorWork: 0 };
}

export const coordinator = "coordinator";
export class PeerWorkStalled extends Error {}
export const EMPTY_INBOX = '{"messages":[],"remaining":0}';
// The envelope includes a UUID, the largest possible remaining count and the acknowledgement hint.
export const PAGE_CONTENT_BYTES = PAGE_BYTES - 128;

/** One team. Global sequence and blind slots never appear in an unrevealed inbox. */
export class Board {
	readonly #inboxes = new Map<string, Inbox>([[coordinator, createInbox()]]);
	readonly #addresses = new Map<string, string>([[coordinator, coordinator]]);
	readonly #aliases = new Set<string>();
	readonly #removable = new Set<Inbox>();
	#removed = 0;
	readonly #removedMember?: (member: MemberIdentity) => void;
	constructor(removed?: (member: MemberIdentity) => void) { this.#removedMember = removed; }
	get rotated(): boolean { return this.#removed !== 0; }
	get archived(): number { return this.#removed; }
	has(key: string): boolean { return this.#addresses.has(key); }
	claimed(key: string): boolean { return this.#aliases.has(key); }
	nextSuffix(key: string): number {
		const id = this.#addresses.get(key);
		return id ? this.#inboxes.get(id)?.nextSuffix ?? 2 : 2;
	}
	readonly #groups = new Map<string, Group>();
	readonly #handoffs = new Set<string>();
	#repairs?: RepairHistory;
	#history?: VerificationHistory;
	get history() { return this.#history; }
	// A single bounded table for active checks and recent receipts. Only fully released records enter the FIFO.
	readonly #checks = new Map<string, Check>();
	// Secondary index into the same bounded receipt window. Never retain an evicted check.
	readonly #latestByInput = new Map<string, Check>();
	readonly #retired = new Set<Check>();
	#view?: BoardView;
	#stall?: "repeated_work";
	get stall() { return this.#stall; }
	resetHandoffs(): void {
		this.#handoffs.clear();
		this.#stall = undefined;
	}
	// Entries still belong to their sealed inbox. Only fully served reports can yield bytes.
	readonly #served = new Set<Inbox>();
	#reclaimable = 0;
	#sequence = 0;
	#bytes = 0;
	#records = 0;
	get bytes(): number { return this.#bytes; }
	get records(): number { return this.#records; }

	get availableSubmissions(): number {
		return Math.min(BOARD_RECORDS - this.#records + this.#removable.size, Math.floor((BOARD_BYTES - this.#bytes + this.#reclaimable) / POST_BYTES));
	}
	/** Only contiguous delivery qualifies. A partial reread pins the original again. */
	reported(item: Submission, offset: number, end: number): void {
		const inbox = this.#inboxes.get(item.workerId);
		if (!inbox || inbox.final !== item || item.expired) return;
		if (offset !== 0) {
			const next = inbox.nextOffset;
			if (next === undefined || offset > next) return;
			// Smaller retries can overlap a contiguous prefix. Keep its furthest end
			// unless a partial reread of a completed report must pin it again.
			if (end <= next && (next !== item.text.length || end === next)) return;
		}
		inbox.nextOffset = end;
		this.refresh(inbox);
	}
	/** An open reveal owns its entire snapshot, even rows already read by name. */
	revealedPage(items: readonly Submission[], offset: number, end: number): void {
		const name = this.#inboxes.get(items[0].workerId)?.member?.blindGroup;
		const group = name && this.#groups.get(name);
		if (!group || group.revealed !== items) return;
		const complete = group.nextOffset === items.length;
		if (offset === 0 || offset === group.nextOffset) group.nextOffset = end;
		else if (complete && end < items.length) group.nextOffset = 0;
		if (complete !== (group.nextOffset === items.length))
			for (const id of group.ids) this.refresh(this.#inboxes.get(id)!);
	}
	private refresh(inbox: Inbox): void {
		const item = inbox.final;
		if (!item) return;
		const name = inbox.member!.blindGroup;
		const group = name && this.#groups.get(name);
		if ((group && group.nextOffset !== group.ids.length) || (!item.expired && inbox.nextOffset !== item.text.length)) {
			if (this.#served.delete(inbox)) this.#reclaimable -= inbox.reportBytes!;
			this.#removable.delete(inbox);
			return;
		}
		if (inbox.reportBytes && !this.#served.has(inbox)) {
			this.#served.add(inbox);
			this.#reclaimable += inbox.reportBytes;
		}
		if (!inbox.holds) this.#removable.add(inbox);
	}
	private releaseHold(inbox: Inbox): void {
		inbox.holds--;
		if (!inbox.holds) this.refresh(inbox);
	}
	recovered(id: string): void {
		this.releaseHold(this.#inboxes.get(id)!);
	}
	/** No eviction during preflight. This runs only for a committed reservation or write. */
	private makeRoom(bytes: number, records = 0): void {
		if (this.#records + records > BOARD_RECORDS) {
			for (const inbox of this.#removable) {
				const member = inbox.member!;
				this.#removable.delete(inbox);
				if (this.#served.delete(inbox)) {
					this.#bytes -= inbox.reportBytes!;
					this.#reclaimable -= inbox.reportBytes!;
				}
				// Only a fully delivered group can lose a row. Its other members stay public by address.
				if (member.blindGroup) this.#groups.delete(member.blindGroup);
				this.#inboxes.delete(member.workerId);
				this.#addresses.delete(addressKey(member.name));
				this.#records--;
				this.#removed++;
				this.#removedMember?.(member);
				if (this.#records + records <= BOARD_RECORDS) break;
			}
		}
		if (this.#bytes + bytes <= BOARD_BYTES) return;
		for (const inbox of this.#served) {
			this.#served.delete(inbox);
			this.#bytes -= inbox.reportBytes!;
			this.#reclaimable -= inbox.reportBytes!;
			inbox.reportBytes = inbox.nextOffset = undefined;
			const item = inbox.final!;
			inbox.final = Object.freeze({ workerId: item.workerId, name: item.name, epoch: item.epoch, route: item.route,
				exit: item.exit, seq: item.seq, at: item.at, text: "", expired: true });
			const group = inbox.member!.blindGroup && this.#groups.get(inbox.member!.blindGroup);
			if (group) group.revealed = undefined;
			this.#view?.expired?.(inbox.final);
			if (this.#bytes + bytes <= BOARD_BYTES) break;
		}
	}
	reserve(members: readonly Member[]): void {
		if (members.length > this.availableSubmissions)
			throw Error("No Swarm board capacity for final submissions");
		const names = new Set<string>(), ids = new Set<string>();
		for (const member of members) {
			const key = addressKey(member.name);
			if (this.rotated && (!key.includes("~") || member.blindGroup && !member.blindGroup.includes("~")))
				throw Error("Swarm address rotation requires a new admission. Nothing started.");
			if (member.requestedName && this.#aliases.has(addressKey(member.requestedName))) throw Error("Duplicate Swarm alias");
			if (member.after && !names.has(addressKey(member.after))) throw Error("Missing Swarm predecessor");
			if (this.#addresses.has(key) || names.has(key) || ids.has(member.workerId) || this.#inboxes.has(member.workerId))
				throw Error("Duplicate Swarm address");
			if (member.blindGroup && this.#groups.has(member.blindGroup)) throw Error("Blind group already frozen");
			names.add(key); ids.add(member.workerId);
		}
		this.makeRoom(members.length * POST_BYTES, members.length);
		for (const member of members) {
			this.#records++;
			this.#bytes += POST_BYTES;
			const { workerId, name, route, capability, visibility, charter, thinkingLevel, blindGroup, after } = member;
			const inbox = createInbox({ workerId, name, route, capability, visibility, charter, thinkingLevel, blindGroup, after });
			if (member.requestedName) {
				inbox.alias = addressKey(member.requestedName);
				this.#aliases.add(inbox.alias);
				// Occupied suffixes are permanent until the first removal. Failed preflights consume none.
				if (!this.rotated) {
					const source = this.#addresses.get(inbox.alias);
					const suffix = Number(name.slice(name.lastIndexOf("-") + 1));
					if (source && Number.isSafeInteger(suffix) && suffix >= 2 && suffix <= BOARD_RECORDS)
						this.#inboxes.get(source)!.nextSuffix = suffix + 1;
				}
			}
			this.#inboxes.set(workerId, inbox);
			if (after) this.#inboxes.get(this.resolve(after))!.holds++;
			this.#addresses.set(addressKey(member.name), member.workerId);
			if (member.blindGroup) {
				let group = this.#groups.get(member.blindGroup);
				if (!group) this.#groups.set(member.blindGroup, group = { ids: [], remaining: 0 });
				group.ids.push(member.workerId); group.remaining++;
			}
		}
	}
	identity(id: string): MemberIdentity { return this.#inboxes.get(id)!.member!; }
	private shared(id: string): Inbox {
		const inbox = this.#inboxes.get(id);
		if (!inbox || inbox.member?.blindGroup || inbox.final) throw Error("Unavailable Swarm inbox");
		return inbox;
	}
	findAddress(name: string): string | undefined {
		if (typeof name !== "string" || name.length > MAX_ADDRESS_CHARS) throw Error("Invalid Swarm address");
		return this.#addresses.get(addressKey(name));
	}
	resolve(name: string): string {
		const id = this.findAddress(name);
		if (!id) throw Error(this.rotated ? "Unknown or expired Swarm address" : "Unknown Swarm address");
		return id;
	}
	post(sender: string, post: Post, scope?: string): { id: string; target: string } {
		const from = this.shared(sender);
		if (scope !== undefined && (sender !== coordinator || post.kind !== "work")) throw Error("Only coordinator work may revise scope");
		const target = this.resolve(post.to), to = this.shared(target);
		if (sender === target) throw Error("Self-addressed work is not allowed");
		switch (post.kind) {
			case "work":
				if (target === coordinator) throw new BoardRejection("work_to_coordinator");
				if (from.member && to.member?.capability === "implementer") throw new BoardRejection("author_work");
				break;
			case "note": break;
			case "blocked": case "resolved": case "approval": case "dispute":
				if (target !== coordinator) throw Error("Requires coordinator");
				break;
			default: throw Error("Unsupported board event");
		}
		measure(post.text);
		let handoff: string | undefined;
		if (post.kind === "work" && from.member) {
			// Keep fixed-size fingerprints, never acknowledged message bodies. Only a host-directed task resets the chain.
			handoff = createHash("sha256").update(sender).update("\0").update(target).update("\0").update(post.text.trim()).digest("hex");
			if (this.#handoffs.has(handoff)) this.#stall ??= "repeated_work";
			if (this.#stall) throw new PeerWorkStalled(this.#stall);
		}
		const letter: Letter = { id: randomUUID(), source: from.member ? "worker" : "coordinator", user_input: false,
			from: from.member?.name ?? coordinator, kind: post.kind, text: post.text, scope };
		this.enqueue(to, letter, from.member ? from : undefined);
		if (handoff) {
			// Keep recent duplicate evidence bounded without stopping unrelated assignments.
			if (this.#handoffs.size >= BOARD_RECORDS) this.#handoffs.delete(this.#handoffs.values().next().value!);
			this.#handoffs.add(handoff);
		}
		else if (post.kind === "work") this.resetHandoffs();
		return { id: letter.id, target };
	}
	/** Reserve the whole coordinator batch before making any assignment visible. */
	assign(work: readonly WorkAssignment[]): string {
		this.shared(coordinator);
		const batch = [];
		const targets = new Set<Inbox>();
		let bytes = this.#bytes;
		for (const item of work) {
			const to = this.shared(this.resolve(item.name));
			if (!to.member) throw Error("Use shared members for parallel work");
			if (targets.has(to)) throw Error("Duplicate assignment for " + to.member.name + ". No work sent. Use each member once.");
			targets.add(to);
			measure(item.text);
			const letter: Letter = { id: randomUUID(), source: "coordinator", user_input: false, from: coordinator, kind: "work", text: item.text };
			const delivery = this.prepareDelivery(letter, bytes, this.#records + batch.length);
			bytes += delivery.bytes;
			batch.push({ to, delivery });
		}
		const receipt = randomUUID();
		for (const item of batch) this.commit(item.to, item.delivery);
		this.resetHandoffs();
		return receipt;
	}
	resetTaskHistory(): void { this.#repairs = undefined; this.#history = undefined; }
	redirectRepair(sender: string, target: string): void { this.#repairs?.redirect(sender, target); }
	/** Only the scheduler can stamp a repair or its reply with an observed workspace epoch. */
	repair(sender: string, target: string, post: Post, epoch: number, check?: Check): string | RepairDecision {
		const from = this.shared(sender), reviewer = from.member, author = this.shared(target);
		if (reviewer?.capability !== "verifier" || author.member?.capability !== "implementer")
			throw Error("Repair requires a shared verifier and implementer");
		let bytes = measure(post.text) + measure(post.evidence!);
		const example = post.counterexample;
		if (example !== undefined) {
			if (!example || post.checkId !== undefined || Object.keys(example).length !== 3)
				throw Error("Supply one counterexample or a verification checkId.");
			bytes += measure(example.input, POST_BYTES, true) + measure(example.expected, POST_BYTES, true) +
				measure(example.actual, POST_BYTES, true);
			if (example.expected === example.actual) throw Error("A counterexample must show a difference.");
		}
		if (post.checkId !== undefined) {
			if (!check?.result || check.request.requestId !== post.checkId) throw Error("Missing repair verification.");
			bytes += measure(post.checkId);
		}
		if (bytes > POST_BYTES) throw Error("Repair exceeds post budget");
		const history = this.#repairs ??= new RepairHistory();
		const key = repairKey(target, post, check);
		const decision = history.decision(key, sender, target, author.member.name, post);
		if (decision) return decision;
		const id = randomUUID();
		this.enqueue(author, { id, source: "worker", user_input: false, from: reviewer.name, kind: "repair",
			text: post.text, evidence: post.evidence, counterexample: post.counterexample, checkId: post.checkId, epoch }, from);
		history.accepted(key, sender, target, id, epoch, post);
		return id;
	}
	/** A queued author cannot have read this new letter. Leave any previously issued page intact. */
	withdrawRepair(author: string, id: string): void {
		const inbox = this.shared(author);
		for (let i = inbox.letters.length - 1; i >= (inbox.page?.count ?? 0); i--) {
			const item = inbox.letters[i];
			if (item.id !== id || item.kind !== "repair") continue;
			this.#bytes -= item.bytes;
			this.#records--;
			if (item.sender) this.releaseHold(item.sender);
			inbox.letters.splice(i, 1);
			return;
		}
	}
	recheck(sender: string, target: string, replyTo: string, text: string, epoch: number): void {
		const from = this.shared(sender), author = from.member, reviewer = this.shared(target);
		if (author?.capability !== "implementer" || reviewer.member?.capability !== "verifier")
			throw Error("Invalid repair handoff");
		measure(text);
		this.enqueue(reviewer, { id: randomUUID(), source: "worker", user_input: false, from: author.name,
			kind: "recheck", replyTo, text, epoch }, from);
		this.#repairs?.rechecked(replyTo, text);
	}
	private enqueue(to: Inbox, letter: Letter, sender?: Inbox): void {
		this.commit(to, this.prepareDelivery(letter, this.#bytes, this.#records, sender));
	}
	private prepareDelivery(letter: Letter, used: number, records: number, sender?: Inbox): Delivery {
		const json = JSON.stringify(letter);
		const bytes = Buffer.byteLength(json);
		if (records >= BOARD_RECORDS + this.#removable.size || used + bytes > BOARD_BYTES + this.#reclaimable || bytes > PAGE_CONTENT_BYTES)
			throw Error("Board capacity exhausted. Acknowledge pending pages first.");
		const check = letter.verification;
		return { json, bytes, id: letter.id, from: letter.from, kind: letter.kind, requestId: check?.requestId,
			summary: check ? ("status" in check ? check.status : check.expectedCheck) : letter.evidence ?? letter.text,
			at: Date.now(), sender };
	}
	private commit(to: Inbox, item: Delivery): void {
		this.makeRoom(item.bytes, 1);
		if (item.sender) item.sender.holds++;
		this.#bytes += item.bytes; this.#records++;
		to.letters.push(item);
		if (item.kind === "work") {
			to.workIssued++;
			if (!item.sender) to.lastCoordinatorWork = to.workIssued;
		}
		if (this.#view) this.project(this.#view, to, item);
	}
	private project(view: BoardView, to: Inbox, item: Delivery): void {
		view.notice(item.at, item.from, to.member?.name ?? coordinator, item.kind, item.summary);
	}
	/** Seed from pending shared letters once, without issuing or acknowledging a page. */
	watch(view?: BoardView): void {
		this.#view = view;
		if (!view) return;
		for (const inbox of this.#inboxes.values()) {
			if (inbox.member?.blindGroup) continue;
			for (const item of inbox.letters) this.project(view, inbox, item);
		}
	}
	// Work has its own inbox-local sequence. Acknowledgements always remove a FIFO prefix.
	workSequence(id: string): number {
		return this.shared(id).workIssued;
	}
	pendingWork(id: string, covered = 0): "work" | "coordinator" | undefined {
		const inbox = this.shared(id);
		const through = Math.max(covered, inbox.workAcknowledged);
		if (inbox.workIssued <= through) return;
		return inbox.lastCoordinatorWork > through ? coordinator : "work";
	}
	check(requestId: string): Check | undefined { return this.#checks.get(requestId); }
	retire(check: Check): void {
		if (!check.unread && !check.controller && (check.state === "completed" || check.state === "cancelled"))
			this.#retired.add(check);
	}
	private releaseVerification(requestId: string): void {
		const check = this.#checks.get(requestId)!;
		if (--check.unread === 0) this.retire(check);
	}
	private dependencies(request: VerificationRequest): ReadonlySet<string> | undefined {
		if (!request.dependsOn) return;
		const ids = new Set<string>();
		// A new ID can only point backwards to completed requests, so there is no forward edge.
		for (const id of request.dependsOn) {
			if (id === request.requestId) throw Error("Verification dependency cycle at " + JSON.stringify(id));
			const parent = this.#checks.get(id);
			if (parent?.request.taskId !== request.taskId || parent.result?.status !== "unverified")
				throw Error("Missing or unusable verification dependency " + JSON.stringify(id));
			ids.add(id);
			if (parent.upstream) for (const earlier of parent.upstream) {
				if (!this.#checks.has(earlier)) throw Error("Expired verification dependency " + JSON.stringify(earlier));
				ids.add(earlier);
			}
		}
		return ids;
	}
	request(request: VerificationRequest, defaultSourceId?: number): Check {
		const from = this.shared(request.workerId);
		if (from.member?.capability !== "verifier" || from.reserved) throw Error("Unavailable verification inbox");
		if (this.#checks.has(request.requestId)) throw Error("Verification request ID already in use");
		let oldest: Check | undefined;
		if (this.#checks.size >= VERIFICATION_RECEIPTS) {
			// Never interpret an evicted free-form ID as new work. The host issues one ID per shared verifier.
			if (request.requestId !== from.nextVerificationId) throw new BoardRejection("verification_id");
			oldest = this.#retired.values().next().value;
			if (!oldest) throw new BoardRejection("verification_busy");
		}
		const upstream = this.dependencies(request);
		const to = this.shared(coordinator);
		const id = randomUUID();
		const letter: Letter = { id, source: "worker", user_input: false, from: from.member.name,
			kind: "verification_request", text: "Review requested checks", verification: request };
		// Validate both reservations before retiring any receipt or consuming the issued ID.
		const delivery = this.prepareDelivery(letter, this.#bytes + PAGE_BYTES, this.#records + 1, from);
		if (oldest) {
			this.#retired.delete(oldest);
			this.#checks.delete(oldest.request.requestId);
			const input = oldest.result?.inputDigest;
			if (input && this.#latestByInput.get(input) === oldest) this.#latestByInput.delete(input);
		}
		const check: Check = { id, request, defaultSourceId, state: "pending", unread: 2, upstream };
		this.#checks.set(request.requestId, check);
		from.nextVerificationId = undefined;
		from.reserved = check;
		this.#records++;
		this.#bytes += PAGE_BYTES;
		this.commit(to, delivery);
		return check;
	}
	private linkVerification(check: Check, result: VerificationResult, prior: Check | undefined): void {
		if (!prior?.result || prior.result.taskId !== result.taskId || prior.result.endEpoch !== result.startEpoch ||
			prior.request.taskRevision !== check.request.taskRevision) return;
		// Read-only follow-ups keep prior observations current. Flag only the first invalidation in a chain.
		if (prior.gapReported) check.gapReported = true;
		else if (result.endEpoch !== result.startEpoch) {
			result.previousRequestId = prior.request.requestId;
			check.gapReported = true;
		}
	}
	reply(result: VerificationResult, text?: string, scope?: string, lastChange = 0): void {
		const to = this.shared(result.workerId);
		if (to.reserved?.request.requestId !== result.requestId) throw Error("No pending verification");
		if (text !== undefined) measure(text);
		const check = to.reserved;
		const input = result.status === "unverified" && result.inputDigest === result.endDigest ? result.inputDigest : null;
		const prior = result.inputDigest ? this.#latestByInput.get(result.inputDigest) : undefined;
		if (input) this.linkVerification(check, result, prior);
		const key = comparisonKey(check.request, result, lastChange, prior);
		if (key) this.#history?.link(key, result);
		const letter: Letter = { id: randomUUID(), source: "coordinator", user_input: false, from: coordinator,
			kind: "verification_result", text: text ?? (result.status === "rejected" ? "Coordinator took over. No checks ran. Do not retry."
				: result.status === "blocked" ? "Check the diagnostic and existing results. Resolve the cause before a new request. Never repeat this requestId."
				: result.mixed ? "Both exits observed. Inspect assumptions, environment and prior failure before any repair. Never retry just to get a pass."
				: result.status === "failed" ? "Inspect the failure. Check the test and environment before attributing a defect."
				: "Review observed results against expectedCheck"), verification: result, scope };
		const delivery = this.prepareDelivery(letter, this.#bytes - PAGE_BYTES, this.#records - 1);
		if (key) {
			check.comparisonKey = key;
			(this.#history ??= new VerificationHistory()).record(key, result);
		}
		to.reserved = undefined;
		this.#records--;
		this.#bytes -= PAGE_BYTES;
		this.commit(to, delivery);
		if (input) this.#latestByInput.set(input, check);
	}

	/** No cursor replays the current page. Only this inbox's issued token acknowledges its records. */
	read(id: string, cursor?: string, onBlockReceipt?: (name: string, id: string) => void): string {
		const inbox = this.shared(id);
		if (cursor !== undefined && cursor !== inbox.ack) {
			if (!inbox.page || cursor !== inbox.page.cursor)
				throw Error("Stale or foreign Swarm cursor. Read without a cursor to get the current page. Only acknowledge a returned cursor.");
			const count = inbox.page.count;
			for (let i = 0; i < count; i++) {
				const item = inbox.letters[i];
				this.#bytes -= item.bytes;
				if (item.sender) this.releaseHold(item.sender);
				if (item.kind === "work") inbox.workAcknowledged++;
				if (item.requestId !== undefined) this.releaseVerification(item.requestId);
				if (item.kind === "blocked" && id === coordinator) onBlockReceipt?.(item.from, item.id);
			}
			this.#records -= count;
			if (count === inbox.letters.length) inbox.letters.length = 0;
			else inbox.letters.splice(0, count);
			inbox.ack = cursor;
			inbox.page = undefined;
		}
		if (!inbox.letters.length) {
			// Do not change an issued prefix or its page size. Only an empty inbox carries the next ID.
			if (this.#checks.size < VERIFICATION_RECEIPTS || inbox.member?.capability !== "verifier" || inbox.reserved)
				return EMPTY_INBOX;
			const nextVerificationId = inbox.nextVerificationId ??= randomUUID();
			return `{"messages":[],"remaining":0,"nextVerificationId":"${nextVerificationId}"}`;
		}
		// Each fragment is a complete JSON.stringify result. Only the host UUID and tail count
		// vary outside the messages. Never include new letters in an already issued page.
		let messages = "", bytes = 0, count = 0;
		const limit = inbox.page?.count ?? inbox.letters.length;
		while (count < limit) {
			const item = inbox.letters[count];
			bytes += item.bytes + (count ? 1 : 0);
			if (bytes > PAGE_CONTENT_BYTES) break;
			if (count) messages += ",";
			messages += item.json;
			count++;
		}
		const page = inbox.page ??= { cursor: randomUUID(), count };
		return `{"messages":[${messages}],"cursor":"${page.cursor}","remaining":${inbox.letters.length - count},"ack":"Pass cursor even if remaining=0"}`;
	}
	/** A terminal condition or a frozen initial submission, exactly once. */
	finish(id: string, epoch: number, exit: Exit, text: string, originalBytes?: number, failure?: ProviderFailure,
		diagnostic?: WorkerDiagnostic): string | undefined {
		const inbox = this.#inboxes.get(id), member = inbox?.member;
		if (!inbox || !member || inbox.final) throw Error("Missing or sealed Swarm submission");
		let bytes = exit === "completed" ? measure(text, REPORT_BYTES) : 0;
		inbox.nextVerificationId = undefined;
		if (inbox.reserved) {
			this.#records--;
			this.#bytes -= PAGE_BYTES;
			this.releaseVerification(inbox.reserved.request.requestId);
			inbox.reserved = undefined;
		}
		if (inbox.alias) {
			this.#aliases.delete(inbox.alias);
			inbox.alias = undefined;
		}
		if (member.after) this.releaseHold(this.#inboxes.get(this.resolve(member.after))!);
		// A sealed inbox cannot acknowledge another page. Only its final reservation survives.
		for (const item of inbox.letters) {
			if (item.sender) this.releaseHold(item.sender);
			this.#bytes -= item.bytes;
			if (item.requestId !== undefined) this.releaseVerification(item.requestId);
		}
		this.#records -= inbox.letters.length;
		inbox.letters = [];
		inbox.page = inbox.ack = undefined;
		// Keep the guaranteed short slot even on a saturated board. Extra report space is
		// opportunistic and must leave space for a verification request and its reply.
		const limit = Math.max(POST_BYTES, BOARD_BYTES - this.#bytes + this.#reclaimable + POST_BYTES - 2 * PAGE_BYTES);
		if (bytes > limit) {
			originalBytes ??= bytes;
			text = excerpt(text, limit);
			bytes = Buffer.byteLength(text);
		}
		if (bytes > POST_BYTES) this.makeRoom(bytes - POST_BYTES);
		this.#bytes -= POST_BYTES - bytes;
		if (exit === "failed") inbox.holds++; // Only the owner of the recovery chain releases this hold.
		if (bytes) inbox.reportBytes = bytes;
		inbox.final = Object.freeze({ workerId: id, name: member.name, epoch, route: member.route, exit,
			...(exit === "failed" && failure ? { failure } : {}),
			...(exit === "failed" && diagnostic ? { diagnostic: Object.freeze(diagnostic) } : {}),
			text: bytes ? text : "", ...(bytes && originalBytes ? { originalBytes } : {}), seq: ++this.#sequence, at: Date.now() });
		if (member.blindGroup && --this.#groups.get(member.blindGroup)!.remaining === 0) return member.blindGroup;
		return undefined;
	}
	get hasUnrevealedGroup(): boolean {
		for (const group of this.#groups.values()) if (group.nextOffset === undefined) return true;
		return false;
	}
	blindGroups() {
		const groups = [];
		for (const [blindGroup, group] of this.#groups) {
			const revealed = group.nextOffset !== undefined;
			groups.push({ blindGroup, remaining: group.remaining, readyForReveal: !revealed && group.remaining === 0, revealed });
		}
		return groups;
	}
	reveal(name: string, onReveal?: (name: string, items: readonly Submission[]) => void, offset = 0): readonly Submission[] {
		if (typeof name !== "string" || name.length > MAX_ADDRESS_CHARS) throw Error("Invalid Swarm blind group");
		const group = this.#groups.get(addressKey(name));
		if (!group) throw Error("Unknown or expired Swarm blind group. Check the accepted blindGroup or read by member name.");
		if (group.remaining) throw Error("Swarm blind barrier not ready");
		if (offset >= group.ids.length) throw Error("Use the returned reveal offset");
		if (!group.revealed) {
			const initial: Submission[] = [];
			for (const id of group.ids) initial.push(this.#inboxes.get(id)!.final!);
			group.revealed = Object.freeze(initial);
		}
		if (group.nextOffset === undefined) {
			group.nextOffset = 0;
			onReveal?.(name, group.revealed);
		}
		return group.revealed;
	}
	/** Only contiguous report reads and a completed blind reveal count. Previews never qualify. */
	readSubmission(id: string): Submission | undefined {
		const inbox = this.#inboxes.get(id);
		return inbox && this.#served.has(inbox) ? inbox.final : undefined;
	}
	outcome(id: string): Submission | undefined {
		const inbox = this.#inboxes.get(id);
		const name = inbox?.member?.blindGroup;
		const group = name && this.#groups.get(name);
		if (group && group.nextOffset === undefined) return;
		return inbox?.final;
	}
	dispose(): void {
		this.resetTaskHistory();
		this.#view = undefined;
		this.resetHandoffs();
		this.#removable.clear(); this.#aliases.clear(); this.#removed = 0;
		this.#served.clear(); this.#reclaimable = 0;
		this.#retired.clear(); this.#checks.clear(); this.#latestByInput.clear();
		this.#groups.clear(); this.#addresses.clear(); this.#inboxes.clear();
		this.#records = this.#bytes = 0;
	}
}
