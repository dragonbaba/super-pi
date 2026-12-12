import { getModelCapabilities } from "./model-capabilities.ts";
import { clampThinkingLevel, getSupportedThinkingLevels } from "./models.ts";
import type { Api, Model, ModelThinkingLevel, StreamOptions } from "./types.ts";

type AgentLevel = ModelThinkingLevel | NonNullable<StreamOptions["codexMode"]>;

// The ChatGPT catalog's Persistent budget is renewable guidance, not a process timeout.
const REFRESH_MS = 12 * 60 * 60 * 1000;
const BUDGET_MS = 24 * 60 * 60 * 1000;

export function supportsCodexModes(model: Model<Api>): boolean {
	if (model.api !== "openai-codex-responses" || model.provider !== "openai-codex" ||
		model.id !== "gpt-6.3-astra" || model.baseUrl !== "https://chatgpt.com/backend-api") return false;
	const reasoning = getModelCapabilities(model).reasoning;
	const compat = model.compat as Model<"openai-codex-responses">["compat"];
	return compat?.supportsMidConvoEffort === true && compat.supportsDeveloperRole !== false &&
		model.reasoning && reasoning.mode !== "none" && reasoning.levels.includes("xhigh");
}

export function getAgentThinkingLevels(model: Model<Api>): AgentLevel[] {
	const levels: AgentLevel[] = getSupportedThinkingLevels(model);
	if (supportsCodexModes(model)) levels.push("ultra", "persistent");
	return levels;
}

export function clampAgentThinkingLevel(model: Model<Api>, level: AgentLevel): AgentLevel {
	if (level === "persistent" || level === "ultra") return supportsCodexModes(model) ? level : clampThinkingLevel(model, "medium");
	return clampThinkingLevel(model, level);
}

export function codexAgentMode(level: AgentLevel): StreamOptions["codexMode"] {
	return level === "persistent" || level === "ultra" ? level : undefined;
}

/** Summaries and estimates use a standard effort and never inherit long-running instructions. */
export function standardReasoning(level: AgentLevel): Exclude<ModelThinkingLevel, "off"> | undefined {
	return level === "off" ? undefined : level === "persistent" ? "high" : level === "ultra" ? "xhigh" : level;
}

export function persistentDeadline(now: number, startedAt = now): number {
	const anchor = Number.isFinite(startedAt) && startedAt > 0 && startedAt <= now ? startedAt : now;
	return now - ((now - anchor) % REFRESH_MS) + BUDGET_MS;
}

const ULTRA_INSTRUCTIONS = "<ultra_mode>For this step, proactively delegate independently useful work to the exposed subagent tool when it will improve results. Respect the user's constraints and all existing permissions. Prefer read-only independent tasks, keep dependent work sequential, avoid duplicates and verify results before reporting. Handle simple work yourself.</ultra_mode>";

export function ultraStep() {
	return { type: "message" as const, role: "developer" as const, content: [{ type: "input_text" as const, text: ULTRA_INSTRUCTIONS }] };
}

export function codexStepMode(item: unknown): StreamOptions["codexMode"] {
	const step = item as { role?: string; content?: { text?: unknown }[] } | undefined;
	if (step?.role !== "developer" || !Array.isArray(step.content)) return undefined;
	const text = step.content[0]?.text;
	if (text === ULTRA_INSTRUCTIONS) return "ultra";
	return typeof text === "string" && text.startsWith("<persistent_mode>") ? "persistent" : undefined;
}

export function persistentStep(now: number, deadline: number) {
	if (!Number.isFinite(now) || !Number.isFinite(deadline) || Math.abs(now) > 8.64e15 || Math.abs(deadline) > 8.64e15) {
		throw new RangeError("Invalid persistent step time");
	}
	return {
		type: "message" as const,
		role: "developer" as const,
		content: [{ type: "input_text" as const, text: `<persistent_mode>For this step, keep working within the user's scope and permissions. Complete and verify any useful remaining work before finishing. Stop when done, blocked, or asked to stop. Current UTC time ${new Date(now).toISOString()}. Task deadline ${new Date(deadline).toISOString()}.</persistent_mode>` }],
	};
}
