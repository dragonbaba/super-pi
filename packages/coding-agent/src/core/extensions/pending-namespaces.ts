import type { PendingNamespace, ToolNamespace } from "./types.ts";

function ignoreUnobservedFailure(): void {
	// Discovery is optional. Readers of the original promise still receive the failure.
}

interface PendingState {
	entries: Map<string, Registration>;
	view: PendingNamespace;
	resolve: () => void;
	reject: (error: unknown) => void;
	signal?: AbortSignal;
	waiters?: Set<() => void>;
}

export interface PendingToolGroup {
	readonly name: string;
	readonly registration: PendingRegistration;
}

interface PendingRegistration {
	readonly owner: symbol;
	wait(signal: AbortSignal, timeoutMs: number): Promise<void>;
}

/** A source may outlive its extension. Leave its callbacks with no reference to the registry or descriptor. */
class Registration implements PendingRegistration {
	private succeeded = false;
	readonly owner: symbol;
	state?: PendingState;

	constructor(owner: symbol) {
		this.owner = owner;
	}

	private release(): PendingState | undefined {
		const state = this.state;
		if (!state) return;
		this.state = undefined;
		state.signal?.removeEventListener("abort", this.onAbort);
		state.entries.delete(state.view.namespace.name);
		if (state.waiters) for (const wake of state.waiters) wake();
		return state;
	}

	/** Unlike racing ready, a cancelled or timed out lookup detaches from even a never-settling source. */
	async wait(signal: AbortSignal, timeoutMs: number): Promise<void> {
		signal.throwIfAborted();
		const state = this.state;
		if (state) {
			const waiters = state.waiters ??= new Set();
			let wake!: () => void;
			const done = new Promise<void>(resolve => { wake = resolve; });
			waiters.add(wake);
			signal.addEventListener("abort", wake, { once: true });
			const timer = setTimeout(wake, timeoutMs);
			try { await done; }
			finally {
				clearTimeout(timer);
				signal.removeEventListener("abort", wake);
				waiters.delete(wake);
			}
			signal.throwIfAborted();
			if (this.state) throw new Error("[TOOL_NAMESPACE_TIMEOUT] Still connecting. No tool was called.");
		}
		if (!this.succeeded) throw new Error("[TOOL_NAMESPACE_FAILED] Discovery failed or was replaced. Check the current catalog.");
	}

	readonly succeed = (): void => { if (this.state) { this.succeeded = true; this.release()?.resolve(); } };
	readonly fail = (error: unknown): void => { this.release()?.reject(error); };
	readonly onAbort = (): void => { this.fail(this.state?.signal?.reason); };
}

function snapshot(namespace: ToolNamespace): ToolNamespace {
	const { name, aliases, description, instructions } = namespace;
	if (typeof name !== "string" || !name.trim()) throw new TypeError("A pending namespace requires a non-empty name");
	if (aliases !== undefined) {
		if (!Array.isArray(aliases)) throw new TypeError("Expected an array of namespace aliases");
		for (const alias of aliases) {
			if (typeof alias !== "string" || !alias.trim()) throw new TypeError("Namespace aliases must be non-empty strings");
		}
	}
	if ((description !== undefined && typeof description !== "string") ||
		(instructions !== undefined && typeof instructions !== "string")) throw new TypeError("Invalid namespace description or instructions");
	return Object.freeze({ name, ...(aliases && { aliases: Object.freeze([...aliases]) }),
		...(description !== undefined && { description }), ...(instructions !== undefined && { instructions }) });
}

/** One active declaration per canonical name in this extension runtime. No completed history. */
export class PendingNamespaces {
	private readonly entries = new Map<string, Registration>();

	register(owner: symbol, namespace: ToolNamespace, source: Promise<unknown>, signal?: AbortSignal): void {
		if (!source || typeof source.then !== "function") throw new TypeError("A pending namespace requires a readiness promise");
		const pending = new Registration(owner);
		// A rejected declaration can also have an already failing discovery operation.
		void Promise.resolve(source).then(pending.succeed, pending.fail);
		const descriptor = snapshot(namespace);
		if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError("Expected an AbortSignal");
		const previous = this.entries.get(descriptor.name);
		if (previous && previous.owner !== owner) throw new Error("Pending namespace already belongs to another extension");
		let resolve!: () => void;
		let reject!: (error: unknown) => void;
		const ready = new Promise<void>((yes, no) => {
			resolve = yes;
			reject = no;
		});
		pending.state = { entries: this.entries, view: Object.freeze({ namespace: descriptor, ready }), resolve, reject, signal };
		void ready.catch(ignoreUnobservedFailure);
		previous?.fail(new DOMException("Namespace registration replaced", "AbortError"));
		this.entries.set(descriptor.name, pending);
		if (signal?.aborted) pending.onAbort();
		else signal?.addEventListener("abort", pending.onAbort, { once: true });
	}

	groups(): PendingToolGroup[] | undefined {
		if (!this.entries.size) return undefined;
		const groups: PendingToolGroup[] = [];
		for (const [name, registration] of this.entries) groups.push({ name, registration });
		return groups;
	}

	list(): PendingNamespace[] {
		const result: PendingNamespace[] = [];
		for (const registration of this.entries.values()) result.push(registration.state!.view);
		return result;
	}

	cancel(owner?: symbol): void {
		for (const registration of this.entries.values()) {
			if (owner === undefined || registration.owner === owner) {
				registration.fail(new DOMException("Namespace owner invalidated", "AbortError"));
			}
		}
	}
}
