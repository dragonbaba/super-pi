import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test, { type TestContext } from "node:test";
import { createEventBus } from "../packages/coding-agent/src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../packages/coding-agent/src/core/extensions/loader.ts";
import type { ExtensionAPI, PendingNamespace } from "../packages/coding-agent/src/index.ts";

function deferred() {
	let finish!: (value?: unknown) => void, fail!: (reason: unknown) => void;
	const promise = new Promise<unknown>((resolve, reject) => { finish = resolve; fail = reject; });
	return { promise, finish, fail };
}

async function fixture(t: TestContext) {
	const runtime = createExtensionRuntime(), bus = createEventBus();
	t.after(() => runtime.invalidate());
	const load = async () => {
		let owner!: ExtensionAPI;
		await loadExtensionFromFactory(pi => { owner = pi; }, process.cwd(), bus, runtime);
		return owner;
	};
	return { runtime, bus, pi: await load(), other: await load() };
}

test("pending namespace snapshots own their names and expose readiness without registering a tool", async t => {
	const { pi, other } = await fixture(t);
	const ready = deferred(), controller = new AbortController();
	const namespace = { name: "mcp__docs", aliases: ["docs"], description: "list", instructions: "detail" };
	pi.registerPendingNamespace(namespace, ready.promise, { signal: controller.signal });
	const entries = other.getPendingNamespaces();
	assert.equal(entries.length, 1);
	const item = entries.pop()!;
	namespace.name = "changed";
	namespace.aliases[0] = "changed";
	assert.ok(Object.isFrozen(item) && Object.isFrozen(item.namespace) && Object.isFrozen(item.namespace.aliases));
	assert.deepEqual(pi.getPendingNamespaces()[0].namespace,
		{ name: "mcp__docs", aliases: ["docs"], description: "list", instructions: "detail" });
	assert.equal(getEventListeners(controller.signal, "abort").length, 1);
	ready.finish({ unrelated: true });
	assert.equal(await item.ready, undefined);
	assert.deepEqual(pi.getPendingNamespaces(), []);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("script lookup timeouts and aborts detach independently from shared discovery", async t => {
	const { pi, runtime } = await fixture(t);
	const gate = deferred();
	pi.registerPendingNamespace({ name: "shared" }, gate.promise);
	const group = runtime.pendingNamespaces.groups()![0];
	const controller = new AbortController(), signal = controller.signal;
	await assert.rejects(group.registration.wait(signal, 1), /TOOL_NAMESPACE_TIMEOUT/);
	assert.equal(getEventListeners(signal, "abort").length, 0);
	const cancelled = assert.rejects(group.registration.wait(signal, 5000), /abort/i);
	const other = group.registration.wait(new AbortController().signal, 5000);
	controller.abort();
	await cancelled;
	assert.equal(getEventListeners(signal, "abort").length, 0);
	assert.equal(pi.getPendingNamespaces().length, 1);
	gate.finish();
	await other;
	assert.equal(runtime.pendingNamespaces.groups(), undefined);
});

test("only the owner can replace an entry and late failures cannot remove its successor", async t => {
	const { pi, other } = await fixture(t);
	const earlier = deferred(), next = deferred(), namespace = { name: "__proto__" };
	pi.registerPendingNamespace(namespace, earlier.promise);
	const first = pi.getPendingNamespaces()[0];
	assert.throws(() => other.registerPendingNamespace(namespace, Promise.reject(new Error("failed discovery"))), /another extension/);
	assert.equal(other.getPendingNamespaces()[0], first);
	pi.registerPendingNamespace(namespace, next.promise);
	await assert.rejects(first.ready, { name: "AbortError" });
	const current = other.getPendingNamespaces()[0];
	earlier.fail(new Error("late failure"));
	await Promise.resolve();
	assert.equal(pi.getPendingNamespaces()[0], current);
	const problem = new Error("unavailable");
	next.fail(problem);
	await assert.rejects(current.ready, error => error === problem);
	assert.deepEqual(pi.getPendingNamespaces(), []);
	other.registerPendingNamespace(namespace, Promise.resolve());
	await other.getPendingNamespaces()[0].ready;
	assert.deepEqual(pi.getPendingNamespaces(), []);
});

test("failed factory rolls back its declarations without disturbing other owners", async t => {
	const { pi, runtime, bus } = await fixture(t);
	const active = deferred(), abandoned = deferred();
	pi.registerPendingNamespace({ name: "active" }, active.promise);
	let failed!: ExtensionAPI, entry!: PendingNamespace;
	await assert.rejects(loadExtensionFromFactory(api => {
		failed = api;
		api.registerPendingNamespace({ name: "lost" }, abandoned.promise);
		entry = api.getPendingNamespaces().find(item => item.namespace.name === "lost")!;
		throw new Error("factory failed");
	}, process.cwd(), bus, runtime), /factory failed/);
	await assert.rejects(entry.ready, { name: "AbortError" });
	assert.throws(() => failed.getPendingNamespaces(), /failed to load/);
	abandoned.finish();
	assert.deepEqual(pi.getPendingNamespaces().map(item => item.namespace.name), ["active"]);
	active.finish();
	await pi.getPendingNamespaces()[0].ready;
});

test("abort, invalidation and reload release waiters even when the source never settles", async t => {
	const { pi, runtime } = await fixture(t);
	const controller = new AbortController(), source = deferred();
	pi.registerPendingNamespace({ name: "a" }, source.promise, { signal: controller.signal });
	const first = pi.getPendingNamespaces()[0];
	const reason = new Error("cancelled");
	controller.abort(reason);
	await assert.rejects(first.ready, error => error === reason);
	pi.registerPendingNamespace({ name: "b" }, Promise.reject(reason), { signal: controller.signal });
	assert.deepEqual(pi.getPendingNamespaces(), []);
	const signal = new AbortController().signal;
	pi.registerPendingNamespace({ name: "a" }, source.promise, { signal });
	const second = pi.getPendingNamespaces()[0];
	runtime.invalidate();
	await assert.rejects(second.ready, { name: "AbortError" });
	assert.equal(getEventListeners(signal, "abort").length, 0);
	assert.deepEqual(runtime.pendingNamespaces.list(), []);
	assert.throws(() => pi.getPendingNamespaces(), /stale/);
	assert.throws(() => pi.registerPendingNamespace({ name: "a" }, source.promise), /stale/);
	const fresh = await fixture(t), next = deferred();
	fresh.pi.registerPendingNamespace({ name: "a" }, next.promise);
	source.finish();
	await Promise.resolve();
	assert.equal(fresh.pi.getPendingNamespaces().length, 1);
	next.finish();
	await fresh.pi.getPendingNamespaces()[0].ready;
});

test("invalid declarations leave an existing waiter and its cancellation intact", async t => {
	const { pi } = await fixture(t);
	const source = deferred(), controller = new AbortController();
	pi.registerPendingNamespace({ name: "files" }, source.promise, { signal: controller.signal });
	const current = pi.getPendingNamespaces()[0];
	assert.throws(() => pi.registerPendingNamespace({ name: " " }, source.promise), /name/);
	assert.throws(() => pi.registerPendingNamespace({ name: "files", aliases: [""] }, source.promise), /aliases/);
	assert.throws(() => pi.registerPendingNamespace({ name: "files" }, source.promise, { signal: {} as AbortSignal }), /AbortSignal/);
	assert.equal(pi.getPendingNamespaces()[0], current);
	controller.abort();
	await assert.rejects(current.ready, { name: "AbortError" });
	assert.deepEqual(pi.getPendingNamespaces(), []);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
