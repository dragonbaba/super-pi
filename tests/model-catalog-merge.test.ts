import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { InMemoryCredentialStore } from "../packages/ai/src/auth/credential-store.ts";
import { InMemoryModelsStore, MODELS_STORE_PROFILE_REVISION } from "../packages/ai/src/models-store.ts";
import { createModels, type Provider } from "../packages/ai/src/models.ts";
import type { Api, Model } from "../packages/ai/src/types.ts";
import { mergeCatalogModels } from "../packages/coding-agent/src/core/model-catalog-merge.ts";
import { REMOTE_CATALOG_REFRESH_INTERVAL_MS, withRemoteCatalog } from "../packages/coding-agent/src/core/remote-catalog-provider.ts";

function model(id: string, name = id): Model<Api> {
	return { id, name, api: "openai-responses", provider: "fixture", baseUrl: "https://fixture.invalid",
		reasoning: false, input: ["text"], contextWindow: 1000, maxTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
}

test("catalog merge preserves order, duplicate precedence, identity and caller arrays", () => {
	const baseline = Object.freeze([model("a"), model("a", "second a"), model("b")]);
	const dynamic = Object.freeze([model("a", "old replacement"), model("c"), model("a", "new replacement"), model("c", "last c")]);
	const result = mergeCatalogModels(baseline, dynamic);
	assert.deepEqual(result, [dynamic[2], baseline[1], baseline[2], dynamic[3]]);
	assert.equal(result[0], dynamic[2]);
	assert.equal(baseline[0]!.name, "a");
	const unchanged = mergeCatalogModels(baseline, []);
	assert.notEqual(unchanged, baseline);
	assert.deepEqual(unchanged, baseline);
	assert.deepEqual(mergeCatalogModels([], []), []);
});

test("catalog merge ID lookup work is linear, including newly appended IDs", () => {
	let idReads = 0;
	function counted(id: string): Model<Api> {
		const value = model(id);
		Object.defineProperty(value, "id", { get() { idReads++; return id; } });
		return value;
	}
	const baseline = Array.from({ length: 4000 }, (_, index) => counted(`m${index}`));
	const dynamic = Array.from({ length: 4000 }, (_, index) => counted(`m${index + 2000}`));
	const result = mergeCatalogModels(baseline, dynamic);
	assert.equal(result.length, 6000);
	assert.equal(idReads, baseline.length + dynamic.length);
});

test("remote catalog getModels reuses the cached merged array", () => {
	let baselineReads = 0;
	const provider = withRemoteCatalog({ id: "fixture", name: "Fixture", auth: {},
		getModels() { baselineReads++; return [model("a")]; },
		stream() { throw new Error("not used"); }, streamSimple() { throw new Error("not used"); } });
	const first = provider.getModels();
	for (let index = 0; index < 100; index++) assert.equal(provider.getModels(), first);
	assert.equal(baselineReads, 1);
});

function fixtureProvider(baseline: readonly Model<Api>[]): Provider {
	return { id: "fixture", name: "Fixture",
		auth: { apiKey: { name: "fixture", resolve: async ({ credential }) =>
			credential ? { auth: { apiKey: credential.key } } : undefined } }, getModels: () => baseline,
		stream() { throw new Error("not used"); }, streamSimple() { throw new Error("not used"); } };
}

test("forced public refresh works without auth and retries a failed stale-cache check", async (t) => {
	const checkedAt = Date.now() - REMOTE_CATALOG_REFRESH_INTERVAL_MS - 1000;
	const rows = [model("new")];
	let status = 403;
	let requests = 0;
	const server = createServer((request, response) => {
		requests++;
		assert.equal(request.headers.authorization, undefined);
		response.writeHead(status, { "last-modified": new Date(3000).toUTCString() }).end(JSON.stringify(rows));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const store = new InMemoryModelsStore();
	await store.write("fixture", {
		models: [model("cached")], lastModified: 2000, checkedAt, profileRevision: MODELS_STORE_PROFILE_REVISION,
	});
	const credentials = new InMemoryCredentialStore();
	const registry = createModels({ modelsStore: store, credentials });
	registry.setProvider(withRemoteCatalog(fixtureProvider([model("built-in")]), `http://127.0.0.1:${address.port}`));
	assert.equal((await registry.refresh({ force: true })).errors.size, 1);
	assert.equal(requests, 1);
	assert.equal((await store.read("fixture"))?.checkedAt, checkedAt);
	assert.ok(registry.getModel("fixture", "cached"));

	status = 200;
	await credentials.modify("fixture", async () => ({ type: "api_key", key: "fixture-only" }));
	assert.equal((await registry.refresh()).errors.size, 0);
	assert.equal(requests, 2);
	assert.ok(registry.getModel("fixture", "new"));
	await registry.refresh();
	assert.equal(requests, 2);
});

test("older catalogs retain missing model IDs without replacing newer built-in definitions", async () => {
	for (const lastModified of [undefined, 0, 999, 1000, 1001]) {
		const baseline = model("shared", "built-in");
		const rows = [model("shared", "remote"), model("remote-only"),
			{ ...model("foreign"), provider: "another-provider" }];
		const store = new InMemoryModelsStore();
		const registry = createModels({ modelsStore: store });
		await store.write("fixture", { models: rows, lastModified, checkedAt: Date.now(),
			profileRevision: MODELS_STORE_PROFILE_REVISION, etag: '"stored"' });
		try {
			const provider = withRemoteCatalog(fixtureProvider([baseline]), "http://127.0.0.1:1", 1000);
			registry.setProvider(provider);
			assert.equal((await registry.refresh({ allowNetwork: false })).errors.size, 0);
			assert.ok(registry.getModel("fixture", "remote-only"), `missing model with timestamp ${lastModified}`);
			assert.equal(registry.getModel("fixture", "shared")?.name,
				lastModified !== undefined && lastModified > 1000 ? "remote" : "built-in");
			assert.equal(registry.getModel("fixture", "foreign"), undefined);
			const snapshot = provider.getModels();
			for (let index = 0; index < 100; index++) assert.equal(provider.getModels(), snapshot);
			assert.deepEqual((await store.read("fixture"))?.models, rows);
		} finally {
			registry.clearProviders();
			await store.delete("fixture");
		}
	}
});

for (const id of ["deepseek", "opencode", "opencode-go"]) {
	test(`${id} retires models and retains the latest catalog across offline restarts`, async (t) => {
		const baseline = { ...model("shipped"), provider: id };
		const stale = { ...model("retired"), provider: id };
		const current = { ...model("current"), provider: id, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } };
		const free = { ...model("free"), provider: id };
		let modified = 3000;
		let rows = id === "opencode" ? [current, free] : [current];
		const server = createServer((_request, response) => {
			response.writeHead(200, { "last-modified": new Date(modified).toUTCString() }).end(JSON.stringify(rows));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		t.after(async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		});
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const url = `http://127.0.0.1:${address.port}`;
		const store = new InMemoryModelsStore();
		await store.write(id, { models: [stale], lastModified: 1000, profileRevision: MODELS_STORE_PROFILE_REVISION });
		const credentials = new InMemoryCredentialStore();
		await credentials.modify(id, async () => ({ type: "api_key", key: "fixture-only" }));
		const createRegistry = () => {
			const registry = createModels({ modelsStore: store, credentials });
			registry.setProvider(withRemoteCatalog({ ...fixtureProvider([baseline]), id }, url, 2000));
			return registry;
		};
		const registry = createRegistry();
		await registry.refresh({ allowNetwork: false });
		assert.ok(registry.getModel(id, baseline.id));
		assert.equal(registry.getModel(id, stale.id), undefined);
		assert.equal((await registry.refresh({ allowNetwork: true, force: true })).errors.size, 0);
		assert.ok(registry.getModel(id, current.id));
		assert.equal(registry.getModel(id, baseline.id), undefined);
		assert.equal(registry.getModel(id, free.id), undefined);

		modified = 1000;
		rows = [stale];
		assert.equal((await registry.refresh({ allowNetwork: true, force: true })).errors.size, 0);
		const reopened = createRegistry();
		await reopened.refresh({ allowNetwork: false });
		assert.ok(reopened.getModel(id, current.id));
		assert.equal(reopened.getModel(id, baseline.id), undefined);
		assert.equal(reopened.getModel(id, stale.id), undefined);
	});
}

test("Codex shared catalogs keep retired and hidden models out when restoring a newer snapshot", async () => {
	const providerId = "openai-codex";
	const baseline = { ...model("gpt-6.2-sol"), provider: providerId };
	const modelsStore = new InMemoryModelsStore();
	await modelsStore.write(providerId, {
		models: [
			baseline,
			{ ...baseline, id: "gpt-5.4" },
			{ ...baseline, id: "gpt-5.6-sol" },
			{ ...baseline, id: "gpt-5.6-terra" },
		],
		lastModified: 3000,
		profileRevision: MODELS_STORE_PROFILE_REVISION,
	});
	const registry = createModels({ modelsStore });
	registry.setProvider(withRemoteCatalog({ ...fixtureProvider([baseline]), id: providerId }, undefined, 2000));
	assert.equal((await registry.refresh({ allowNetwork: false })).errors.size, 0);
	assert.deepEqual(registry.getModels(providerId).map(({ id }) => id), ["gpt-6.2-sol"]);
});

test("catalog refresh replaces the legacy client snapshot and restores new IDs offline", async () => {
	const rows = [model("shared", "remote"), model("remote-only")];
	const requests: Array<string | undefined> = [];
	const server = createServer((request, response) => {
		requests.push(request.headers["if-none-match"]);
		const isCurrentClient = request.headers["user-agent"]?.startsWith("superpi/") === true;
		const etag = isCurrentClient ? '"current-catalog"' : '"legacy-catalog"';
		if (request.headers["if-none-match"] === etag) {
			response.writeHead(304);
			response.end();
		} else {
			response.writeHead(200, { "content-type": "application/json", etag,
				"last-modified": new Date(1000).toUTCString() });
			response.end(JSON.stringify({ models: isCurrentClient ? rows : [rows[0]] }));
		}
	});
	const store = new InMemoryModelsStore();
	await store.write("fixture", {
		models: [model("shared", "legacy")],
		etag: '"legacy-catalog"',
		lastModified: 500,
		profileRevision: MODELS_STORE_PROFILE_REVISION,
	});
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("fixture", async () => ({ type: "api_key", key: "fixture-only" }));
	const registry = createModels({ modelsStore: store, credentials });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		for (const allowNetwork of [true, true, false]) {
			registry.setProvider(withRemoteCatalog(fixtureProvider([model("shared", "built-in")]),
				`http://127.0.0.1:${address.port}`, 2000));
			assert.equal((await registry.refresh({ allowNetwork, force: true })).errors.size, 0);
			assert.ok(registry.getModel("fixture", "remote-only"));
			assert.equal(registry.getModel("fixture", "shared")?.name, "built-in");
		}
		assert.deepEqual(requests, ['"legacy-catalog"', '"current-catalog"']);
		assert.equal((await store.read("fixture"))?.lastModified, 1000);
	} finally {
		registry.clearProviders();
		await store.delete("fixture");
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
	}
});

test("removed catalog endpoints clear remote-only models immediately and on offline reopen", async () => {
	for (const status of [404, 501]) {
		const server = createServer((_request, response) => { response.writeHead(status).end(); });
		const store = new InMemoryModelsStore(), credentials = new InMemoryCredentialStore();
		await credentials.modify("fixture", async () => ({ type: "api_key", key: "fixture-only" }));
		await store.write("fixture", { models: [model("remote-only")], lastModified: 1, etag: '"obsolete"', profileRevision: MODELS_STORE_PROFILE_REVISION });
		const registry = createModels({ modelsStore: store, credentials });
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address(); assert.ok(address && typeof address !== "string");
			const endpoint = `http://127.0.0.1:${address.port}`;
			const provider = withRemoteCatalog(fixtureProvider([model("built-in")]), endpoint, 2);
			registry.setProvider(provider);
			await registry.refresh({ allowNetwork: false });
			assert.ok(registry.getModel("fixture", "remote-only"));
			assert.equal((await registry.refresh({ allowNetwork: true, force: true })).errors.size, 0);
			assert.equal(registry.getModel("fixture", "remote-only"), undefined);
			assert.ok(registry.getModel("fixture", "built-in"));
			assert.deepEqual((await store.read("fixture"))?.models, []);
			assert.equal((await store.read("fixture"))?.etag, undefined);
			registry.setProvider(withRemoteCatalog(fixtureProvider([model("built-in")]), endpoint, 2));
			await registry.refresh({ allowNetwork: false });
			assert.equal(registry.getModel("fixture", "remote-only"), undefined);
		} finally {
			registry.clearProviders(); server.closeAllConnections();
			await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		}
	}
});

test("stale canonical aliases cannot replace a corrected built-in model", async () => {
	const providerId = "cloudflare-ai-gateway";
	const baseline = { ...model("claude-sonnet-4-5", "corrected"), provider: providerId, api: "anthropic-messages" as const };
	const raw = { ...baseline, id: "claude-sonnet-4.5", name: "stale" };
	const store = new InMemoryModelsStore();
	const registry = createModels({ modelsStore: store });
	await store.write(providerId, { models: [raw], lastModified: 1, profileRevision: MODELS_STORE_PROFILE_REVISION });
	try {
		registry.setProvider(withRemoteCatalog({ ...fixtureProvider([baseline]), id: providerId }, undefined, 2));
		assert.equal((await registry.refresh({ allowNetwork: false })).errors.size, 0);
		assert.equal(registry.getModel(providerId, baseline.id)?.name, "corrected");
		assert.equal(registry.getModel(providerId, raw.id), undefined);
		assert.deepEqual((await store.read(providerId))?.models, [raw]);
	} finally {
		registry.clearProviders();
		await store.delete(providerId);
	}
});
