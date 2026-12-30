import { BOARD_RECORDS } from "./protocol.ts";

export type WakeKind = "context_limit" | "barrier" | "escalation" | "quiet" | "route";
export interface Wake { readonly kind: WakeKind; readonly id: string; readonly version: number }
export type Deliver = (items: readonly Wake[], signal: AbortSignal) => Promise<boolean>;

function wakeKey(kind: WakeKind, id: string): string {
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
	constructor(deliver?: Deliver, onHandoff?: (name: string) => void) {
		this.deliver = deliver;
		this.onHandoff = onHandoff;
	}
	retireMember(id: string, group?: string): void {
		this.pending.delete("route/" + id);
		if (group) this.pending.delete("barrier/" + group);
	}
	withdrawHandoff(name: string): void { this.pending.delete("context_limit/" + name); }
	withdrawSlow(id: string): void { this.pending.delete("slow/" + id); }
	withdrawInterruption(id: string): void { this.pending.delete("interrupted/" + id); }
	withdrawEscalation(id: string): void {
		if (this.pending.delete("escalation/" + id)) this.escalations--;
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
				accepted = await this.deliver!(items, controller.signal);
				if (accepted && !controller.signal.aborted) this.acknowledge(items);
			} catch { /* Keep items for an explicit retry. */ }
			finally {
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
			if (item.kind === "escalation") this.escalations--;
			this.delivered = Math.max(this.delivered, item.version);
			if (item.kind === "context_limit") this.onHandoff?.(item.id);
		}
	}
	revoke(): void {
		this.stopped = true;
		this.pause();
		this.pending.clear();
		this.onHandoff = undefined;
		this.escalations = 0;
		this.reserved = 0;
	}
	async drain(): Promise<void> { await this.inFlight; }
}
