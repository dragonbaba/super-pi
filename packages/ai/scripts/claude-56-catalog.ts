import type { Api, Model } from "../src/types.ts";

/** Direct Claude API only. Do not synthesize third-party deployments. */
export function ensureClaude56CatalogModels(models: Model<Api>[]): void {
	for (const family of ["opus", "sonnet"]) {
		const id = "claude-" + family + "-5-6";
		const existing = models.find(model => model.provider === "anthropic" && model.id === id);
		const opus = family === "opus";
		const model: Model<"anthropic-messages"> = {
			id, name: opus ? "Claude Opus 5.6" : "Claude Sonnet 5.6",
			api: "anthropic-messages", provider: "anthropic", baseUrl: "https://api.anthropic.com",
			reasoning: true, input: ["text", "image"],
			cost: opus ? { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }
				: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
			contextWindow: 1_000_000, maxTokens: 128_000,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
			compat: { forceAdaptiveThinking: true, supportsTemperature: false, supportsStrictTools: true },
		};
		if (!existing) models.push(model);
		else if (existing.api === "anthropic-messages") {
			existing.reasoning = true;
			existing.thinkingLevelMap = { ...existing.thinkingLevelMap, ...model.thinkingLevelMap };
			existing.compat = { ...existing.compat, ...model.compat };
		}
	}
}
