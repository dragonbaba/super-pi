import type { Api, Model } from "../src/types.ts";

/** Foundry has its own limits, rates and request dialect for this deployment. */
export function addAzureFoundryModels(models: Model<Api>[]): void {
	if (models.some(model => model.provider === "azure-openai-responses" && model.id === "deepseek-v4-pro")) return;
	models.push({
		id: "deepseek-v4-pro",
		name: "DeepSeek V4 Pro",
		api: "openai-completions",
		provider: "azure-openai-responses",
		baseUrl: "",
		reasoning: true,
		input: ["text"],
		// Fixed upstream v1.1.0 snapshot: Azure US data zone, checked 2026-09-16.
		cost: { input: 1.925, output: 3.828, cacheRead: 0.165, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 384000,
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsStrictMode: true,
			supportsMidConvoSystemMessages: true,
			supportsReasoningEffort: true,
			requiresReasoningContentOnAssistantMessages: true,
			thinkingFormat: "openai",
			supportsLongCacheRetention: false,
		},
		thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
	});
}
