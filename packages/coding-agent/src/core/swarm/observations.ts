import { randomUUID } from "node:crypto";
import { VERIFICATION_RECEIPTS } from "./protocol.ts";
import type { SwarmTeam } from "./team.ts";

export interface Sampling {
	readonly source: "coordinator_rss";
	readonly intervalMs: number;
	readonly durationMs: number;
	readonly maxGapMs: number;
	readonly warmupMs?: number;
	readonly maxGrowthBytes?: number;
}

type Interruption = "clock_rollback" | "sample_gap" | "source_unavailable" | "source_changed" |
	"workspace_changed" | "task_changed" | "permission_changed" | "paused" | "cancelled" | "stopped";

/** One contiguous interval. Neither warm-up nor the time after the last real sample counts. */
export class RssWindow {
	readonly sampling: Sampling;
	state: "warming" | "sampling" | "collected" | "interrupted" | "cancelled" = "warming";
	reason?: Interruption;
	samples = 0;
	firstBytes?: number;
	lastBytes?: number;
	peakBytes?: number;
	firstViolation?: number;
	firstViolationAt?: number;
	firstViolationBytes?: number;
	readonly createdAt: number;
	startedAt?: number;
	lastSampleAt?: number;
	elapsedMs = 0;
	largestGapMs = 0;
	#created: number;
	#previous: number;
	#wall: number;
	#first = 0;

	constructor(sampling: Sampling, now: number, wall: number) {
		if (sampling.maxGapMs < sampling.intervalMs) throw Error("The maximum gap must cover the requested sample interval.");
		this.sampling = Object.freeze({ ...sampling });
		this.createdAt = wall;
		this.#created = this.#previous = now;
		this.#wall = wall;
	}

	get running(): boolean { return this.state === "sampling" || this.state === "warming"; }

	interrupt(reason: Interruption): void {
		if (!this.running) return;
		this.state = reason === "cancelled" ? "cancelled" : "interrupted";
		this.reason = reason;
	}

	sample(now: number, wall: number, rss: number): void {
		if (!this.running) return;
		if (now < this.#previous || wall < this.#wall) return this.interrupt("clock_rollback");
		// Wall time can reveal suspension when the monotonic clock stops. Never credit wall time.
		const gap = Math.max(now - this.#previous, wall - this.#wall);
		this.#previous = now;
		this.#wall = wall;
		const spec = this.sampling;
		if (this.state === "warming") {
			if (now - this.#created < (spec.warmupMs ?? 0)) return;
		} else {
			if (gap > this.largestGapMs) this.largestGapMs = gap;
			if (gap > spec.maxGapMs) return this.interrupt("sample_gap");
		}
		if (!Number.isSafeInteger(rss) || rss <= 0) return this.interrupt("source_unavailable");
		if (!this.samples) {
			this.state = "sampling";
			this.#first = now;
			this.startedAt = wall;
			this.firstBytes = rss;
		}
		this.samples++;
		this.lastBytes = rss;
		this.lastSampleAt = wall;
		this.elapsedMs = now - this.#first;
		if (rss > (this.peakBytes ?? 0)) this.peakBytes = rss;
		if (spec.maxGrowthBytes !== undefined && !this.firstViolation && rss - this.firstBytes! > spec.maxGrowthBytes) {
			this.firstViolation = this.samples;
			this.firstViolationAt = wall;
			this.firstViolationBytes = rss;
		}
		if (this.samples >= 2 && this.elapsedMs >= spec.durationMs) this.state = "collected";
	}

	report() {
		return { sampling: this.sampling, state: this.state, reason: this.reason, samples: this.samples,
			createdAt: this.createdAt, startedAt: this.startedAt, lastSampleAt: this.lastSampleAt, elapsedMs: this.elapsedMs,
			largestGapMs: this.largestGapMs, firstBytes: this.firstBytes, lastBytes: this.lastBytes,
			peakBytes: this.peakBytes, firstViolation: this.firstViolation,
			firstViolationAt: this.firstViolationAt, firstViolationBytes: this.firstViolationBytes,
			assessment: this.firstViolation ? "exceeded" : this.running ? "pending" : this.state !== "collected" ? "insufficient" :
				this.sampling.maxGrowthBytes === undefined ? "review_required" : "within_limit" };
	}
}

interface Receipt {
	readonly observationId: string;
	readonly taskId: string;
	readonly taskRevision: number;
	readonly sourceId?: number;
	readonly branchId: string | null;
	readonly epoch: number;
	readonly window: RssWindow;
}

function matches(a: Sampling, b: Sampling): boolean {
	return a.source === b.source && a.intervalMs === b.intervalMs && a.durationMs === b.durationMs &&
		a.maxGapMs === b.maxGapMs && a.warmupMs === b.warmupMs && a.maxGrowthBytes === b.maxGrowthBytes;
}

/** A single process owns its timer. No access to arbitrary PIDs, commands or user services. */
export class SwarmObservations {
	readonly #team: SwarmTeam;
	readonly #receipts = new Map<string, Receipt>();
	#current?: Receipt;
	#next?: string;
	#timer?: NodeJS.Timeout;
	#authority?: AbortSignal;
	version = 0;

	constructor(team: SwarmTeam) { this.#team = team; }
	get active(): boolean { return !!this.#timer; }
	nextId(authority: AbortSignal): string | undefined {
		if (authority.aborted || !this.#team.wake.canWake) return;
		if (authority !== this.#authority) {
			if (this.#authority) this.reset("permission_changed");
			this.#authority = authority;
			authority.addEventListener("abort", this.#revoked);
		}
		if (this.active) return;
		return this.#next ??= randomUUID();
	}

	start(id: string, sampling: Sampling, sourceId: number | undefined, authority: AbortSignal, branchId: string | null) {
		authority.throwIfAborted();
		if (authority !== this.#authority) throw Error("Observation authority changed. Check status.");
		const prior = this.#receipts.get(id);
		if (prior) {
			if (prior.sourceId !== sourceId || !matches(prior.window.sampling, sampling)) throw Error("Conflicting observation request.");
			return this.#report(prior);
		}
		if (!this.#team.wake.canWake || this.active || id !== this.#next)
			throw Error("Use nextObservationId from status when no observation is active. Never restart expired work.");
		const team = this.#team;
		const row: Receipt = { observationId: id, taskId: team.taskId, taskRevision: team.coordination.revisions.revision,
			sourceId, branchId, epoch: team.epoch, window: new RssWindow(sampling, performance.now(), Date.now()) };
		const issue = this.#issue(row);
		if (issue) throw Error("Observation unavailable: " + issue);
		if (this.#receipts.size >= VERIFICATION_RECEIPTS) {
			const oldest = this.#receipts.keys().next().value!;
			this.#receipts.delete(oldest);
			team.wake.withdrawObservation(oldest);
		}
		this.#next = undefined;
		this.#current = row;
		this.#receipts.set(id, row);
		this.version++;
		this.#timer = setInterval(this.#tick, sampling.intervalMs).unref();
		this.#sample();
		return this.#report(row);
	}

	#issue(row: Receipt) {
		if (row.taskId !== this.#team.taskId) return "task_changed";
		return this.#team.coordination.revisions.issue(row) ??
			(this.#team.evidence(row.epoch) === "stale" ? "workspace_changed" : undefined);
	}
	readonly #tick = (): void => this.#sample();
	#sample(): void {
		const row = this.#current;
		if (!row || !this.#timer) return;
		const issue = this.#issue(row);
		if (issue) row.window.interrupt(issue);
		else {
			try {
				const rss = process.memoryUsage.rss();
				row.window.sample(performance.now(), Date.now(), rss);
			} catch { row.window.interrupt("source_unavailable"); }
		}
		if (!row.window.running) this.#finish(true);
	}
	#finish(notify: boolean): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.version++;
		if (notify) this.#team.wake.raise("observation", this.#current!.observationId);
	}
	recheck(): void {
		if (!this.active) return;
		const issue = this.#issue(this.#current!);
		if (issue) {
			this.#current!.window.interrupt(issue);
			this.#finish(true);
		}
	}
	interrupt(reason: Interruption): void {
		if (!this.active) return;
		this.#current!.window.interrupt(reason);
		this.#finish(false);
	}
	stop(id: string) {
		if (this.#current?.observationId === id) this.interrupt("cancelled");
		return this.read(id);
	}
	method(id: string, sourceId: number): string {
		const row = this.#receipts.get(id);
		if (!row || row.taskId !== this.#team.taskId || row.sourceId !== sourceId)
			throw Error("Use an observation from the same task and source.");
		const spec = row.window.sampling;
		return [spec.source, spec.durationMs, spec.intervalMs, spec.maxGapMs, spec.warmupMs ?? 0, spec.maxGrowthBytes].join("/");
	}
	coverage(id: string) {
		const row = this.#receipts.get(id);
		if (!row) return "expired";
		const issue = this.#issue(row);
		if (issue) return issue;
		const window = row.window;
		if (window.running) return "in_progress";
		if (window.firstViolation) return "exceeded";
		if (window.state !== "collected") return window.reason ?? "insufficient_coverage";
		return window.sampling.maxGrowthBytes === undefined ? "review_required" : "covered";
	}
	read(id: string) {
		const row = this.#receipts.get(id);
		if (!row) throw Error("Unknown or expired observation. Do not replay.");
		return this.#report(row);
	}
	latest() { return this.#current && this.#report(this.#current); }
	#report(row: Receipt) {
		const issue = this.#issue(row);
		return { observationId: row.observationId, taskId: row.taskId, taskRevision: row.taskRevision,
			sourceId: row.sourceId, epoch: row.epoch, branchId: row.branchId, processId: process.pid,
			processTimeOrigin: performance.timeOrigin, stable: false, issue,
			applicability: issue ?? (row.window.state === "collected" ? "sampled_process_only" : "insufficient_coverage"),
			...row.window.report() };
	}
	readonly #revoked = (): void => this.reset("permission_changed");
	reset(reason: "stopped" | "permission_changed" | "task_changed"): void {
		this.interrupt(reason);
		this.#current = undefined;
		this.#next = undefined;
		for (const id of this.#receipts.keys()) this.#team.wake.withdrawObservation(id);
		if (reason === "task_changed") return;
		this.#authority?.removeEventListener("abort", this.#revoked);
		this.#authority = undefined;
		this.#receipts.clear();
	}
}
