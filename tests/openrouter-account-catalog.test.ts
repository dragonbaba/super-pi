import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@super-pi/ai";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";

async function fixture(t: TestContext, baseUrl = "https://eu.openrouter.ai/api/v1/") {
	const root = mkdtempSync(join(tmpdir(), "account-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const modelsPath = join(root, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: { openrouter: { baseUrl } } }));
	const modelsStore = new InMemoryModelsStore();
	const credentials = new InMemoryCredentialStore();
	const runtime = await ModelRuntime.create({ modelsPath, modelsStore, credentials, refreshOnCreate: false, catalogBaseUrl: "https://public.invalid" });
	t.after(() => runtime.dispose());
	const all = runtime.getModels("openrouter");
	const ids = all.filter(m => m.costKnown && m.cost.input > 0).map(m => m.id);
	const urls: string[] = [];
	const auth: string[] = [];
	const mock = { publicCalls: 0, overlay: false, publicFailure: false, fetch: async () => Response.json({ data: [{ id: ids[0], context_length: 1111,
		top_provider: { context_length: 2222, max_completion_tokens: 333 },
		pricing: { prompt: "0.0000123", completion: "0.0000456" } }] }) };
	t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
		const endpoint = String(url);
		const authorization = new Headers(init?.headers).get("authorization");
		if (endpoint.startsWith("https://public.invalid/")) {
			mock.publicCalls++;
			assert.equal(authorization, null);
			if (mock.publicFailure) return new Response(null, { status: 400 });
			return Response.json(mock.overlay ? [{ ...all[0], name: "public overlay" }] : [], { headers: { "last-modified": new Date(Date.now() + 10000).toUTCString() } });
		}
		urls.push(endpoint);
		auth.push(authorization ?? "");
		return mock.fetch();
	});
	const refresh = (allowNetwork = true) => runtime.refresh({ providers: ["openrouter"], allowNetwork, force: true });
	return { runtime, modelsStore, modelsPath, credentials, all, mock, ids, urls, auth, refresh };
}

test("account-specific chat limits and prices stay local to the active key and endpoint", async t => {
	const { runtime, modelsStore, all, mock, ids, urls, auth, refresh } = await fixture(t);
	const images = runtime.getImageModels("openrouter").length;
	await runtime.setRuntimeApiKey("openrouter", "fixture-A");
	assert.deepEqual([...(await refresh()).errors], []);
	assert.deepEqual(urls, ["https://eu.openrouter.ai/api/v1/models/user"]);
	assert.deepEqual(auth, ["Bearer fixture-A"]);
	const list = runtime.getModels("openrouter");
	assert.equal(list.length, 1);
	assert.equal(list[0]?.id, ids[0]);
	assert.equal(list[0]?.contextWindow, 2222);
	assert.equal(list[0]?.maxTokens, 333);
	assert.equal(list[0]?.capabilities?.contextWindow, 2222);
	assert.equal(list[0]?.capabilities?.maxOutputTokens, 333);
	assert.equal(list[0]?.cost.input, 12.3);
	assert.equal(runtime.getImageModels("openrouter").length, images);
	assert.doesNotMatch(JSON.stringify(await modelsStore.read("openrouter")), /fixture-A|2222|12\.3/);
	mock.fetch = async () => new Response(null, { status: 500 });
	assert.equal((await refresh()).errors.size, 1);
	assert.equal(runtime.getModels("openrouter").length, 1);
	await refresh(false);
	assert.equal(runtime.getModels("openrouter").length, 1);
	assert.equal(urls.length, 2);
	await runtime.setRuntimeApiKey("openrouter", "fixture-B");
	assert.equal(runtime.getModels("openrouter").length, all.length);
	assert.equal((await refresh()).errors.size, 1);
	assert.equal(runtime.getModels("openrouter").length, all.length);
	mock.fetch = async () => Response.json({ data: [{ id: ids[1] }] });
	await refresh();
	assert.deepEqual(runtime.getModels("openrouter").map(m => m.id), [ids[1]]);
	assert.equal(auth.at(-1), "Bearer fixture-B");
});

test("OAuth uses its access token and a changed endpoint cannot restore the old scope", async t => {
	const { runtime, modelsPath, credentials, auth, all, mock, refresh } = await fixture(t);
	await credentials.modify("openrouter", async () => ({
		type: "oauth", access: "fixture-OAuth", refresh: "unused", expires: Date.now() + 60_000,
	}));
	assert.deepEqual([...(await refresh()).errors], []);
	assert.deepEqual(auth, ["Bearer fixture-OAuth"]);
	assert.equal(runtime.getModels("openrouter").length, 1);
	writeFileSync(modelsPath, JSON.stringify({ providers: { openrouter: { baseUrl: "https://openrouter.ai/api/v1" } } }));
	await refresh(false);
	assert.equal(runtime.getModels("openrouter").length, all.length);
	mock.fetch = async () => Response.json({ data: [] });
	await refresh();
	assert.deepEqual(runtime.getModels("openrouter"), []);
	mock.fetch = async () => Response.json({ data: [null] });
	assert.equal((await refresh()).errors.size, 1);
	assert.deepEqual(runtime.getModels("openrouter"), []);
	for (const status of [401, 403, 404]) {
		mock.fetch = async () => new Response(null, { status });
		assert.equal((await refresh()).errors.size, 0);
		assert.equal(runtime.getModels("openrouter").length, all.length);
	}
});

test("switching credentials supersedes in-flight private publication", async t => {
	const { runtime, all, mock, ids, refresh } = await fixture(t);
	await runtime.setRuntimeApiKey("openrouter", "old");
	let start!: () => void;
	let finish!: (response: Response) => void;
	const started = new Promise<void>(resolve => { start = resolve; });
	const pending = new Promise<Response>(resolve => { finish = resolve; });
	mock.fetch = async () => { start(); return pending; };
	const old = refresh();
	await started;
	await runtime.setRuntimeApiKey("openrouter", "new");
	assert.equal(runtime.getModels("openrouter").length, all.length);
	mock.fetch = async () => Response.json({ data: [{ id: ids[1] }] });
	await refresh();
	finish(Response.json({ data: [{ id: ids[0] }] }));
	await old;
	await refresh(false);
	assert.deepEqual(runtime.getModels("openrouter").map(m => m.id), [ids[1]]);
	await runtime.removeRuntimeApiKey("openrouter");
	assert.equal(runtime.getModels("openrouter").length, all.length);
});

test("unforced refresh reuses an unchanged account snapshot while force bypasses freshness", async t => {
	const { runtime, urls, mock, refresh } = await fixture(t);
	mock.overlay = true;
	await runtime.setRuntimeApiKey("openrouter", "fixture-A");
	await refresh();
	await runtime.refresh({ providers: ["openrouter"], allowNetwork: true });
	assert.equal(urls.length, 1);
	await refresh();
	assert.equal(urls.length, 2);
});

test("a failed public refresh still allows a key-specific view over the bundled inventory", async t => {
	const { runtime, mock, ids, refresh } = await fixture(t);
	mock.publicFailure = true;
	await runtime.setRuntimeApiKey("openrouter", "fixture-A");
	const result = await refresh();
	assert.equal(result.errors.has("openrouter"), true);
	assert.deepEqual(runtime.getModels("openrouter").map(model => model.id), [ids[0]]);
});

test("configured API key preserves the offline view only while locally verifiable", async t => {
	const { runtime, modelsPath, urls, all, refresh } = await fixture(t);
	const set = (apiKey: string) => writeFileSync(modelsPath, JSON.stringify({ providers: {
		openrouter: { baseUrl: "https://eu.openrouter.ai/api/v1", apiKey },
	} }));
	set("fixture-config-A");
	await refresh();
	assert.equal(runtime.getModels("openrouter").length, 1);
	await refresh(false);
	assert.equal(runtime.getModels("openrouter").length, 1);
	const previous = runtime.getProvider("openrouter")!;
	set("fixture-config-B");
	await refresh(false);
	assert.equal(previous.getModels().length, all.length);
	assert.equal(runtime.getModels("openrouter").length, all.length);
	assert.equal(urls.length, 1);
});

test("a failed credential read reports the error and still refreshes public metadata without auth", async t => {
	const { credentials, mock, urls, refresh } = await fixture(t);
	t.mock.method(credentials, "read", async () => { throw new Error("fixture read failure"); });
	assert.equal((await refresh()).errors.has("openrouter"), true);
	assert.equal(mock.publicCalls, 1);
	assert.deepEqual(urls, []);
});

for (const source of ["runtime", "configured"]) test("OpenRouter keeps the " + source + " selection across late cancellation", { timeout: 5000 }, async t => {
	const { runtime, mock, refresh, modelsPath, modelsStore } = await fixture(t);
	if (source === "runtime") await runtime.setRuntimeApiKey("openrouter", "fixture-A");
	else writeFileSync(modelsPath, JSON.stringify({ providers: { openrouter: { apiKey: "fixture-A" } } }));
	await refresh();
	const internal = runtime as any;
	const seq = internal.availabilityRefreshSeq;
	const read = modelsStore.read.bind(modelsStore);
	const counts: number[] = [];
	t.mock.method(modelsStore, "read", (...args: Parameters<typeof read>) => {
		counts.push(runtime.getModels("openrouter").length);
		return read(...args);
	});
	let started!: () => void, finish!: () => void;
	const entered = new Promise<void>(resolve => { started = resolve; });
	const release = new Promise<void>(resolve => { finish = resolve; });
	mock.fetch = async () => { started(); await release; return Response.json({ data: [] }); };
	const controller = new AbortController();
	const pending = runtime.refresh({ providers: ["openrouter"], signal: controller.signal, allowNetwork: true, force: true });
	await entered;
	const during = runtime.getModels("openrouter").length;
	controller.abort();
	finish();
	assert.equal((await pending).aborted, true);
	assert.deepEqual(counts, [1, 1]);
	assert.equal(during, 1);
	assert.equal(runtime.getModels("openrouter").length, 1);
	assert.equal(internal.availabilityRefreshSeq, seq);
	await refresh(false);
	assert.equal(runtime.getModels("openrouter").length, 1);
});

test("a canceled refresh preserves the verified selection before and during config load", async t => {
	const { runtime, refresh, urls } = await fixture(t);
	await runtime.setRuntimeApiKey("openrouter", "fixture-A");
	await refresh();
	for (const early of [true, false]) {
		const controller = new AbortController();
		if (early) controller.abort();
		const pending = runtime.refresh({ providers: ["openrouter"], signal: controller.signal, allowNetwork: true });
		controller.abort();
		assert.equal((await pending).aborted, true);
		assert.equal(runtime.getModels("openrouter").length, 1);
	}
	assert.equal(urls.length, 1);
	await refresh(false);
	assert.equal(runtime.getModels("openrouter").length, 1);
});
