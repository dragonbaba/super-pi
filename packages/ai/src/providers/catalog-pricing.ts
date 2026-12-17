import type { ModelCost } from "../types.ts";

export function threshold(value: number | undefined): value is number {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export interface OpenRouterPricingOverride {
	min_prompt_tokens?: number;
	utc_start?: number;
	utc_end?: number;
	utc_days?: string[];
	prompt?: string;
	completion?: string;
	input_cache_read?: string;
	input_cache_write?: string;
}
export interface OpenRouterPricing {
	prompt?: string;
	completion?: string;
	input_cache_read?: string;
	input_cache_write?: string;
	overrides?: OpenRouterPricingOverride[];
}

export function perMillion(value: string | number | undefined, fallback = 0): number {
	if (value === undefined || value === "") return fallback;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) ? Number((parsed * 1_000_000).toFixed(6)) : fallback;
}

export function getOpenRouterCost(pricing: OpenRouterPricing | undefined): ModelCost {
	const result: ModelCost = {
		input: perMillion(pricing?.prompt),
		output: perMillion(pricing?.completion),
		cacheRead: perMillion(pricing?.input_cache_read),
		cacheWrite: perMillion(pricing?.input_cache_write),
	};
	if (!pricing?.overrides) return result;
	for (const override of pricing.overrides) {
		// The catalog's prompt thresholds use the same strict-above convention as
		// ModelCost. Time-dependent prices cannot be represented by that type.
		if (!threshold(override.min_prompt_tokens) || override.utc_start !== undefined ||
			override.utc_end !== undefined || override.utc_days !== undefined) continue;
		(result.tiers ??= []).push({
			inputTokensAbove: override.min_prompt_tokens,
			input: perMillion(override.prompt, result.input),
			output: perMillion(override.completion, result.output),
			cacheRead: perMillion(override.input_cache_read, result.cacheRead),
			cacheWrite: perMillion(override.input_cache_write, result.cacheWrite),
		});
	}
	return result;
}
