import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryCredentialStore } from "../packages/ai/src/auth/credential-store.ts";
import type { Api, Model } from "../packages/ai/src/types.ts";
import { nvidiaProvider } from "../packages/ai/src/providers/nvidia.ts";
import { findInitialModel, resolveCliModel, resolveModelScopeFromModels, restoreModelFromSession } from "../packages/coding-agent/src/core/model-resolver.ts";
import { getAgentThinkingLevels, clampAgentThinkingLevel } from "../packages/ai/src/codex-modes.ts";
import { parseArgs } from "../packages/coding-agent/src/cli/args.ts";
import { listModels } from "../packages/coding-agent/src/cli/list-models.ts";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import { createLlamaProvider } from "../packages/coding-agent/src/extensions/llama/provider.ts";
import type { LlamaModelInfo } from "../packages/coding-agent/src/extensions/llama/client.ts";

function model(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://fixture.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8_192,
		maxTokens: 1_024,
	};
}

function runtime(models: Model<Api>[], authenticated: string[] = []): ModelRuntime {
	return {
		getModels: () => models,
		getModel: (provider: string, id: string) => models.find(value => value.provider === provider && value.id === id),
		getAvailableSnapshot: () => models.filter(value => authenticated.includes(value.provider)),
		hasConfiguredAuth: (provider: string) => authenticated.includes(provider),
		createConservativeFallbackModel: (provider: string, id: string) => ({
			id,
			name: id,
			api: "openai-completions",
			provider,
			baseUrl: "https://fixture.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			costKnown: false,
			contextWindow: 32_768,
			maxTokens: 4_096,
			profileSource: "conservative-fallback",
		}),
	} as unknown as ModelRuntime;
}

test("llama.cpp fuzzy selection prefers the matching preset over its available draft", () => {
	const llama = createLlamaProvider();
	const preset: LlamaModelInfo = { id: "qwen3.8-main", source: "preset",
		status: { value: "unloaded", args: ["--hf-repo-draft", "Vendor/Qwen3.8-draft"] } };
	const draft: LlamaModelInfo = { id: "vendor/qwen3.8-draft:q4", source: "cache", status: { value: "loaded" } };
	const pick = (pattern: string) => resolveCliModel({ cliProvider: "llama.cpp", cliModel: pattern,
		modelRuntime: runtime([...llama.provider.getModels()]) }).model?.id;
	llama.setCatalog([draft, preset], "http://fixture.invalid", { routerAutoload: true });
	assert.equal(pick("qwen3.8"), preset.id);
	assert.deepEqual(llama.provider.getModels().find(entry => entry.id === draft.id)?.draftFor, [preset.id]);
	assert.equal(pick(draft.id), draft.id);
	assert.equal(pick("draft"), draft.id);
	llama.setCatalog([draft, preset], "http://fixture.invalid");
	assert.equal(pick("qwen3.8"), draft.id, "unavailable preset");
	draft.status.value = "unloaded";
	llama.setCatalog([draft, preset], "http://fixture.invalid", { routerAutoload: true });
	assert.equal(pick("qwen3.8"), preset.id);
	draft.status.value = "loaded";
	preset.status.args = ["--hf-repo-draft", "vendor/qwen3.8-draft:q8"];
	llama.setCatalog([draft, preset], "http://fixture.invalid", { routerAutoload: true });
	assert.equal(pick("qwen3.8"), draft.id, "unrelated quantization retains the existing tie-break");
});

test("--models trailing comma cannot add an unrelated model to the resolved cycle", () => {
	const models = [model("fixture", "unrelated"), model("fixture", "chosen")];
	const parsed = parseArgs(["--models", "fixture/chosen,"]);
	const result = resolveModelScopeFromModels(parsed.models!, models);
	assert.deepEqual(result.scopedModels.map(value => value.model.id), ["chosen"]);
	assert.deepEqual(result.diagnostics, []);
});

test("bare duplicate ids remain ambiguous and independent of catalog order", () => {
	const forward = [model("alpha", "shared"), model("beta", "shared")];
	const reverse = [...forward].reverse();
	for (const models of [forward, reverse]) {
		const result = resolveCliModel({ cliModel: "shared", modelRuntime: runtime(models) });
		assert.equal(result.model, undefined);
		assert.match(result.error ?? "", /ambiguous across providers/u);
		assert.match(result.error ?? "", /alpha\/shared, beta\/shared/u);
	}
});

test("an authenticated raw slash id still wins over an unauthenticated provider prefix", () => {
	const models = [model("alpha", "something"), model("gateway", "alpha/future")];
	const result = resolveCliModel({
		cliModel: "alpha/future",
		modelRuntime: runtime(models, ["gateway"]),
	});
	assert.equal(result.error, undefined);
	assert.equal(result.model?.provider, "gateway");
	assert.equal(result.model?.id, "alpha/future");
});

test("explicit provider preserves model ids containing slashes", () => {
	const models = [model("gateway", "known/model")];
	const result = resolveCliModel({
		cliProvider: "gateway",
		cliModel: "unknown/vendor-model",
		modelRuntime: runtime(models),
	});
	assert.equal(result.error, undefined);
	assert.equal(result.model?.provider, "gateway");
	assert.equal(result.model?.id, "unknown/vendor-model");
});

test("known models warn when a requested thinking level is unsupported", () => {
	const result = resolveCliModel({
		cliProvider: "gateway",
		cliModel: "known-model",
		cliThinking: "high",
		modelRuntime: runtime([model("gateway", "known-model")]),
	});
	assert.equal(result.error, undefined);
	assert.equal(result.model?.id, "known-model");
	assert.match(result.warning ?? "", /unsupported/u);
});

const nvidiaUltraId = "nvidia/nemotron-3-ultra-550b-a55b";
const nvidiaSuperId = "nvidia/nemotron-3-super-120b-a12b";

test("NVIDIA startup selects shipped Nemotron 3 Ultra independently of catalog order or Super availability", async () => {
	const models = [...nvidiaProvider().getModels()];
	const ultra = models.find(value => value.id === nvidiaUltraId);
	assert.ok(ultra, "the default must exist in the shipped provider catalog");
	for (const catalog of [models, [...models].reverse(), models.filter(value => value.id !== nvidiaSuperId)]) {
		const result = await findInitialModel({
			scopedModels: [], isContinuing: false, modelRuntime: runtime(catalog, ["nvidia"]),
		});
		assert.equal(result.model, ultra);
		assert.equal(result.fallbackMessage, undefined);
	}
});

test("NVIDIA default keeps explicit CLI, scoped and saved model choices", async () => {
	const superModel = model("nvidia", nvidiaSuperId);
	const modelRuntime = runtime([model("nvidia", nvidiaUltraId), superModel], ["nvidia"]);
	for (const selection of [
		{ cliProvider: "nvidia", cliModel: nvidiaSuperId },
		{ scopedModels: [{ model: superModel }] },
		{ defaultProvider: "nvidia", defaultModelId: nvidiaSuperId },
	]) {
		const result = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime, ...selection });
		assert.equal(result.model, superModel);
	}
});

test("NVIDIA session restoration preserves saved/current models and uses Ultra only as a fallback", async () => {
	const superModel = model("nvidia", nvidiaSuperId);
	const ultra = model("nvidia", nvidiaUltraId);
	const modelRuntime = runtime([superModel, ultra], ["nvidia"]);
	const restored = await restoreModelFromSession("nvidia", nvidiaSuperId, undefined, false, modelRuntime);
	assert.equal(restored.model, superModel);
	assert.equal(restored.fallbackMessage, undefined);
	const current = await restoreModelFromSession("nvidia", "missing", superModel, false, modelRuntime);
	assert.equal(current.model, superModel);
	const fallback = await restoreModelFromSession("nvidia", "missing", undefined, false, modelRuntime);
	assert.equal(fallback.model, ultra);
	assert.ok(fallback.fallbackMessage?.includes(nvidiaUltraId));
});

test("NVIDIA startup still handles a restricted catalog or missing authentication", async () => {
	const custom = model("nvidia", "custom-nim-model");
	for (const authenticated of [["nvidia"], []]) {
		const result = await findInitialModel({
			scopedModels: [], isContinuing: false, modelRuntime: runtime([custom], authenticated),
		});
		assert.equal(result.model, authenticated.length ? custom : undefined);
	}
});
test("Codex selects a current default and rejects retired IDs without affecting API-key models", async (t) => {
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
	const codexModels = modelRuntime.getModels("openai-codex");
	t.mock.method(modelRuntime, "getAvailableSnapshot", () => codexModels);
	const initial = await findInitialModel({ isContinuing: false, scopedModels: [], modelRuntime });
	assert.equal(initial.model?.id, "gpt-6.2-sol");
	for (const id of ["gpt-5.3-codex-spark", "gpt-5.4", "gpt-5.4-mini", "gpt-5.5"]) {
		const retired = resolveCliModel({ cliProvider: "openai-codex", cliModel: id, modelRuntime });
		assert.equal(retired.model, undefined);
		assert.ok(retired.error);
	}
	assert.equal(resolveCliModel({ cliProvider: "openai", cliModel: "gpt-5.4", modelRuntime }).model?.id, "gpt-5.4");
});

test("Codex 6.3 Astra resolves offline with the sign-in window and native agent capabilities", async () => {
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
	const id = "gpt-6.3-astra";
	const expected = modelRuntime.getModel("openai-codex", id);
	assert.ok(expected, "Astra must be present without a remote catalog refresh");
	for (const selection of [{ cliProvider: "openai-codex", cliModel: id }, { cliModel: "openai-codex/" + id }]) {
		const { model, error } = resolveCliModel({ ...selection, modelRuntime, cliThinking: "high" });
		assert.equal(error, undefined);
		assert.equal(model, expected);
	}
	assert.equal(expected.api, "openai-codex-responses");
	assert.equal(expected.contextWindow, 272000);
	assert.equal(expected.maxTokens, 128000);
	assert.equal(expected.capabilities?.toolCalling, true);
	assert.equal(expected.capabilities?.inputModalities.image, true);
	assert.equal(expected.capabilities?.websocketContinuation, true);
	assert.equal(expected.capabilities?.remoteCompaction, true);
	assert.equal(expected.capabilities?.reasoning.mode, "levels");
	assert.equal(expected.thinkingLevelMap?.max, "max");
	assert.equal(parseArgs(["--thinking", "ultra"]).thinking, "ultra");
	assert.equal(clampAgentThinkingLevel(expected, "ultra"), "ultra");
	assert.deepEqual(getAgentThinkingLevels(expected).slice(-2), ["ultra", "persistent"]);
	assert.equal(parseArgs(["--thinking", "persistent"]).thinking, "persistent");
	assert.ok(getAgentThinkingLevels(expected).includes("persistent"));
	assert.equal(clampAgentThinkingLevel(expected, "persistent"), "persistent");
	assert.equal(resolveCliModel({ cliModel: id, cliProvider: "openai-codex", cliThinking: "persistent", modelRuntime }).warning, undefined);
	for (const other of [{ ...expected, id: "gpt-6.2-sol" }, { ...expected, provider: "openai" },
		{ ...expected, baseUrl: "https://fixture.invalid" }, { ...expected, api: "openai-responses" }]) {
		assert.ok(!getAgentThinkingLevels(other).includes("persistent"));
		assert.ok(!getAgentThinkingLevels(other).includes("ultra"));
		assert.equal(clampAgentThinkingLevel(other, "ultra"), "medium");
		assert.equal(clampAgentThinkingLevel(other, "persistent"), "medium");
	}
	assert.equal(expected.capabilities?.promptCache.mode, "implicit");
	assert.equal(expected.cost.cacheRead, 0.4);
	assert.equal(expected.cost.tiers?.[0]?.cacheRead, 0.8);
});

test("Astra routes distinguish published limits, usable modalities and sign-in only modes", async (t) => {
	const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
	const id = "gpt-6.3-astra";
	const codex = modelRuntime.getModel("openai-codex", id);
	const api = modelRuntime.getModel("openai", id);
	assert.ok(codex && api, "both routes must resolve from the bundled catalog");
	assert.equal(resolveCliModel({ cliModel: "openai/" + id, modelRuntime }).model, api);
	assert.equal(api.api, "openai-responses");
	assert.equal(api.contextWindow, 1_050_000);
	assert.equal(api.maxTokens, 128_000);
	assert.equal(api.capabilities?.toolCalling, true);
	assert.ok(api.compat && "supportsExplicitPromptCacheMode" in api.compat && api.compat.supportsExplicitPromptCacheMode);
	assert.deepEqual(api.capabilities?.reasoning, { mode: "levels", levels: ["low", "medium", "high", "xhigh", "max"] });
	assert.deepEqual(api.cost, codex.cost);
	assert.deepEqual(api.cost.tiers, [{ inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }]);
	assert.ok(!getAgentThinkingLevels(api).some(level => level === "ultra" || level === "persistent"));
	for (const route of [api, codex]) {
		assert.deepEqual(route.publishedLimits, {
			maxContextWindow: route === api ? 1_050_000 : 872_000, inputModalities: ["text", "image", "audio"],
		});
		assert.deepEqual(route.input, ["text", "image", "audio"]);
		assert.equal(route.capabilities?.inputModalities.audio, true);
		const single = runtime([api, codex], [route.provider]);
		assert.equal(resolveCliModel({ cliModel: id, modelRuntime: single }).model, route);
	}
	const both = runtime([api, codex], ["openai", "openai-codex"]);
	assert.match(resolveCliModel({ cliModel: id, modelRuntime: both }).error ?? "", /ambiguous/);
	const lines: string[] = [];
	t.mock.method(modelRuntime, "getAvailable", async () => [api, codex]);
	t.mock.method(console, "log", (line: string) => lines.push(line));
	await listModels(modelRuntime, id);
	assert.match(lines[1], /openai\s+gpt-6\.3-astra\s+1\.05M\s+128K/);
	assert.match(lines[2], /openai-codex\s+gpt-6\.3-astra\s+272K \(max 872K\)\s+128K/);
});
