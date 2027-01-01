import { HARD_MAX_TASKS } from "../tasks/assignment-limits.ts";
import type { TaskObservation } from "../tasks/task-history.ts";
import { BOARD_RECORDS, Pending } from "./protocol.ts";

export type WakeKind = "context_limit" | "barrier" | "escalation" | "quiet" | "route" | "observation";
/** Captured at task admission. Session and branch lifetime are owned by the shell manager and host signal. */
export interface ShellOrigin {
	readonly gate: WakeGate;
	readonly authority: AbortSignal;
	readonly taskId: string;
	readonly taskRevision: number;
	readonly epoch: number;
}
interface ShellWake {
	readonly kind: "shell";
	readonly id: string;
	readonly version: number;
	readonly callId: string;
	readonly branchId?: string | null;
	readonly taskId: string;
	readonly taskRevision: number;
	readonly epoch: number;
	readonly state: TaskObservation["state"];
	readonly exitCode?: number | null;
	readonly outputComplete?: boolean | "unknown";
	readonly cleanup?: string;
}
export type Wake = ShellWake | { readonly kind: WakeKind | "shell_history"; readonly id: string; readonly version: number };
export type Deliver = (items: readonly Wake[], signal: AbortSignal) => Promise<boolean>;

function wakeKey(kind: Wake["kind"], id: string): string {
	if (kind !== "quiet") return kind + "/" + id;
	// A recovered request must not withdraw another slow member or a real quiet handoff.
	return id.startsWith("slow/") || id.startsWith("interrupted/") ? id : kind;
}

/** A single owner delivers at most one private summary at a time. No timer or model call. */
export class WakeGate {
	private readonly pending = new Map<string, Wake>();
	private readonly deliver?: Deliver;
	private onHandoff?: (name: string) => void;
	private scheduled = false;
	private busy = false;
	private paused = false;
	private stopped = false;
	private inFlight?: Promise<void>;
	private current?: AbortController;
	private seq = 0;
	private delivered = 0;
	private escalations = 0;
	private reserved = 0;
	private shellTask?: string;
	private shellAuthority?: AbortSignal;
	private readonly revokeShells = () => this.resetShells();
	private runningShells = 0;
	// Switching tasks retires notifications, but stop must still join the previous task's cleanup.
	private outstandingShells = 0;
	private shellsDrained?: Pending<void>;
	private deliveringShell = false;
	private deliveringThrough = 0;
	private shellKeys?: Set<string>;
	readonly shellExpiry = new WeakRef(this);
	constructor(deliver?: Deliver, onHandoff?: (name: string) => void) {
		this.deliver = deliver;
		this.onHandoff = onHandoff;
	}
	retireMember(id: string, group?: string): void {
		this.pending.delete("route/" + id);
		if (group) this.pending.delete("barrier/" + group);
	}
	withdrawObservation(id: string): void {
		const key = wakeKey("observation", id);
		const item = this.pending.get(key);
		if (!item) return;
		this.pending.delete(key);
		if (item.version <= this.deliveringThrough) this.current?.abort();
	}
	withdrawHandoff(name: string): void { this.pending.delete("context_limit/" + name); }
	withdrawSlow(id: string): void { this.pending.delete("slow/" + id); }
	withdrawInterruption(id: string): void { this.pending.delete("interrupted/" + id); }
	withdrawEscalation(id: string): void {
		const key = wakeKey("escalation", id);
		const item = this.pending.get(key);
		if (!item) return;
		this.pending.delete(key);
		this.escalations--;
		if (item.version <= this.deliveringThrough) this.current?.abort();
	}
	get hasActiveShells(): boolean { return this.runningShells > 0; }
	beginShell(authority: AbortSignal, taskId: string, taskRevision: number, epoch: number): ShellOrigin {
		// The manager rotates authority on tree, session and permission changes, including
		// after a command has settled but its private notification is still queued.
		if (!this.stopped && !authority.aborted) {
			if (authority !== this.shellAuthority) {
				this.resetShells();
				this.shellAuthority = authority;
				authority.addEventListener("abort", this.revokeShells);
			}
			this.shellTask = taskId;
			this.runningShells++;
		}
		this.outstandingShells++;
		return { gate: this, authority, taskId, taskRevision, epoch };
	}
	endShell(origin: ShellOrigin): void {
		if (origin.authority === this.shellAuthority && origin.taskId === this.shellTask) this.runningShells--;
		if (--this.outstandingShells === 0) {
			this.shellsDrained?.resolve();
			this.shellsDrained = undefined;
		}
	}
	/** Called on actual history eviction, even if the replacing task belongs elsewhere. */
	expireTask(id: string): void {
		this.expireShellKey(wakeKey("shell", id));
	}
	private expireShellKey(key: string): void {
		if (!this.shellKeys?.delete(key)) return;
		const item = this.pending.get(key)!;
		this.pending.delete(key);
		this.pending.set("shell_history/expired", Object.freeze({ kind: "shell_history", id: "expired", version: ++this.seq }));
		if (item.version <= this.deliveringThrough) this.current?.abort();
		this.schedule();
	}
	/** Store only terminal identity and status. The task manager retains the actual report. */
	shellCompleted(origin: ShellOrigin, task: TaskObservation, callId: string): void {
		if (this.stopped || origin.authority !== this.shellAuthority || origin.taskId !== this.shellTask) return;
		const key = wakeKey("shell", task.id);
		if (this.pending.has(key)) return;
		const keys = this.shellKeys ??= new Set<string>();
		// Fallback for external completion producers without a history owner.
		if (keys.size >= HARD_MAX_TASKS) this.expireShellKey(keys.values().next().value!);
		keys.add(key);
		this.pending.set(key, Object.freeze({ kind: "shell", id: task.id, version: ++this.seq,
			callId, branchId: task.branchId, taskId: origin.taskId, taskRevision: origin.taskRevision,
			epoch: origin.epoch, state: task.state, exitCode: task.shellExecution?.exitCode,
			outputComplete: task.shellExecution?.output.complete, cleanup: task.shellExecution?.output.cleanup }));
		this.schedule();
	}
	resetShells(): void {
		this.shellAuthority?.removeEventListener("abort", this.revokeShells);
		this.shellAuthority = undefined;
		this.shellTask = undefined;
		this.runningShells = 0;
		if (!this.shellKeys) return;
		if (this.deliveringShell) this.current?.abort();
		for (const key of this.shellKeys) this.pending.delete(key);
		this.pending.delete("shell_history/expired");
		this.shellKeys = undefined;
	}
	get watermark(): number { return this.delivered; }
	get hasPending(): boolean { return this.pending.size > 0; }
	get canWake(): boolean { return !!this.deliver && !this.paused && !this.stopped; }
	get readyForTurn(): boolean { return this.busy && !this.paused && !this.stopped && !this.inFlight && this.pending.size > 0; }
	snapshot(): readonly Wake[] { return Array.from(this.pending.values()); }
	assertEscalationCapacity(): void {
		// Barriers, route failures and quiet have separate, team-bounded keys.
		if (this.escalations + this.reserved >= BOARD_RECORDS) throw Error("Coordinator inbox is full");
	}
	reserveEscalation(): void { this.assertEscalationCapacity(); this.reserved++; }
	releaseEscalation(): void { if (!this.stopped) this.reserved--; }
	raise(kind: WakeKind, id: string): void {
		if (this.stopped) return;
		const key = wakeKey(kind, id);
		if (this.pending.get(key)?.id === id) return;
		if (kind === "escalation") {
			this.assertEscalationCapacity();
			this.escalations++;
		}
		this.pending.set(key, Object.freeze({ kind, id, version: ++this.seq }));
		this.schedule();
	}
	setBusy(value: boolean): void { this.busy = value; this.schedule(); }
	pause(): void { this.paused = true; this.current?.abort(); }
	resume(): void { this.paused = false; this.schedule(); }
	private schedule(): void {
		if (!this.deliver || this.stopped || this.paused || this.busy || this.scheduled || this.inFlight || !this.pending.size) return;
		this.scheduled = true;
		queueMicrotask(this.dispatch);
	}
	private readonly dispatch = (): void => {
		this.scheduled = false;
		if (!this.deliver || this.stopped || this.paused || this.busy || this.inFlight || !this.pending.size) return;
		const controller = this.current = new AbortController();
		// Publish ownership before the callback can synchronously re-enter.
		this.inFlight = Promise.resolve().then(async () => {
			let accepted = false;
			try {
				if (controller.signal.aborted || this.busy || !this.pending.size) return;
				const items = this.snapshot();
				this.deliveringThrough = this.seq;
				this.deliveringShell = !!this.shellKeys?.size || this.pending.has("shell_history/expired");
				accepted = await this.deliver!(items, controller.signal);
				// A pause after synchronous admission cannot undo it. Keep only unaccepted or newer events.
				if (accepted) this.acknowledge(items);
			} catch { /* Keep items for an explicit retry. */ }
			finally {
				this.deliveringThrough = 0;
				this.deliveringShell = false;
				this.inFlight = undefined;
				this.current = undefined;
				if (accepted || controller.signal.aborted) this.schedule();
			}
		});
	};
	/** Also used when a busy Coordinator accepts a summary at its next request boundary. */
	acknowledge(items: readonly Wake[]): void {
		for (const item of items) {
			const key = wakeKey(item.kind, item.id);
			if (this.pending.get(key) !== item) continue;
			this.pending.delete(key);
			if (item.kind === "shell") this.shellKeys?.delete(key);
			if (item.kind === "escalation") this.escalations--;
			this.delivered = Math.max(this.delivered, item.version);
			if (item.kind === "context_limit") this.onHandoff?.(item.id);
		}
	}
	revoke(): void {
		this.stopped = true;
		this.pause();
		this.resetShells();
		this.pending.clear();
		this.onHandoff = undefined;
		this.escalations = 0;
		this.reserved = 0;
	}
	async drain(): Promise<void> {
		if (this.stopped && this.outstandingShells) await (this.shellsDrained ??= new Pending<void>()).promise;
		await this.inFlight;
	}
}
