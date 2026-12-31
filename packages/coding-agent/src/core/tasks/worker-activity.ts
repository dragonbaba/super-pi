export const WORKER_REFRESH_MS = 5_000;

/** Compact UI facts. Never retain a grant, task, result, board letter or worker process here. */
export type WorkerPhase = "queued" | "starting" | "working" | "review" | "repair" | "waiting" |
	"sleeping" | "blocked" | "quota" | "stopping" | "done" | "failed" | "reassigned" | "recovered" | "stopped";

export function executing(phase: WorkerPhase): boolean {
	return phase === "working" || phase === "review" || phase === "repair";
}

export class WorkerClock {
	private since = -1;
	private total = 0;
	start(now: number): void { if (this.since < 0) this.since = now; }
	pause(now: number): void {
		this.total = this.elapsed(now);
		this.since = -1;
	}
	elapsed(now: number): number { return this.total + (this.since < 0 ? 0 : Math.max(0, now - this.since)); }
}

export type WorkerBlocker = "context_limit" | "approval" | "dispute" | "verification" | "repair" | "peer_stall" | "worker";

export type QueueReason = "dependency" | "workspace" | "route" | "capacity" | "resident" | "draining";
export type ToolWait = "file" | "command" | "read" | "write";
export class WorkerRow {
	queueReason?: QueueReason;
	blocker?: WorkerBlocker;
	issue?: string;
	readonly clock = new WorkerClock();
	phase: WorkerPhase = "queued";
	slow = false;
	stalled = false;
	readonly name: string;
	constructor(name: string) { this.name = name; }
}

function terminal(phase: WorkerPhase): boolean {
	return phase === "done" || phase === "failed" || phase === "reassigned" || phase === "recovered" || phase === "stopped";
}

/** Counts only. No condition names, evidence bodies or references back to the team. */
export class WorkerCoverage {
	total?: number;
	covered = 0;
	unmapped = 0;
	reviews = 0;
}

/** One bounded set per overlapping group. Updates occur at transitions, never on model deltas. */
export class WorkerActivity {
	readonly rows = new Map<string, WorkerRow>();
	readonly counts: Record<WorkerPhase, number> = {
		queued: 0, starting: 0, working: 0, review: 0, repair: 0, waiting: 0, sleeping: 0,
		blocked: 0, quota: 0, stopping: 0, done: 0, failed: 0, reassigned: 0, recovered: 0, stopped: 0,
	};
	changed?: () => void;
	declare coverage?: WorkerCoverage;
	started = 0;
	updated = 0;
	revision = 0;
	slow = 0;
	checks = 0;
	verifying = false;
	// A team may have hot waiters from a previous round, independent of the visible rows.
	resident = 0;
	toolWait?: ToolWait;
	toolWaitCount = 0;
	toolWaitSince = 0;
	toolWaitName?: string;
	toolWaitWorker?: string;
	commandOwner?: string;
	commandTool?: string;
	paused = false;
	closed = false;

	private readonly capacity: number;
	constructor(capacity: number) { this.capacity = capacity; }
	get running(): number { return this.counts.working + this.counts.review + this.counts.repair; }
	get pending(): number { return this.running + this.counts.starting + this.counts.queued + this.counts.stopping; }
	get unfinished(): boolean {
		return !!(this.pending || this.checks || this.verifying || this.counts.blocked || this.counts.quota);
	}
	private notify(now: number): void {
		this.updated = now;
		this.revision++;
		try { this.changed?.(); } catch { this.changed = undefined; }
	}
	/** Undefined total means a tracked task needs another check. An untracked task has no projection. */
	setCoverage(total?: number, covered = 0, unmapped = 0, reviews = 0): boolean {
		if (this.closed) return false;
		let facts = this.coverage;
		if (!facts) this.coverage = facts = new WorkerCoverage();
		else if (facts.total === total && facts.covered === covered && facts.unmapped === unmapped && facts.reviews === reviews)
			return false;
		facts.total = total;
		facts.covered = covered;
		facts.unmapped = unmapped;
		facts.reviews = reviews;
		this.notify(performance.now());
		return true;
	}
	private remove(id: string, row: WorkerRow): void {
		this.counts[row.phase]--;
		if (row.slow) this.slow--;
		this.rows.delete(id);
	}
	forgetSettled(id: string): void {
		const row = this.rows.get(id);
		if (!this.closed && row && (row.phase === "done" || row.phase === "recovered" || row.phase === "stopped")) {
			this.remove(id, row);
			this.notify(performance.now());
		}
	}
	/** Drop old results, keeping overlapping work and unresolved checks visible. */
	begin(): void {
		if (this.closed) return;
		const now = performance.now();
		for (const [id, row] of this.rows) {
			if (terminal(row.phase) || row.phase === "waiting" || row.phase === "sleeping") this.remove(id, row);
		}
		this.started = now;
		if (this.coverage) this.coverage = undefined;
		this.paused = false;
		this.notify(now);
	}
	update(id: string, name: string, phase: WorkerPhase, slow = false, now = performance.now(), blocker?: WorkerBlocker, queueReason?: QueueReason, issue?: string, stalled = false): void {
		if (this.closed) return;
		let row = this.rows.get(id);
		if (!row) {
			if (phase !== "queued") return;
			if (this.rows.size >= this.capacity) {
				for (const [key, old] of this.rows) {
					if (terminal(old.phase)) { this.remove(key, old); break; }
				}
				if (this.rows.size >= this.capacity) return;
			}
			if (!this.rows.size) this.started = now;
			row = new WorkerRow(name);
			this.rows.set(id, row);
		} else {
			if (row.phase === phase && row.slow === slow && row.stalled === stalled && row.blocker === blocker && row.queueReason === queueReason && row.issue === issue) return;
			this.counts[row.phase]--;
			if (row.slow) this.slow--;
		}
		if (executing(phase)) row.clock.start(now);
		else row.clock.pause(now);
		row.phase = phase;
		row.blocker = blocker;
		row.issue = issue;
		row.queueReason = queueReason;
		row.slow = slow;
		row.stalled = stalled;
		if (slow) this.slow++;
		this.counts[phase]++;
		this.notify(now);
	}
	setToolWait(reason?: ToolWait, count = 0, since = 0, name?: string, worker?: string, owner?: string, tool?: string): void {
		if (this.closed || this.toolWait === reason && this.toolWaitCount === count && this.toolWaitSince === since &&
			this.toolWaitName === name && this.toolWaitWorker === worker && this.commandOwner === owner && this.commandTool === tool) return;
		this.toolWait = reason;
		this.toolWaitCount = count;
		this.toolWaitSince = since;
		this.toolWaitName = name;
		this.toolWaitWorker = worker;
		this.commandOwner = owner;
		this.commandTool = tool;
		this.notify(performance.now());
	}
	setResident(count: number): void {
		if (this.closed || this.resident === count) return;
		this.resident = count;
		this.notify(performance.now());
	}
	check(delta: number, running: boolean): void {
		if (this.closed) return;
		this.checks += delta;
		this.verifying = running;
		this.notify(performance.now());
	}
	pause(): void {
		if (!this.closed && !this.paused) { this.paused = true; this.notify(performance.now()); }
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.coverage) this.coverage = undefined;
		for (const [id, row] of this.rows) this.remove(id, row);
		this.verifying = this.paused = false;
		this.checks = this.resident = 0;
		this.toolWait = undefined;
		this.toolWaitCount = this.toolWaitSince = 0;
		this.toolWaitName = this.toolWaitWorker = undefined;
		this.commandOwner = this.commandTool = undefined;
		this.notify(performance.now());
		this.changed = undefined;
	}
}
