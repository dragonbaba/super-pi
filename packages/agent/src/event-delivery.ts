export type EventDelivery = "critical" | "latest";

export interface EventDeliveryScheduler {
	now(): number;
	schedule(callback: () => void, delayMs: number): unknown;
	scheduleWithContext?(
		callback: (context: unknown, generation: number) => void,
		delayMs: number,
		context: unknown,
		generation: number,
	): unknown;
	cancel(handle: unknown): void;
}

export interface EventSubscriptionOptions<E> {
	delivery?: EventDelivery;
	minIntervalMs?: number;
	filter?: (event: E) => boolean;
}

export type EventDeliveryDiagnostic =
	| { type: "observer-error"; error: unknown }
	| { type: "observer-slow"; durationMs: number };

export interface EventDeliveryStats {
	received: number;
	coalesced: number;
	delivered: number;
	pendingKeys: number;
	maxPendingKeys: number;
	observerErrors: number;
	slowObservers: number;
}

export interface EventDeliveryDispatcherOptions<E> {
	scheduler?: EventDeliveryScheduler;
	defaultMinIntervalMs?: number;
	slowObserverMs?: number;
	snapshotLatest?: (event: E) => E;
	onDiagnostic?: (diagnostic: EventDeliveryDiagnostic) => void;
}

type EventListener<E> = (event: E) => Promise<void> | void;

interface CriticalListener<E> {
	listener: EventListener<E>;
	filter?: (event: E) => boolean;
}

interface ObserverListener<E, K> extends CriticalListener<E> {
	minIntervalMs: number;
	lastDeliveredAt: number;
	seenVersions: Map<K, number>;
}

interface PendingLatest<E> {
	event: E;
	version: number;
	snapshot: E | undefined;
}

function defaultSchedulerNow(): number {
	return performance.now();
}

function defaultSchedulerSchedule(
	callback: () => void,
	delayMs: number,
): unknown {
	return setTimeout(callback, delayMs);
}

function defaultSchedulerScheduleWithContext(
	callback: (context: unknown, generation: number) => void,
	delayMs: number,
	context: unknown,
	generation: number,
): unknown {
	return setTimeout(callback, delayMs, context, generation);
}

function defaultSchedulerCancel(handle: unknown): void {
	clearTimeout(handle as ReturnType<typeof setTimeout>);
}

function identitySnapshot<T>(event: T): T {
	return event;
}

const DEFAULT_SCHEDULER: EventDeliveryScheduler = {
	now: defaultSchedulerNow,
	schedule: defaultSchedulerSchedule,
	scheduleWithContext: defaultSchedulerScheduleWithContext,
	cancel: defaultSchedulerCancel,
};

function finiteNonNegative(name: string, value: number): number {
	if (!Number.isFinite(value) || value < 0) {
		throw new RangeError(`${name} must be a finite non-negative number`);
	}
	return value;
}

/**
 * Delivers compatibility listeners synchronously while keeping display-only
 * observers on a bounded latest-value lane.
 */
export class EventDeliveryDispatcher<E, K> {
	private readonly criticalListeners = new Set<CriticalListener<E>>();
	private readonly observers = new Set<ObserverListener<E, K>>();
	private readonly pendingLatest = new Map<K, PendingLatest<E>>();
	private readonly scheduler: EventDeliveryScheduler;
	private readonly defaultMinIntervalMs: number;
	private readonly slowObserverMs: number;
	private readonly snapshotLatest: (event: E) => E;
	private readonly onDiagnostic?: (diagnostic: EventDeliveryDiagnostic) => void;
	private scheduledHandle: unknown;
	private scheduledDueAt = Number.POSITIVE_INFINITY;
	private scheduledGeneration = 0;
	private activeScheduledGeneration = 0;
	private flushPromise: Promise<void> | undefined;
	private nextVersion = 1;
	private disposed = false;
	private received = 0;
	private coalesced = 0;
	private delivered = 0;
	private maxPendingKeys = 0;
	private observerErrors = 0;
	private slowObservers = 0;
	private static dispatchScheduledFlush(context: unknown, generation: number): void {
		(context as EventDeliveryDispatcher<unknown, unknown>).handleScheduledFlush(generation);
	}
	private static createLegacyScheduledFlush(context: unknown, generation: number): () => void {
		return function legacyScheduledFlush(): void {
			EventDeliveryDispatcher.dispatchScheduledFlush(context, generation);
		};
	}

	private handleScheduledFlush(generation: number): void {
		if (generation !== this.activeScheduledGeneration) return;
		this.activeScheduledGeneration = 0;
		this.scheduledHandle = undefined;
		this.scheduledDueAt = Number.POSITIVE_INFINITY;
		void this.flushAvailable(false, undefined, true);
	}

	constructor(options: EventDeliveryDispatcherOptions<E> = {}) {
		this.scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
		this.defaultMinIntervalMs = finiteNonNegative("defaultMinIntervalMs", options.defaultMinIntervalMs ?? 16);
		this.slowObserverMs = finiteNonNegative("slowObserverMs", options.slowObserverMs ?? 100);
		this.snapshotLatest = options.snapshotLatest ?? identitySnapshot;
		this.onDiagnostic = options.onDiagnostic;
	}

	subscribe(listener: EventListener<E>, options: EventSubscriptionOptions<E> = {}): () => void {
		if (this.disposed) throw new Error("Event delivery dispatcher is disposed");
		if (options.delivery === "latest") {
			const observer: ObserverListener<E, K> = {
				listener,
				filter: options.filter,
				minIntervalMs: finiteNonNegative("minIntervalMs", options.minIntervalMs ?? this.defaultMinIntervalMs),
				lastDeliveredAt: this.scheduler.now(),
				seenVersions: new Map(),
			};
			this.observers.add(observer);
			return () => {
				this.observers.delete(observer);
				observer.seenVersions.clear();
				this.removeFullyDelivered();
				this.cancelScheduledFlush();
				this.scheduleFlush();
			};
		}

		const critical = { listener, filter: options.filter };
		this.criticalListeners.add(critical);
		return () => this.criticalListeners.delete(critical);
	}

	hasAwaitedListeners(event: E): boolean {
		for (const registration of this.criticalListeners) {
			if (this.matchesFilter(registration, event)) return true;
		}
		return false;
	}

	get hasLatestListeners(): boolean {
		return this.observers.size > 0;
	}

	async publishAwaited(event: E): Promise<void> {
		if (this.disposed) return;
		for (const registration of this.criticalListeners) {
			if (!this.matchesFilter(registration, event)) continue;
			await registration.listener(event);
			this.delivered++;
		}
	}

	publishLatest(key: K, event: E): void {
		if (this.disposed || this.observers.size === 0) return;
		this.received++;
		const current = this.pendingLatest.get(key);
		if (current) {
			current.event = event;
			current.version = this.nextVersion++;
			current.snapshot = undefined;
			this.coalesced++;
		} else {
			this.pendingLatest.set(key, { event, version: this.nextVersion++, snapshot: undefined });
			this.maxPendingKeys = Math.max(this.maxPendingKeys, this.pendingLatest.size);
		}
		this.scheduleFlush();
	}

	async publishCritical(event: E, terminal = false): Promise<void> {
		if (this.disposed) return;
		await this.flushAllLatest();
		if (this.disposed) return;
		let failed = false;
		let firstError: unknown;
		if (terminal) {
			// A terminal notification cannot be replayed. Finish later subscriptions
			// in registration order and propagate the first critical error afterwards.
			for (const registration of this.criticalListeners) {
				if (!this.matchesFilter(registration, event)) continue;
				try {
					await registration.listener(event);
					this.delivered++;
				} catch (error) {
					if (!failed) firstError = error;
					failed = true;
				}
			}
		} else await this.publishAwaited(event);
		for (const observer of this.observers) {
			if (!this.matchesFilter(observer, event)) continue;
			await this.deliverObserver(observer, event);
			observer.lastDeliveredAt = this.scheduler.now();
		}
		if (failed) throw firstError;
	}

	async flushLatest(key: K): Promise<void> {
		await this.flushAvailable(true, key);
	}

	async flushAllLatest(): Promise<void> {
		await this.flushAvailable(true);
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.cancelScheduledFlush();
		for (const [key, pending] of this.pendingLatest) this.releaseLatest(key, pending);
		await this.flushPromise;
		this.criticalListeners.clear();
		for (const observer of this.observers) observer.seenVersions.clear();
		this.observers.clear();
	}

	get stats(): EventDeliveryStats {
		return {
			received: this.received,
			coalesced: this.coalesced,
			delivered: this.delivered,
			pendingKeys: this.pendingLatest.size,
			maxPendingKeys: this.maxPendingKeys,
			observerErrors: this.observerErrors,
			slowObservers: this.slowObservers,
		};
	}

	private scheduleFlush(): void {
		if (this.flushPromise || this.pendingLatest.size === 0) return;
		let delayMs = Number.POSITIVE_INFINITY;
		const now = this.scheduler.now();
		for (const observer of this.observers) {
			let hasPending = false;
			for (const [key, pending] of this.pendingLatest) {
				if ((observer.seenVersions.get(key) ?? 0) < pending.version) {
					hasPending = true;
					break;
				}
			}
			if (hasPending) {
				delayMs = Math.min(delayMs, Math.max(0, observer.lastDeliveredAt + observer.minIntervalMs - now));
			}
		}
		if (!Number.isFinite(delayMs)) return;
		const dueAt = now + delayMs;
		if (this.scheduledHandle !== undefined) {
			if (this.scheduledDueAt <= dueAt) return;
			this.cancelScheduledFlush();
		}
		try {
			const generation = ++this.scheduledGeneration;
			this.activeScheduledGeneration = generation;
			this.scheduledDueAt = dueAt;
			const handle = this.scheduler.scheduleWithContext
				? this.scheduler.scheduleWithContext(
					EventDeliveryDispatcher.dispatchScheduledFlush,
					delayMs,
					this,
					generation,
				)
				: this.scheduler.schedule(EventDeliveryDispatcher.createLegacyScheduledFlush(this, generation), delayMs);
			if (this.activeScheduledGeneration === generation) this.scheduledHandle = handle;
		} catch (error) {
			this.activeScheduledGeneration = 0;
			this.scheduledHandle = undefined;
			this.scheduledDueAt = Number.POSITIVE_INFINITY;
			this.reportObserverError(error);
		}
	}

	private cancelScheduledFlush(): void {
		const handle = this.scheduledHandle;
		this.activeScheduledGeneration = 0;
		this.scheduledHandle = undefined;
		this.scheduledDueAt = Number.POSITIVE_INFINITY;
		if (handle !== undefined) this.scheduler.cancel(handle);
	}

	private async flushAvailable(force: boolean, onlyKey?: K, isolateErrors = false): Promise<void> {
		try {
			if (this.disposed || !this.hasPending(onlyKey)) return;
			this.cancelScheduledFlush();
			if (this.flushPromise) {
				await this.flushPromise;
				if (!this.disposed && this.hasPending(onlyKey)) {
					await this.flushAvailable(force, onlyKey, isolateErrors);
				}
				return;
			}

			const flush = this.runFlush(force, onlyKey);
			this.flushPromise = flush;
			try {
				await flush;
			} finally {
				if (this.flushPromise === flush) this.flushPromise = undefined;
			}
			if (!this.disposed) {
				if (force && this.hasPending(onlyKey)) await this.flushAvailable(true, onlyKey, isolateErrors);
				if (this.pendingLatest.size > 0) this.scheduleFlush();
			}
		} catch (error) {
			if (!isolateErrors) throw error;
			this.reportObserverError(error);
		}
	}

	private hasPending(onlyKey?: K): boolean {
		return onlyKey === undefined ? this.pendingLatest.size > 0 : this.pendingLatest.has(onlyKey);
	}

	private async runFlush(force: boolean, onlyKey?: K): Promise<void> {
		const now = this.scheduler.now();
		for (const observer of this.observers) {
			if (!force && now < observer.lastDeliveredAt + observer.minIntervalMs) continue;
			let deliveredAny = false;
			for (const [key, pending] of this.pendingLatest) {
				if (onlyKey !== undefined && key !== onlyKey) continue;
				if ((observer.seenVersions.get(key) ?? 0) >= pending.version) continue;
				const deliveredVersion = pending.version;
				let event: E;
				try {
					event = pending.snapshot ?? (pending.snapshot = this.createLatestSnapshot(pending.event));
				} catch (error) {
					this.reportObserverError(error);
					for (const registeredObserver of this.observers) {
						registeredObserver.seenVersions.set(key, deliveredVersion);
					}
					deliveredAny = true;
					continue;
				}
				if (this.matchesFilter(observer, event)) await this.deliverObserver(observer, event);
				observer.seenVersions.set(key, deliveredVersion);
				deliveredAny = true;
			}
			if (deliveredAny) observer.lastDeliveredAt = this.scheduler.now();
		}
		this.removeFullyDelivered(onlyKey);
	}

	private removeFullyDelivered(onlyKey?: K): void {
		for (const [key, pending] of this.pendingLatest) {
			if (onlyKey !== undefined && key !== onlyKey) continue;
			let deliveredToAll = true;
			for (const observer of this.observers) {
				if ((observer.seenVersions.get(key) ?? 0) < pending.version) {
					deliveredToAll = false;
					break;
				}
			}
			if (!deliveredToAll) continue;
			this.releaseLatest(key, pending);
		}
	}

	private releaseLatest(key: K, pending: PendingLatest<E>): void {
		if (this.pendingLatest.get(key) !== pending) return;
		this.pendingLatest.delete(key);
		for (const observer of this.observers) observer.seenVersions.delete(key);
		try {
			this.onLatestReleased(key, pending.event);
		} catch (error) {
			this.reportObserverError(error);
		}
	}

	protected createLatestSnapshot(event: E): E {
		return this.snapshotLatest(event);
	}

	protected onLatestReleased(_key: K, _event: E): void {}

	protected onObserverError(_error: unknown): void {}

	protected onSlowObserver(_durationMs: number): void {}

	private async deliverObserver(observer: ObserverListener<E, K>, event: E): Promise<void> {
		const startedAt = this.scheduler.now();
		try {
			await observer.listener(event);
			this.delivered++;
		} catch (error) {
			this.observerErrors++;
			this.reportObserverError(error);
		}
		const durationMs = this.scheduler.now() - startedAt;
		if (durationMs >= this.slowObserverMs) {
			this.slowObservers++;
			this.reportSlowObserver(durationMs);
		}
	}

	private matchesFilter(registration: CriticalListener<E>, event: E): boolean {
		if (!registration.filter) return true;
		try {
			return registration.filter(event);
		} catch (error) {
			this.observerErrors++;
			this.reportObserverError(error);
			return false;
		}
	}

	private reportObserverError(error: unknown): void {
		const listener = this.onDiagnostic;
		if (listener) {
			try {
				listener({ type: "observer-error", error });
			} catch {
				// Diagnostics are observational and must never affect event delivery.
			}
		}
		try {
			this.onObserverError(error);
		} catch {
			// Subclass diagnostics are observational and must never affect event delivery.
		}
	}

	private reportSlowObserver(durationMs: number): void {
		const listener = this.onDiagnostic;
		if (listener) {
			try {
				listener({ type: "observer-slow", durationMs });
			} catch {
				// Diagnostics are observational and must never affect event delivery.
			}
		}
		try {
			this.onSlowObserver(durationMs);
		} catch {
			// Subclass diagnostics are observational and must never affect event delivery.
		}
	}
}
