import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@super-pi/ai";

/** Count in-flight store operations without keeping credentials or a list of past runtimes. */
export class CredentialWriteBarrier {
	private pending = 0;
	private waiting?: Promise<void>;
	private release?: () => void;

	begin(): void {
		this.pending++;
	}

	end(): void {
		if (--this.pending !== 0) return;
		this.release?.();
		this.release = undefined;
		this.waiting = undefined;
	}

	settled(): Promise<void> {
		if (!this.pending) return Promise.resolve();
		return this.waiting ??= new Promise<void>((resolve) => { this.release = resolve; });
	}
}

/** Async credential store overlay for non-persistent runtime API keys. */
export class RuntimeCredentials implements CredentialStore {
	private readonly writes = new CredentialWriteBarrier();
	private readonly store: CredentialStore;
	private readonly overrides = new Map<string, string>();

	constructor(store: CredentialStore) {
		this.store = store;
	}

	setRuntimeApiKey(providerId: string, apiKey: string): void {
		this.overrides.set(providerId, apiKey);
	}

	removeRuntimeApiKey(providerId: string): void {
		this.overrides.delete(providerId);
	}

	hasRuntimeApiKey(providerId: string): boolean {
		return this.overrides.has(providerId);
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const override = this.overrides.get(providerId);
		return override ? { type: "api_key", key: override } : this.store.read(providerId, options);
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		const entries = new Map((await this.store.list(options)).map((entry) => [entry.providerId, entry]));
		options?.signal?.throwIfAborted();
		for (const providerId of this.overrides.keys()) {
			entries.set(providerId, { providerId, type: "api_key" });
		}
		return [...entries.values()];
	}

	settled(): Promise<void> {
		return this.writes.settled();
	}

	async modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		this.writes.begin();
		try {
			return await this.store.modify(providerId, fn, options);
		} finally {
			this.writes.end();
		}
	}

	async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		options?.signal?.throwIfAborted();
		this.writes.begin();
		try {
			await this.store.delete(providerId, options);
			this.overrides.delete(providerId);
		} finally {
			this.writes.end();
		}
	}
}
