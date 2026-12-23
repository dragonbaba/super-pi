import { isPathInside } from "./path.ts";
import type { SubagentLimits } from "./limits.ts";

export interface TaskWorkspace {
	readonly canonicalCwd: string;
	readonly allowMutation: boolean;
	/** Parent-routed operations retain the parent's scope regardless of assigned cwd. */
	readonly sharedParentScope?: boolean;
}

function workspacesConflict(left: TaskWorkspace, right: TaskWorkspace): boolean {
	return (left.allowMutation || right.allowMutation)
		&& (left.sharedParentScope || right.sharedParentScope
			|| isPathInside(left.canonicalCwd, right.canonicalCwd) || isPathInside(right.canonicalCwd, left.canonicalCwd));
}

/** One reservation per accepted call; no credentials, prompts or results live here. */
export class TaskReservation {
	readonly workspaces: readonly TaskWorkspace[];
	readonly writable: boolean;
	private remaining: number;
	private released = false;
	private readonly owner: SubagentScheduler;

	constructor(owner: SubagentScheduler, workspaces: readonly TaskWorkspace[], writable: boolean) {
		this.writable = writable;
		this.owner = owner;
		this.workspaces = workspaces;
		this.remaining = workspaces.length;
	}

	completed(): void {
		if (this.released || this.remaining === 0) return;
		this.remaining--;
		this.owner.releaseCount(1);
	}

	release(): void {
		if (this.released) return;
		this.released = true;
		this.owner.releaseCount(this.remaining);
		this.remaining = 0;
		this.owner.releaseReservation(this);
	}
}

class SlotWaiter {
	readonly promise: Promise<void>;
	private resolve!: () => void;
	private reject!: (reason: unknown) => void;
	private readonly owner: SubagentScheduler;
	private readonly signal: AbortSignal | undefined;
	private readonly abort = this.onAbort.bind(this);
	settled = false;

	constructor(owner: SubagentScheduler, signal: AbortSignal | undefined) {
		this.owner = owner;
		this.signal = signal;
		this.promise = new Promise<void>((resolve, reject) => { this.resolve = resolve; this.reject = reject; });
		// Attach only after the owner has enqueued this waiter.
	}

	listen(): void {
		if (this.signal?.aborted) this.onAbort();
		else this.signal?.addEventListener("abort", this.abort, { once: true });
	}

	private onAbort(): void {
		this.owner.removeWaiter(this);
		this.finish(this.signal?.reason ?? new Error("Subagent task cancelled before launch."));
	}

	finish(error?: unknown): void {
		if (this.settled) return;
		this.settled = true;
		this.signal?.removeEventListener("abort", this.abort);
		if (error !== undefined) this.reject(error);
		else this.resolve();
	}
}

/** Session-owned FIFO. All Promises/listeners are per task, never per progress event. */
export class SubagentScheduler {
	readonly limits: SubagentLimits;
	private readonly reservations = new Set<TaskReservation>();
	private readonly waiters: SlotWaiter[] = [];
	private disposed = false;
	private readonly label: string;
	private idle?: Promise<void>;
	private resolveIdle?: () => void;
	active = 0;
	outstanding = 0;
	get reserved(): number { return this.outstanding; }
	highWaterMark = 0;
	queueHighWaterMark = 0;

	constructor(limits: SubagentLimits, label = "Subagent") { this.limits = limits; this.label = label; }
	get queued(): number { return this.waiters.length; }
	get reservationCount(): number { return this.reservations.size; }

	reserve(workspaces: readonly TaskWorkspace[], mode: "parallel" | "chain" = "parallel"): TaskReservation {
		if (this.disposed) throw new Error(`${this.label} scheduler is closed.`);
		const count = workspaces.length;
		const maximum = this.limits.maxTasks;
		if (count < 1) throw new Error("Empty task reservation.");
		if (maximum !== undefined && count > maximum) {
			throw new Error(`${this.label} task limit exceeded: requested ${count}, per-call maximum ${maximum}. Split into batches.`);
		}
		if (maximum !== undefined && this.reserved + count > maximum) {
			throw new Error(`${this.label} capacity exceeded: ${this.reserved} reserved by unfinished calls + ${count} requested; maximum ${maximum}. Wait for a call to finish or submit fewer.`);
		}
		// Chain steps cannot overlap in time; parallel tasks must also be checked
		// against each other before creating any reservation or child record.
		let writable = false;
		for (const workspace of workspaces) if (workspace.allowMutation) { writable = true; break; }
		if (writable && mode === "parallel") {
			for (let left = 0; left < count; left++) {
				for (let right = left + 1; right < count; right++) {
					if (workspacesConflict(workspaces[left], workspaces[right])) {
						throw new Error(`Parallel tasks ${left + 1} and ${right + 1} have overlapping execution scopes with write access. Use chain or readOnly: true for both tasks; a different cwd does not isolate parent-routed tools; no task was started.`);
					}
				}
			}
		}
		for (const reservation of this.reservations) {
			if (!writable && !reservation.writable) continue;
			for (const current of reservation.workspaces) {
				for (const requested of workspaces) {
					if (workspacesConflict(current, requested)) {
						throw new Error("Subagent execution scope is already reserved by overlapping work with write access. Wait or use readOnly for both calls; a different cwd does not isolate parent-routed tools.");
					}
				}
			}
		}
		const reservation = new TaskReservation(this, workspaces, writable);
		this.reservations.add(reservation);
		this.outstanding += count;
		return reservation;
	}

	async run<T>(signal: AbortSignal | undefined, execute: () => Promise<T>): Promise<T> {
		signal?.throwIfAborted();
		if (this.disposed) throw new Error(`${this.label} scheduler is closed.`);
		if (this.active < this.limits.maxConcurrent && this.waiters.length === 0) this.takeSlot();
		else {
			const waiter = new SlotWaiter(this, signal);
			this.waiters.push(waiter);
			this.queueHighWaterMark = Math.max(this.queueHighWaterMark, this.waiters.length);
			waiter.listen();
			await waiter.promise;
		}
		try {
			signal?.throwIfAborted();
			if (this.disposed) throw new Error(`${this.label} scheduler is closed.`);
			return await execute();
		} finally {
			this.active--;
			this.drain();
		}
	}

	private takeSlot(): void {
		this.active++;
		this.highWaterMark = Math.max(this.highWaterMark, this.active);
	}

	private drain(): void {
		while (!this.disposed && this.active < this.limits.maxConcurrent && this.waiters.length > 0) {
			const waiter = this.waiters.shift()!;
			if (waiter.settled) continue;
			this.takeSlot();
			waiter.finish();
		}
		this.settleIdle();
	}

	/** Lifecycle join only; no deferred is created per task or progress event. */
	waitForIdle(): Promise<void> {
		if (this.active === 0 && this.waiters.length === 0) return Promise.resolve();
		return this.idle ??= new Promise<void>(resolve => { this.resolveIdle = resolve; });
	}
	private settleIdle(): void {
		if (this.active !== 0 || this.waiters.length !== 0) return;
		this.resolveIdle?.(); this.resolveIdle = undefined; this.idle = undefined;
	}

	removeWaiter(waiter: SlotWaiter): void {
		const index = this.waiters.indexOf(waiter);
		if (index !== -1) this.waiters.splice(index, 1);
		this.settleIdle();
	}
	releaseCount(count: number): void { this.outstanding -= count; }
	releaseReservation(reservation: TaskReservation): void {
		this.reservations.delete(reservation);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const waiter of this.waiters) waiter.finish(new Error(`${this.label} session ended before launch.`));
		this.waiters.length = 0;
		for (const reservation of this.reservations) reservation.release();
		this.settleIdle();
	}
}
