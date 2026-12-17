import assert from "node:assert/strict";
import test from "node:test";
import { streamSimple } from "../packages/ai/src/api/openai-completions.ts";
import { getSupportedThinkingLevels } from "../packages/ai/src/models.ts";
import { qwenTokenPlanProvider } from "../packages/ai/src/providers/qwen-token-plan.ts";
import { qwenTokenPlanCnProvider } from "../packages/ai/src/providers/qwen-token-plan-cn.ts";
import { qwenTokenPlanIndividualProvider } from "../packages/ai/src/providers/qwen-token-plan-individual.ts";
import type { Model, SimpleStreamOptions } from "../packages/ai/src/types.ts";
import { catalogFixtures, generateCatalog } from "./fixtures/catalog-generator.ts";

type ChatModel = Model<"openai-completions">;
const providers = [qwenTokenPlanProvider(), qwenTokenPlanCnProvider(), qwenTokenPlanIndividualProvider()];

async function wire(model: ChatModel, options: SimpleStreamOptions) {
	let sent: Record<string, unknown> | undefined;
	const result = await streamSimple(model, { messages: [{ role: "user", content: "Hi", timestamp: 0 }] }, {
		apiKey: "fixture", maxTokens: 20000, ...options,
		fetch: async (_url, init) => {
			sent = JSON.parse(String(init?.body));
			return new Response('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "content-type": "text/event-stream" } });
		},
	}).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.ok(sent);
	return sent;
}

test("Token Plan sends budgets only for ranged toggles and keeps off independent of effort", async () => {
	let toggles = 0;
	for (const provider of providers) {
		for (const model of provider.getModels()) {
			const levels = getSupportedThinkingLevels(model);
			const enabled = await wire(model, { reasoning: "medium" });
			assert.equal(enabled.thinking_token_budget, undefined);
			if (["qwen3.6-flash", "qwen3.6-plus", "qwen3.7-plus", "qwen3.7-max"].includes(model.id)) {
				toggles++;
				assert.equal(enabled.thinking_budget, 8192, model.id);
				assert.equal(enabled.reasoning_effort, undefined);
			} else assert.equal(enabled.thinking_budget, undefined, model.id);
			if (model.id.startsWith("qwen3.8-")) {
				assert.equal(enabled.reasoning_effort, "medium");
				assert.equal((await wire(model, { reasoning: "xhigh" })).reasoning_effort, "xhigh");
			}
			if (model.id.startsWith("deepseek-v4") || model.id.startsWith("qwen3.")) assert.ok(levels.includes("off"));
			if (model.id === "glm-5.2" || model.id === "glm-5.3") assert.equal(levels.includes("off"), false);
			if (levels.includes("off")) {
				const disabled = await wire(model, {});
				assert.equal(disabled.enable_thinking, false);
				assert.equal(disabled.thinking_budget, undefined);
				assert.equal(disabled.reasoning_effort, undefined);
			}
		}
	}
	assert.equal(toggles, 11);
});

test("explicit budget field, answer reserve, legacy vLLM and effort exclusion at final serialization", async () => {
	const base = providers[0].getModels().find(m => m.id === "qwen3.7-max")!;
	const medium = { reasoning: "medium" as const };
	const custom = await wire(base, { ...medium, thinkingBudgets: { medium: 3000 }, maxTokens: 3072 });
	assert.equal(custom.thinking_budget, 2048);
	assert.equal((await wire(base, { ...medium, maxTokens: 1024 })).thinking_budget, undefined);
	assert.equal((await wire(base, { ...medium, thinkingBudgets: { medium: 999 } })).thinking_budget, 999);
	const legacy: ChatModel = { ...base, provider: "fixture", compat: { thinkingFormat: "chat-template", supportsThinkingTokenBudget: true } };
	assert.equal((await wire(legacy, medium)).thinking_token_budget, 8192);
	const localQwen: ChatModel = { ...legacy, compat: {
		thinkingFormat: "qwen", supportsReasoningEffort: true, supportsThinkingTokenBudget: true,
	} };
	const capped = await wire(localQwen, medium);
	assert.equal(capped.reasoning_effort, "medium");
	assert.equal(capped.thinking_token_budget, 8192);
	assert.equal(capped.thinking_budget, undefined);
	const localOff = await wire(localQwen, {});
	assert.equal(localOff.thinking_token_budget, undefined);
	assert.equal(localOff.reasoning_effort, undefined);
	assert.equal(localOff.enable_thinking, false);
	const explicit = await wire({ ...legacy, compat: { ...legacy.compat, thinkingTokenBudgetField: "thinking_budget" } }, medium);
	assert.equal(explicit.thinking_token_budget, undefined);
	assert.equal(explicit.thinking_budget, 8192);
	const both: ChatModel = { ...base, compat: { ...base.compat, supportsReasoningEffort: true } };
	const hostile = { enable_thinking: false, thinking_budget: 123, thinking_token_budget: 123, reasoning_effort: "max" };
	const enabled = await wire(both, { ...medium, samplingParams: hostile });
	assert.equal(enabled.reasoning_effort, "medium");
	assert.equal(enabled.enable_thinking, true);
	assert.equal(enabled.thinking_budget, undefined);
	assert.equal(enabled.thinking_token_budget, undefined);
	const off = await wire(base, { samplingParams: { ...hostile, enable_thinking: true } });
	assert.equal(off.enable_thinking, false);
	assert.equal(off.thinking_budget, undefined);
});

test("catalog generation prefers reported effort, preserving toggle and requiring a budget range", async () => {
	const fixtures = catalogFixtures();
	const source = fixtures["https://models.dev/api.json"]["alibaba-token-plan"].models;
	const template = { ...source["qwen3.8-max"], reasoning: true };
	const toggle = { type: "toggle" }, budget = { type: "budget_tokens", max: 131072 };
	for (const [id, options] of Object.entries({
		"qwen3.7-max": [toggle, budget],
		"qwen3.8-max": [toggle, budget, { type: "effort", values: ["low", "medium", "xhigh"] }],
		"glm-5.2": [{ type: "effort", values: ["high", "max"] }],
		"kimi-k2.5": [toggle, { type: "budget_tokens" }],
	})) source[id] = { ...template, id, reasoning_options: options };
	const catalog = (await generateCatalog(fixtures))["qwen-token-plan"] as Record<string, ChatModel>;
	assert.equal(catalog["qwen3.7-max"].compat?.thinkingTokenBudgetField, "thinking_budget");
	assert.equal(catalog["kimi-k2.5"].compat?.thinkingTokenBudgetField, undefined);
	assert.equal(catalog["qwen3.8-max"].compat?.thinkingTokenBudgetField, undefined);
	assert.deepEqual(getSupportedThinkingLevels(catalog["qwen3.8-max"]), ["off", "low", "medium", "xhigh"]);
	assert.deepEqual(getSupportedThinkingLevels(catalog["glm-5.2"]), ["high", "max"]);
});
