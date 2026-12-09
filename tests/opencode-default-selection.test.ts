import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryCredentialStore } from "../packages/ai/src/auth/credential-store.ts";
import { findInitialModel, resolveCliModel, restoreModelFromSession } from "../packages/coding-agent/src/core/model-resolver.ts";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";

for (const [provider, id] of [["opencode", "kimi-k3"], ["opencode-go", "kimi-k3.1-pro"]] as const) {
	test(`select the served ${provider} default while respecting saved and explicit choices`, async t => {
		const runtime = await ModelRuntime.create({
			credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
		});
		const models = runtime.getModels(provider);
		assert.ok(models.some(model => model.id === id));
		t.mock.method(runtime, "getAvailableSnapshot", () => models);
		t.mock.method(runtime, "hasConfiguredAuth", (candidate: string) => candidate === provider);
		const options = { modelRuntime: runtime, scopedModels: [], isContinuing: false };
		assert.equal((await findInitialModel(options)).model?.id, id);
		const fallback = await restoreModelFromSession(provider, "missing-fixture", undefined, false, runtime);
		assert.equal(fallback.model?.id, id);
		const alternative = models.find(model => model.id !== id);
		assert.ok(alternative);
		const existing = alternative.id;
		const saved = await findInitialModel({ ...options, defaultProvider: provider, defaultModelId: existing });
		assert.equal(saved.model?.id, existing);
		const explicit = await findInitialModel({ ...options, cliProvider: provider, cliModel: existing });
		assert.equal(explicit.model?.id, existing);
	});
}

test("saved and explicit DeepSeek Flash aliases select the canonical model without listing duplicates", async (t) => {
	const runtime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
	});
	t.mock.method(runtime, "hasConfiguredAuth", (candidate: string) => candidate === "deepseek");
	assert.deepEqual(runtime.getModels("deepseek").map((model) => model.id).sort(), ["deepseek-flash", "deepseek-v4-pro"]);
	const restored = await restoreModelFromSession("deepseek", "deepseek-v4-flash", undefined, false, runtime);
	assert.equal(restored.model?.id, "deepseek-flash");
	const explicit = resolveCliModel({ cliModel: "deepseek/deepseek-v4-flash-vision-exp:high", modelRuntime: runtime });
	assert.equal(explicit.model?.id, "deepseek-flash");
	assert.equal(explicit.thinkingLevel, "high");
});
