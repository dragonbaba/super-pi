import type { ThinkingLevel, ThinkingLevelMap } from "../src/types.ts";

export type ModelsDevReasoningOption =
	| { type: "toggle" }
	| {
			type: "effort";
			values: Array<"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "default" | null>;
	  }
	| { type: "budget_tokens"; min?: number; max?: number };

const THINKING_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Converts models.dev verified effort values into Pi's selectable thinking levels.
 * Values without a Pi equivalent (`default` and JSON `null`) are intentionally
 * omitted.
 */
export function getEffortThinkingLevelMap(options: readonly ModelsDevReasoningOption[]): ThinkingLevelMap | undefined {
	const effortValues = options.flatMap((option) => (option.type === "effort" ? option.values : []));
	if (effortValues.length === 0) return undefined;

	const supported = new Set(effortValues);
	if (!THINKING_LEVELS.some((level) => supported.has(level)) && !supported.has("none")) return undefined;

	const map: ThinkingLevelMap = { off: supported.has("none") ? "none" : null };
	for (const level of THINKING_LEVELS) {
		map[level] = supported.has(level) ? level : null;
	}
	return map;
}

/** Token Plan has an independent enable_thinking toggle. Effort and thinking_budget are exclusive. */
export function qwenPlanReasoning(id: string, options: readonly ModelsDevReasoningOption[]) {
	const effort = getEffortThinkingLevelMap(options);
	if (effort) {
		if (effort.off === null && options.some(option => option.type === "toggle")) effort.off = undefined;
		return { thinkingLevelMap: effort };
	}
	// Older sources omit effort metadata for GLM-5.1 and retired DeepSeek V4 entries.
	if (id === "glm-5.1" || (options.length === 0 && id.startsWith("deepseek-v4"))) {
		return { thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "max" } };
	}
	const ranged = options.some(option => option.type === "budget_tokens" && option.max !== undefined && option.max > 0);
	return ranged ? { thinkingTokenBudgetField: "thinking_budget" as const } : {};
}
