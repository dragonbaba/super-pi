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
	if (supportsCodexModes(model)) levels.push("persistent");
	return levels;
}

export function clampAgentThinkingLevel(model: Model<Api>, level: AgentLevel): AgentLevel {
	if (level === "persistent") return supportsCodexModes(model) ? level : clampThinkingLevel(model, "medium");
	return clampThinkingLevel(model, level);
}

/** Summaries and estimates use a standard effort and never inherit long-running instructions. */
export function standardReasoning(level: AgentLevel): Exclude<ModelThinkingLevel, "off"> | undefined {
	return level === "off" ? undefined : level === "persistent" ? "high" : level;
}

export function persistentDeadline(now: number, startedAt = now): number {
	const anchor = Number.isFinite(startedAt) && startedAt > 0 && startedAt <= now ? startedAt : now;
	return now - ((now - anchor) % REFRESH_MS) + BUDGET_MS;
}

export function isPersistentStep(item: unknown): boolean {
	const step = item as { role?: string; content?: { text?: unknown }[] } | undefined;
	return step?.role === "developer" && Array.isArray(step.content) &&
		typeof step.content[0]?.text === "string" && step.content[0].text.startsWith("<persistent_mode>");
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
