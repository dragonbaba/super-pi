import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { InMemoryCredentialStore } from "../packages/ai/src/auth/credential-store.ts";
import { InMemoryModelsStore, MODELS_STORE_PROFILE_REVISION } from "../packages/ai/src/models-store.ts";
import { createModels, createProvider, type Provider } from "../packages/ai/src/models.ts";
import { amazonBedrockProvider } from "../packages/ai/src/providers/amazon-bedrock.ts";
import { anthropicProvider } from "../packages/ai/src/providers/anthropic.ts";
import { googleVertexProvider } from "../packages/ai/src/providers/google-vertex.ts";
import { googleProvider } from "../packages/ai/src/providers/google.ts";
import { mistralProvider } from "../packages/ai/src/providers/mistral.ts";
import { profileMistralModel } from "../packages/ai/src/providers/mistral-profile.ts";
import type { Api, Model } from "../packages/ai/src/types.ts";
import { withRemoteCatalog } from "../packages/coding-agent/src/core/remote-catalog-provider.ts";

function rawCatalogModel(model: Model<Api>): Model<Api> {
	const {
		capabilities: _capabilities,
		profileSource: _profileSource,
		profileDiagnostics: _profileDiagnostics,
		thinkingBudgetMap: _thinkingBudgetMap,
		...raw
	} = model;
	return structuredClone(raw) as Model<Api>;
}

async function configuredCredentials(providerId: string): Promise<InMemoryCredentialStore> {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(providerId, async () => ({ type: "api_key", key: "catalog-fixture-key" }));
	return credentials;
}

async function withCatalogServer<T>(
	models: readonly Model<Api>[],
	run: (baseUrl: string) => Promise<T>,
	lastModified = Date.now() + 60_000,
): Promise<T> {
	const server = createServer((_request, response) => {
		response.writeHead(200, {
			"content-type": "application/json",
			"last-modified": new Date(lastModified).toUTCString(),
			etag: '"catalog-fixture"',
		});
		response.end(JSON.stringify({ models }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("catalog fixture server did not bind a TCP port");
		return await run(`http://127.0.0.1:${address.port}`);
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
	}
}

function assertCatalogProfile(model: Model<Api> | undefined): asserts model is Model<Api> {
	assert.ok(model);
	assert.equal(model.profileSource, "provider-catalog");
	assert.equal(model.capabilities?.version, 1);
	assert.equal(typeof model.costKnown, "boolean");
}

async function fetchRemoteReplacement(
	provider: Provider,
	rawModel: Model<Api>,
): Promise<{ model: Model<Api>; stored: Awaited<ReturnType<InMemoryModelsStore["read"]>> }> {
	return withCatalogServer([rawModel], async (baseUrl) => {
		const store = new InMemoryModelsStore();
		const models = createModels({
			modelsStore: store,
			credentials: await configuredCredentials(provider.id),
		});
		models.setProvider(withRemoteCatalog(provider, baseUrl));
		const result = await models.refresh({ providers: [provider.id], allowNetwork: true, force: true });
		assert.equal(result.errors.size, 0);
		const replacement = models.getModel(provider.id, rawModel.id);
		assert.ok(replacement);
		return { model: replacement, stored: await store.read(provider.id) };
	});
}

for (const makeProvider of [anthropicProvider, amazonBedrockProvider]) {
	test(`${makeProvider.name} Haiku remote replacement and offline restore apply current profile defaults`, async () => {
		const provider = makeProvider();
		const anthropic = anthropicProvider().getModels().find((model) => model.id === "claude-haiku-5-5");
		assert.ok(anthropic);
		const raw: Model<Api> = { ...rawCatalogModel(anthropic), provider: provider.id,
			api: provider.id === "anthropic" ? "anthropic-messages" : "bedrock-converse-stream",
			id: provider.id === "anthropic" ? anthropic.id : "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/opaque",
			name: "Claude Haiku 5.5", compat: undefined, thinkingLevelMap: undefined };
		const { model, stored } = await fetchRemoteReplacement(provider, raw);
		assert.equal(model.capabilities?.reasoning.mode, "adaptive");
		assert.equal(model.capabilities?.thoughtSignatureRoundTrip, true);
		assert.equal(model.thinkingLevelMap?.xhigh, "xhigh");
		assert.equal(model.thinkingLevelMap?.max, "max");
		assert.ok(model.compat && "supportsTemperature" in model.compat);
		assert.equal(model.compat.supportsTemperature, false);
		assert.equal(stored?.models[0]?.capabilities, undefined);
		assert.equal(stored?.models[0]?.compat, undefined);
		assert.equal(stored?.models[0]?.thinkingLevelMap, undefined);
		assert.ok(stored);
		for (const profileRevision of [undefined, MODELS_STORE_PROFILE_REVISION]) {
			const store = new InMemoryModelsStore();
			await store.write(provider.id, { ...stored, profileRevision });
			const models = createModels({ modelsStore: store });
			models.setProvider(withRemoteCatalog(makeProvider()));
			assert.equal((await models.refresh({ providers: [provider.id], allowNetwork: false })).errors.size, 0);
			const restored = models.getModel(provider.id, raw.id);
			assert.equal(restored?.capabilities?.reasoning.mode, "adaptive");
			assert.equal(restored?.capabilities?.thoughtSignatureRoundTrip, true);
			assert.equal(restored?.thinkingLevelMap?.xhigh, "xhigh");
			assert.ok(restored?.compat && "supportsTemperature" in restored.compat);
			assert.equal(restored.compat.supportsTemperature, false);
		}
	});
}

test("Bedrock Claude binding signature support survives static, remote and offline catalog paths", async () => {
	const provider = amazonBedrockProvider();
	const builtin = provider.getModels().find(model => model.id === "anthropic.claude-opus-4-7");
	assert.ok(builtin);
	assert.equal(builtin.capabilities?.thoughtSignatureRoundTrip, true);
	const raw: Model<Api> = { ...rawCatalogModel(builtin),
		id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/opaque",
		name: "Claude Opus 5.5" };
	const { model, stored } = await fetchRemoteReplacement(provider, raw);
	assert.equal(model.capabilities?.reasoning.mode, "adaptive");
	assert.equal(model.capabilities?.thoughtSignatureRoundTrip, true);
	assert.ok(stored);
	assert.equal(stored.models[0]?.capabilities, undefined);
	for (const profileRevision of [undefined, MODELS_STORE_PROFILE_REVISION]) {
		const store = new InMemoryModelsStore();
		await store.write(provider.id, { ...stored, profileRevision });
		const models = createModels({ modelsStore: store });
		models.setProvider(withRemoteCatalog(amazonBedrockProvider()));
		assert.equal((await models.refresh({ providers: [provider.id], allowNetwork: false })).errors.size, 0);
		const restored = models.getModel(provider.id, raw.id);
		assert.equal(restored?.capabilities?.reasoning.mode, "adaptive");
		assert.equal(restored?.capabilities?.thoughtSignatureRoundTrip, true);
	}
});

test("Google and Mistral remote same-ID replacements retain provider-owned facts and raw storage", async () => {
	const google = googleProvider();
	const googleStatic = google.getModels().find((model) => model.id === "gemini-3.1-pro-preview");
	assert.ok(googleStatic);
	const googleResult = await fetchRemoteReplacement(google, rawCatalogModel(googleStatic));
	assert.equal(googleResult.model.profileSource, "provider-catalog");
	assert.equal(googleResult.model.capabilities?.strictToolSchema, true);
	assert.equal(googleResult.model.capabilities?.reasoning.mode, "levels");
	assert.equal(googleResult.stored?.models[0]?.capabilities, undefined);
	assert.equal(googleResult.stored?.models[0]?.profileSource, undefined);
	assert.equal(googleResult.stored?.profileRevision, MODELS_STORE_PROFILE_REVISION);

	const mistral = mistralProvider();
	const mistralStatic = mistral.getModels().find((model) => model.id === "mistral-large-latest");
	assert.ok(mistralStatic);
	const mistralResult = await fetchRemoteReplacement(mistral, rawCatalogModel(mistralStatic));
	assert.equal(mistralResult.model.capabilities?.strictToolSchema, true);
	assert.equal(mistralResult.stored?.models[0]?.capabilities, undefined);
});

test("API maps declare implemented routes before discovery and omit empty slots", () => {
	const base = mistralProvider();
	const provider = createProvider({
		id: "empty", auth: base.auth, models: [],
		api: { "fixture-api": { stream: base.stream, streamSimple: base.streamSimple }, missing: undefined },
	});
	assert.deepEqual(provider.chatApis, ["fixture-api"]);
	assert.equal(provider.getModels().length, 0);
	assert.ok(base.chatApis?.includes(base.getModels()[0].api));
});

test("createProvider fetchModels applies its provider profiler before publishing runtime models", async () => {
	const staticModel = mistralProvider().getModels().find((model) => model.id === "mistral-large-latest");
	assert.ok(staticModel);
	const rawModel = { ...rawCatalogModel(staticModel), provider: "direct-mistral" };
	const store = new InMemoryModelsStore();
	const provider = createProvider({
		id: "direct-mistral",
		auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
		models: [],
		profileModel: profileMistralModel,
		fetchModels: async () => [rawModel],
		api: {} as never,
	});
	const models = createModels({ modelsStore: store, credentials: await configuredCredentials(provider.id) });
	models.setProvider(provider);
	const result = await models.refresh({ providers: [provider.id], allowNetwork: true });
	assert.equal(result.errors.size, 0);
	assert.equal(models.getModel(provider.id, rawModel.id)?.capabilities?.strictToolSchema, true);
	assert.equal((await store.read(provider.id))?.models[0]?.capabilities, undefined);
});

test("createProvider preserves raw capability, pricing-known, and thinking-map facts across store restore", async () => {
	const source = mistralProvider().getModels().find((model) => model.id === "mistral-large-latest");
	assert.ok(source?.capabilities);
	const rawModel = {
		...rawCatalogModel(source),
		provider: "raw-facts",
		capabilities: structuredClone(source.capabilities),
		costKnown: false,
		thinkingBudgetMap: { low: 1_024, high: 8_192 },
	} as Model<Api>;
	const store = new InMemoryModelsStore();
	const provider = () => createProvider({
		id: "raw-facts",
		auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
		models: [],
		fetchModels: async () => [rawModel],
		api: {} as never,
	});
	const first = createModels({ modelsStore: store, credentials: await configuredCredentials("raw-facts") });
	first.setProvider(provider());
	assert.equal((await first.refresh({ providers: ["raw-facts"], allowNetwork: true })).errors.size, 0);
	const fetched = first.getModel("raw-facts", rawModel.id);
	assert.deepEqual(fetched?.capabilities, rawModel.capabilities);
	assert.equal(fetched?.costKnown, false);
	assert.deepEqual(fetched?.thinkingBudgetMap, rawModel.thinkingBudgetMap);
	const persisted = await store.read("raw-facts");
	assert.deepEqual(persisted?.models[0]?.capabilities, rawModel.capabilities);
	assert.equal(persisted?.models[0]?.costKnown, false);
	assert.deepEqual(persisted?.models[0]?.thinkingBudgetMap, rawModel.thinkingBudgetMap);

	const restoredModels = createModels({ modelsStore: store });
	restoredModels.setProvider(provider());
	assert.equal((await restoredModels.refresh({ providers: ["raw-facts"], allowNetwork: false })).errors.size, 0);
	const restored = restoredModels.getModel("raw-facts", rawModel.id);
	assert.deepEqual(restored?.capabilities, rawModel.capabilities);
	assert.equal(restored?.costKnown, false);
	assert.deepEqual(restored?.thinkingBudgetMap, rawModel.thinkingBudgetMap);
});

function staleValidRuntimeModel(providerId: string): Model<Api> {
	const source = mistralProvider().getModels().find((model) => model.id === "mistral-large-latest");
	assert.ok(source?.capabilities);
	return {
		...rawCatalogModel(source),
		provider: providerId,
		profileSource: "provider-catalog",
		capabilities: {
			...structuredClone(source.capabilities),
			parallelTools: false,
		},
	};
}

async function assertStableLegacyMigration(
	providerId: string,
	decorate: (provider: Provider) => Provider,
): Promise<void> {
	const store = new InMemoryModelsStore();
	await store.write(providerId, {
		models: [staleValidRuntimeModel(providerId)],
		lastModified: Date.now() + 60_000,
	});
	const provider = () => decorate(createProvider({
		id: providerId,
		auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: {} }) } },
		models: [],
		fetchModels: async () => [],
		api: {} as never,
	}));

	const first = createModels({ modelsStore: store });
	first.setProvider(provider());
	assert.equal((await first.refresh({ providers: [providerId], allowNetwork: false })).errors.size, 0);
	const firstModel = first.getModel(providerId, "mistral-large-latest");
	assertCatalogProfile(firstModel);
	assert.equal(firstModel.capabilities?.parallelTools, true);
	const migrated = await store.read(providerId);
	assert.equal(migrated?.profileRevision, MODELS_STORE_PROFILE_REVISION);
	assert.equal(migrated?.models[0]?.capabilities, undefined);

	const second = createModels({ modelsStore: store });
	second.setProvider(provider());
	assert.equal((await second.refresh({ providers: [providerId], allowNetwork: false })).errors.size, 0);
	const secondModel = second.getModel(providerId, "mistral-large-latest");
	assertCatalogProfile(secondModel);
	assert.deepEqual(secondModel.capabilities, firstModel.capabilities);
	assert.equal(secondModel.costKnown, firstModel.costKnown);
}

test("legacy createProvider restore strips a valid stale V1 manifest without a provider profiler", async () => {
	await assertStableLegacyMigration("legacy-direct-no-profiler", (provider) => provider);
});

test("legacy remote restore strips a valid stale V1 manifest without a provider profiler", async () => {
	await assertStableLegacyMigration("legacy-remote-no-profiler", (provider) => withRemoteCatalog(provider));
});

function countingCatalogProvider(providerId: string, onProfile: () => void): Provider {
	return createProvider({
		id: providerId,
		auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture" } }) } },
		models: [],
		profileModel: (model) => {
			onProfile();
			return model;
		},
		api: {} as never,
	});
}

test("remote catalog profiles each accepted fetched model exactly once", async () => {
	let profileCalls = 0;
	const providerId = "profile-count-fresh";
	const remoteModels = Array.from({ length: 3 }, (_, index) => ({
		...rawCatalogModel(mistralProvider().getModels()[0]!),
		id: `remote-${index}`,
		provider: providerId,
	}));
	await withCatalogServer(remoteModels, async (baseUrl) => {
		const models = createModels({ credentials: await configuredCredentials(providerId) });
		models.setProvider(withRemoteCatalog(countingCatalogProvider(providerId, () => profileCalls++), baseUrl, 0));
		assert.equal((await models.refresh({ providers: [providerId], allowNetwork: true, force: true })).errors.size, 0);
	});
	assert.equal(profileCalls, remoteModels.length);
});

test("stale overlapping catalog profiles zero models and ignores invalid stale manifests", async () => {
	let profileCalls = 0;
	const providerId = "profile-count-stale";
	const baseline = { ...rawCatalogModel(mistralProvider().getModels()[0]!), provider: providerId };
	const invalid = {
		...baseline,
		capabilities: { version: 999 },
	} as unknown as Model<Api>;
	const generatedAt = Date.now() + 120_000;
	await withCatalogServer([invalid], async (baseUrl) => {
		const models = createModels({ credentials: await configuredCredentials(providerId) });
		models.setProvider(withRemoteCatalog(
			{ ...countingCatalogProvider(providerId, () => profileCalls++), getModels: () => [baseline] },
			baseUrl,
			generatedAt,
		));
		const result = await models.refresh({ providers: [providerId], allowNetwork: true, force: true });
		assert.equal(result.errors.size, 0);
	}, generatedAt - 60_000);
	assert.equal(profileCalls, 0);
});

test("ModelsImpl is the sole raw catalog normalization owner", async () => {
	const modelsSource = await readFile(new URL("../packages/ai/src/models.ts", import.meta.url), "utf8");
	const remoteSource = await readFile(
		new URL("../packages/coding-agent/src/core/remote-catalog-provider.ts", import.meta.url),
		"utf8",
	);
	assert.equal((modelsSource.match(/rawModelsStoreEntry\(/gu) ?? []).length, 1);
	assert.equal(remoteSource.includes("rawModelsStoreEntry("), false);
});

test("Vertex legacy cache restore profiles with networking disabled", async () => {
	const provider = googleVertexProvider();
	const staticModel = provider.getModels().find((model) => model.id === "gemini-3.1-pro-preview");
	assert.ok(staticModel);
	const store = new InMemoryModelsStore();
	await store.write(provider.id, {
		models: [rawCatalogModel(staticModel)],
		lastModified: Date.now() + 60_000,
		checkedAt: Date.now(),
	});
	const models = createModels({ modelsStore: store });
	models.setProvider(withRemoteCatalog(provider));
	const result = await models.refresh({ providers: [provider.id], allowNetwork: false });
	assert.equal(result.errors.size, 0);
	const restored = models.getModel(provider.id, staticModel.id);
	assert.equal(restored?.profileSource, "provider-catalog");
	assert.equal(restored?.capabilities?.reasoning.mode, "levels");
	assert.equal(restored?.capabilities?.strictToolSchema, true);
	assert.equal((await store.read(provider.id))?.profileRevision, MODELS_STORE_PROFILE_REVISION);
});

test("Bedrock adaptive provider facts rebuild fetched and locally-profiled legacy cache models", async () => {
	const provider = amazonBedrockProvider();
	const staticModel = provider.getModels().find((model) => model.capabilities?.reasoning.mode === "adaptive");
	assert.ok(staticModel);
	const fetched = await fetchRemoteReplacement(provider, rawCatalogModel(staticModel));
	assert.equal(fetched.model.capabilities?.reasoning.mode, "adaptive");

	const staleRuntimeModel = {
		...rawCatalogModel(staticModel),
		capabilities: { ...staticModel.capabilities!, reasoning: { mode: "budget", levels: ["off", "low"] } },
		profileSource: "provider-catalog" as const,
	} as Model<Api>;
	const store = new InMemoryModelsStore();
	await store.write(provider.id, {
		models: [staleRuntimeModel],
		lastModified: Date.now() + 60_000,
	});
	const models = createModels({ modelsStore: store });
	models.setProvider(withRemoteCatalog(provider));
	await models.refresh({ providers: [provider.id], allowNetwork: false });
	assert.equal(models.getModel(provider.id, staticModel.id)?.capabilities?.reasoning.mode, "adaptive");
	const migrated = await store.read(provider.id);
	assert.equal(migrated?.models[0]?.capabilities, undefined);
	assert.equal(migrated?.profileRevision, MODELS_STORE_PROFILE_REVISION);
});
