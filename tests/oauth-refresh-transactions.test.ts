import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate as nextTask } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { InMemoryCredentialStore } from "../packages/ai/src/auth/credential-store.ts";
import { resolveProviderAuth } from "../packages/ai/src/auth/resolve.ts";
import type { CredentialStore, OAuthAuth, OAuthCredential } from "../packages/ai/src/auth/types.ts";
import { createModels, type Provider } from "../packages/ai/src/models.ts";
import { AgentSessionRuntime } from "../packages/coding-agent/src/core/agent-session-runtime.ts";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import { RuntimeCredentials } from "../packages/coding-agent/src/core/runtime-credentials.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { AuthStorage } from "../packages/coding-agent/src/core/auth-storage.ts";
import { transactionWriter } from "./helpers/oauth-transaction-process.ts";

const providerId = "refresh-transaction-fixture";
const authContext = { env: async () => undefined, fileExists: async () => false };
const credential = (generation: string, expires = 0): OAuthCredential => ({
	type: "oauth", access: `access-${generation}`, refresh: `refresh-${generation}`, expires,
});
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

async function storage(t: TestContext, kind: string): Promise<CredentialStore> {
	let store: CredentialStore;
	if (kind === "memory") store = new InMemoryCredentialStore();
	else if (kind === "auth-memory") store = AuthStorage.inMemory();
	else {
		const parent = resolve(tmpdir()), root = mkdtempSync(join(parent, "sp-refresh-transaction-"));
		t.after(() => {
			assert.equal(dirname(root), parent);
			rmSync(root, { recursive: true, force: true });
		});
		store = AuthStorage.create(join(root, "auth.json"));
	}
	await store.modify(providerId, async () => credential("old"));
	return store;
}

function fixture(store: CredentialStore, refresh: OAuthAuth["refresh"]) {
	const networkCredentials: string[] = [];
	const provider: Provider = {
		id: providerId, name: "Fixture", getModels: () => [],
		stream: () => { throw new Error("unused"); }, streamSimple: () => { throw new Error("unused"); },
		auth: { oauth: { name: "Fixture", login: async () => credential("login"), refresh,
			toAuth: async (current) => ({ apiKey: current.access }) } },
		refreshModels: async (context) => {
			if (context.allowNetwork) {
				assert.equal(context.signal.aborted, false, "cancelled catalog must not start network work after persistence");
				if (context.credential?.type === "oauth") networkCredentials.push(context.credential.refresh);
			}
		},
	};
	const models = createModels({ credentials: store, authContext });
	models.setProvider(provider);
	return { provider, models, networkCredentials, run: (entry: string, signal: AbortSignal) => entry === "request"
		? resolveProviderAuth(provider, store, authContext, { signal })
		: models.refresh({ signal, allowNetwork: true }) };
}

async function cancelled(pending: Promise<unknown>, entry: string, reason: Error) {
	if (entry === "request") await assert.rejects(pending, (error) => error === reason);
	else assert.equal((await pending as { aborted: boolean }).aborted, true);
}

for (const kind of ["memory", "auth-memory", "file"]) {
	for (const entry of ["request", "catalog"]) {
		for (const phase of ["in flight", "before commit"]) {
			test(`${kind} ${entry}: cancellation ${phase} preserves the rotated credential`, { timeout: 5000 }, async (t) => {
				const store = await storage(t, kind), started = deferred(), finish = deferred();
				const caller = new AbortController(), reason = new Error("fixture caller cancelled");
				let transactionSignal!: AbortSignal;
				const f = fixture(store, async (_current, signal) => {
					transactionSignal = signal;
					started.resolve();
					await finish.promise;
					if (phase === "before commit") caller.abort(reason);
					return credential("rotated", Date.now() + 3_600_000);
				});
				const pending = f.run(entry, caller.signal);
				const observed = cancelled(pending, entry, reason);
				try {
					await started.promise;
					if (phase === "in flight") {
						caller.abort(reason);
						await observed; // Must settle before the server returns the rotated token.
					}
				} finally { finish.resolve(); }
				await observed;
				const saved = await store.modify(providerId, async () => undefined) as OAuthCredential;
				assert.equal(saved.refresh, "refresh-rotated");
				assert.equal(transactionSignal.aborted, false);
				assert.equal(getEventListeners(caller.signal, "abort").length, 0);
				assert.equal(f.networkCredentials.length, 0);
			});
		}

		test(`${kind} ${entry}: cancellation while waiting never starts a refresh`, { timeout: 5000 }, async (t) => {
			const store = await storage(t, kind), locked = deferred(), unlock = deferred();
			const held = store.modify(providerId, async () => { locked.resolve(); await unlock.promise; return undefined; });
			await locked.promise;
			let calls = 0;
			const f = fixture(store, async () => { calls++; return credential("unexpected"); });
			const caller = new AbortController(), reason = new Error("cancel lock wait");
			const pending = f.run(entry, caller.signal), observed = cancelled(pending, entry, reason);
			try { await nextTask(); caller.abort(reason); await observed; }
			finally { unlock.resolve(); await held; }
			await store.modify(providerId, async () => undefined);
			assert.equal(calls, 0);
			assert.equal((await store.read(providerId) as OAuthCredential).refresh, "refresh-old");
			assert.equal(getEventListeners(caller.signal, "abort").length, 0);
		});
	}

	for (const mutation of ["logout", "login"]) {
		test(`${kind}: a cancelled refresh cannot overwrite concurrent ${mutation}`, { timeout: 5000 }, async (t) => {
			const store = await storage(t, kind), started = deferred(), finish = deferred();
			const f = fixture(store, async () => { started.resolve(); await finish.promise; return credential("rotated", Date.now() + 3_600_000); });
			const caller = new AbortController(), reason = new Error("cancel refresh");
			const pending = f.run("request", caller.signal), observed = cancelled(pending, "request", reason);
			let write: Promise<unknown> | undefined;
			try {
				await started.promise; caller.abort(reason); await observed;
				write = mutation === "logout" ? store.delete(providerId) : store.modify(providerId, async () => credential("login"));
			} finally { finish.resolve(); }
			await write;
			const saved = await store.read(providerId) as OAuthCredential | undefined;
			assert.equal(saved?.refresh, mutation === "logout" ? undefined : "refresh-login");
		});
	}
}

for (const entry of ["request", "catalog"]) {
	test(`${entry}: refresh deadline releases the lock even if the provider ignores abort`, { timeout: 5000 }, async (t) => {
		const store = await storage(t, "memory"), started = deferred(), finish = deferred();
		let transactionSignal!: AbortSignal;
		const f = fixture(store, async (_current, signal) => {
			transactionSignal = signal; started.resolve(); await finish.promise; return credential("late");
		});
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const caller = new AbortController();
		const pending = f.run(entry, caller.signal);
		const observed = entry === "request" ? assert.rejects(pending, /timed out|timeout/i) : pending;
		try {
			await started.promise;
			t.mock.timers.tick(15_000);
			await observed;
			assert.equal(transactionSignal.aborted, true);
			await store.modify(providerId, async () => credential("replacement"));
		} finally { finish.resolve(); }
		await nextTask();
		assert.equal((await store.read(providerId) as OAuthCredential).refresh, "refresh-replacement");
		assert.equal(getEventListeners(caller.signal, "abort").length, 0);
	});
}

for (const method of ["checkAuth", "getAvailable"] as const) {
	test(method + " uses one credential snapshot even when a login completes during the read", async () => {
		const store = new InMemoryCredentialStore();
		const read = store.read.bind(store);
		let reads = 0, rotations = 0, resolutions = 0;
		store.read = async (id, options) => {
			const snapshot = await read(id, options);
			if (++reads === 1) await store.modify(id, async () => credential("new-login"));
			return snapshot;
		};
		const { models } = fixture(store, async () => {
			rotations++;
			return credential("rotated", Date.now() + 3_600_000);
		});
		const provider = models.getProvider(providerId)!;
		models.setProvider({ ...provider, auth: { ...provider.auth, apiKey: {
			name: "fixture",
			async resolve({ credential }) {
				resolutions++;
				assert.equal(credential, undefined);
				return { source: "ambient", auth: { apiKey: "fixture" } };
			},
		} } });
		const result = await models[method](providerId);
		assert.deepEqual({ reads, rotations, resolutions }, { reads: 1, rotations: 0, resolutions: 1 });
		if (method === "checkAuth") assert.deepEqual(result, { type: "api_key", source: "ambient" });
		assert.deepEqual(await models.checkAuth(providerId), { type: "oauth", source: "OAuth" });
		assert.equal(reads, 2);
		assert.equal(rotations, 0);
		await models.getAuth(providerId);
		assert.equal(rotations, 1, "only a real request may rotate");
	});
}

test("the API key fallback preserves stored values, errors and cancellation after reading", async () => {
	const store = new InMemoryCredentialStore();
	await store.modify(providerId, async () => ({ type: "api_key", key: "fixture" }));
	const { models } = fixture(store, async () => { throw new Error("unexpected refresh"); });
	const controller = new AbortController();
	let attempts = 0;
	const provider = models.getProvider(providerId)!;
	models.setProvider({ ...provider, auth: { apiKey: {
		name: "fixture",
		async resolve({ credential, signal }) {
			attempts++;
			assert.equal(credential?.key, "fixture");
			assert.equal(signal.aborted, false);
			throw new Error("fixture unavailable");
		},
	} } });
	await assert.rejects(models.checkAuth(providerId), { code: "auth", message: /fixture unavailable/ });
	const read = store.read.bind(store);
	store.read = async (id, options) => {
		const snapshot = await read(id, options);
		controller.abort(new Error("fixture cancelled"));
		return snapshot;
	};
	await assert.rejects(models.getAvailable(providerId, { signal: controller.signal }), /fixture cancelled/);
	await nextTask();
	assert.equal(attempts, 1);
});

test("superseding a catalog refresh reuses the committed rotation and suppresses the old network phase", { timeout: 5000 }, async (t) => {
	const store = await storage(t, "memory"), started = deferred(), finish = deferred();
	let refreshes = 0;
	const f = fixture(store, async () => {
		refreshes++; started.resolve(); await finish.promise;
		return credential("rotated", Date.now() + 3_600_000);
	});
	const first = f.models.refresh({ allowNetwork: true });
	await started.promise;
	const second = f.models.refresh({ allowNetwork: true });
	try { await first; } finally { finish.resolve(); }
	assert.equal((await second).errors.size, 0);
	assert.equal(refreshes, 1);
	assert.deepEqual(f.networkCredentials, ["refresh-rotated"]);
});

for (const action of ["login", "logout"]) {
	test(`a second process ${action} sees the cancelled request's committed rotation`, { timeout: 10000 }, async (t) => {
		const parent = resolve(tmpdir()), root = mkdtempSync(join(parent, "sp-refresh-process-"));
		let writer: ReturnType<typeof transactionWriter> | undefined;
		t.after(async () => {
			try { await writer?.stop(); }
			finally { assert.equal(dirname(root), parent); rmSync(root, { recursive: true, force: true }); }
		});
		const path = join(root, "auth.json"), store = AuthStorage.create(path);
		const started = deferred(), finish = deferred();
		await store.modify(providerId, async () => credential("old"));
		const f = fixture(store, async () => { started.resolve(); await finish.promise; return credential("rotated", Date.now() + 3_600_000); });
		const caller = new AbortController(), reason = new Error("cancel parent wait");
		const observed = cancelled(f.run("request", caller.signal), "request", reason);
		try {
			await started.promise;
			caller.abort(reason); await observed;
			writer = transactionWriter(t, path, providerId, action);
			await writer.waiting;
		} finally { finish.resolve(); }
		assert.equal(await writer!.done(), "refresh-rotated");
		const saved = JSON.parse(readFileSync(path, "utf8"))[providerId];
		assert.equal(saved?.refresh, action === "login" ? "refresh-login" : undefined);
	});
}

for (const mode of ["counts", "gc"]) {
	test(`OAuth transaction ${mode} gate`, () => {
		const result = spawnSync(process.execPath, ["--expose-gc", "--experimental-strip-types",
			fileURLToPath(new URL("../scripts/bench/oauth-refresh-transactions.ts", import.meta.url)), mode], {
			encoding: "utf8", windowsHide: true, timeout: 10000,
		});
		assert.equal(result.status, 0, result.stderr || String(result.error));
		const report = JSON.parse(result.stdout.trim());
		assert.equal(report.mode, mode);
		if (mode === "gc") { assert.equal(report.weakRefs, 8); assert.equal(report.retained, 0); }
		else { assert.equal(report.promises, 120_000); assert.equal(report.controllers, 0); assert.equal(report.timers, 0); }
	});
}

for (const outcome of ["success", "failure"]) {
	test(`completed refresh ${outcome} clears its deadline and signal listeners`, async (t) => {
		const store = await storage(t, "memory");
		let signal!: AbortSignal;
		const caller = new AbortController();
		const f = fixture(store, async (_current, transactionSignal) => {
			signal = transactionSignal;
			if (outcome === "failure") throw new Error("fixture declined");
			return credential("rotated", Date.now() + 3_600_000);
		});
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const pending = f.run("request", caller.signal);
		if (outcome === "failure") await assert.rejects(pending, /fixture declined/);
		else await pending;
		t.mock.timers.tick(15_000);
		assert.equal(signal.aborted, false, "a completed transaction must not retain its deadline");
		assert.equal(getEventListeners(signal, "abort").length, 0);
		assert.equal(getEventListeners(caller.signal, "abort").length, 0);
	});
}

async function runtimeFor(store: CredentialStore, provider: Provider) {
	const runtime = await ModelRuntime.create({ credentials: store, modelsPath: null, refreshOnCreate: false });
	runtime.registerNativeProvider(provider);
	await runtime.refresh({ allowNetwork: false });
	return runtime;
}

function sessionHost(initial: ModelRuntime, next: ModelRuntime, cancel = false, borrowed = false) {
	const session = (sessionManager: SessionManager) => ({
		sessionManager, abort: async () => {}, dispose: () => {},
		extensionRunner: { hasHandlers: () => false, disposeExecutionBoundary: async () => {}, disposeProviderOwners: async () => {} },
	});
	const services = (modelRuntime: ModelRuntime) => ({ cwd: tmpdir(), agentDir: tmpdir(), modelRuntime, borrowedModelRuntime: borrowed });
	const host = new AgentSessionRuntime(session(SessionManager.inMemory(tmpdir())) as never, services(initial) as never,
		async ({ sessionManager }) => {
			if (cancel) host.cancelPendingReplacements();
			return { session: session(sessionManager), services: services(next), diagnostics: [] } as never;
		});
	return host;
}

test("a stalled borrowed credential store fails shutdown without cancelling the write", { timeout: 5000 }, async t => {
	const entered = deferred(), finish = deferred();
	const borrowed = { settleCredentialWrites() { entered.resolve(); return finish.promise; } } as ModelRuntime;
	const host = sessionHost(borrowed, borrowed, false, true);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const done = host.dispose();
	try {
		await entered.promise;
		t.mock.timers.tick(30_000);
		await assert.rejects(done, /credential writes.*30000ms/i);
		assert.equal(host.dispose(), done);
	} finally { finish.resolve(); }
});

for (const owner of ["current", "retired", "discarded", "reused", "borrowed"]) {
	test(`session host waits for ${owner} credential writes on quit without delaying replacement`, { timeout: 8000 }, async (t) => {
		const store = await storage(t, "file"), started = deferred(), finish = deferred();
		let rotations = 0;
		const f = fixture(store, async () => {
			rotations++;
			started.resolve();
			await finish.promise;
			return credential("next", Date.now() + 3_600_000);
		});
		const pending = await runtimeFor(store, f.provider);
		const other = await runtimeFor(new InMemoryCredentialStore(), f.provider);
		const host = owner === "discarded" ? sessionHost(other, pending, true)
			: sessionHost(pending, owner === "reused" ? pending : other, false, owner === "borrowed");
		const caller = new AbortController(), reason = new Error("close view");
		const observation = cancelled(pending.getAuth(providerId, { signal: caller.signal }), "request", reason);
		let done = false;
		try {
			await started.promise;
			caller.abort(reason);
			await observation;
			if (owner !== "current") assert.equal((await host.newSession()).cancelled, owner === "discarded");
			if (host.services.modelRuntime === other) assert.equal(await other.getAuth(providerId), undefined);
			else assert.equal((await pending.refresh({ allowNetwork: false, providers: [] })).aborted, false);
			const closing = host.dispose().then(() => { done = true; });
			await nextTask();
			assert.equal(done, false, "host returned before the credential write");
			finish.resolve();
			await closing;
			assert.equal((await store.read(providerId) as OAuthCredential).refresh, "refresh-next");
			const fresh = await runtimeFor(store, f.provider);
			assert.equal((await fresh.getAuth(providerId))?.auth.apiKey, "access-next");
			assert.equal(rotations, 1);
			if (owner === "borrowed") assert.equal((await pending.getAuth(providerId))?.auth.apiKey, "access-next");
			else await assert.rejects(pending.getAuth(providerId), { name: "AbortError" });
		} finally {
			finish.resolve();
			await host.dispose();
			await store.modify(providerId, async () => undefined);
		}
	});
}

test("session host cancels an outgoing catalog but joins its rotation even on shutdown error", { timeout: 8000 }, async (t) => {
	const store = await storage(t, "memory"), started = deferred(), finish = deferred();
	const f = fixture(store, async () => {
		started.resolve();
		await finish.promise;
		return credential("saved", Date.now() + 3_600_000);
	});
	const old = await runtimeFor(store, f.provider);
	const next = await runtimeFor(new InMemoryCredentialStore(), f.provider);
	const host = sessionHost(old, next);
	const refresh = () => old.refresh({ providers: [providerId], allowNetwork: true });
	const catalog = refresh();
	const failure = new Error("fixture shutdown");
	try {
		await started.promise;
		await host.newSession();
		assert.equal((await catalog).aborted, true);
		assert.equal((await refresh()).aborted, true);
		await assert.rejects(old.logout(providerId), { name: "AbortError" });
		host.setBeforeSessionInvalidate(() => { throw failure; });
		let done = false;
		const close = assert.rejects(host.dispose(), error => error === failure).then(() => { done = true; });
		await nextTask();
		assert.equal(done, false);
		finish.resolve();
		await close;
		assert.equal((await store.read(providerId) as OAuthCredential).refresh, "refresh-saved");
		assert.deepEqual(f.networkCredentials, []);
	} finally {
		finish.resolve();
		await host.dispose().catch(() => {});
	}
});

test("credential barrier joins concurrent changes, releases failures and accepts another write", async () => {
	const finish = deferred(), fail = deferred(), failure = new Error("fixture failure");
	const store = new InMemoryCredentialStore();
	store.delete = async () => { await fail.promise; throw failure; };
	const overlay = new RuntimeCredentials(store);
	const write = overlay.modify(providerId, async () => { await finish.promise; return credential("first"); });
	const deletion = assert.rejects(overlay.delete("second"), error => error === failure);
	const waiting = overlay.settled();
	assert.equal(overlay.settled(), waiting);
	let done = false;
	const joined = waiting.then(() => { done = true; });
	fail.resolve();
	await deletion;
	await nextTask();
	assert.equal(done, false);
	finish.resolve();
	await joined;
	await write;
	const following = overlay.modify(providerId, async () => credential("following"));
	assert.notEqual(overlay.settled(), waiting);
	await overlay.settled();
	assert.equal((await following as OAuthCredential).refresh, "refresh-following");
});
