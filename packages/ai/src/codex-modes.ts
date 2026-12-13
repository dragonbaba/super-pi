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

export function persistentBudgetStart(now: number, startedAt: number, previous?: number): number {
	let anchor = Number.isFinite(startedAt) && startedAt > 0 && startedAt <= now ? startedAt : now;
	if (now - anchor < REFRESH_MS) return anchor;
	// Only a renewal within this task may advance its anchor. Missed intervals do not consume a fresh budget.
	if (previous !== undefined && previous - BUDGET_MS >= anchor && previous - BUDGET_MS <= now) anchor = previous - BUDGET_MS;
	return now - anchor >= REFRESH_MS ? now : anchor;
}

export function persistentDeadline(now: number, startedAt = now, previous?: number): number {
	return persistentBudgetStart(now, startedAt, previous) + BUDGET_MS;
}

const PERSISTENT_POLICY = "<persistent_mode>Continue this task across tool steps until complete, blocked or stopped by the user. Verify the result, pursue useful alternatives after setbacks and report any gaps. Respect the user's scope and all permissions. This budget is renewable guidance. Finish when done. These instructions expire on task completion or a change of reasoning effort.</persistent_mode>\n";
const CLOCK = "<current_time_reminder>Current UTC time ";

const ULTRA_INSTRUCTIONS = "<ultra_mode>For this step, proactively delegate independently useful work to the exposed subagent tool when it will improve results. Respect the user's constraints and all existing permissions. Prefer read-only independent tasks, keep dependent work sequential, avoid duplicates and verify results before reporting. Handle simple work yourself.</ultra_mode>";

export function ultraStep() {
	return { type: "message" as const, role: "developer" as const, content: [{ type: "input_text" as const, text: ULTRA_INSTRUCTIONS }] };
}

export function codexStepMode(item: unknown): StreamOptions["codexMode"] {
	const step = item as { role?: string; content?: { text?: unknown }[] } | undefined;
	if (step?.role !== "developer" || !Array.isArray(step.content)) return undefined;
	const text = step.content[0]?.text;
	if (text === ULTRA_INSTRUCTIONS) return "ultra";
	return typeof text === "string" && (text.startsWith("<persistent_mode>") || text.startsWith(CLOCK)) ? "persistent" : undefined;
}

/** Hooks can append developer notes. Never borrow guidance across a user, tool or history boundary. */
export function currentCodexStepIndex(input: unknown): number {
	if (!Array.isArray(input)) return -1;
	for (let i = input.length - 1; i >= 0; i--) {
		if (input[i]?.role !== "developer") break;
		if (codexStepMode(input[i])) return i;
	}
	return -1;
}

export function isPersistentClockOnly(item: unknown): boolean {
	const text = (item as ReturnType<typeof persistentStep>)?.content?.[0]?.text;
	return typeof text === "string" && text.startsWith(CLOCK);
}

export function persistentStep(now: number, deadline: number, clockOnly = false) {
	if (!Number.isFinite(now) || !Number.isFinite(deadline) || Math.abs(now) > 8.64e15 || Math.abs(deadline) > 8.64e15) {
		throw new RangeError("Invalid persistent step time");
	}
	return {
		type: "message" as const,
		role: "developer" as const,
		content: [{ type: "input_text" as const, text: `${clockOnly ? "" : PERSISTENT_POLICY}${CLOCK}${new Date(now).toISOString()}. Task deadline ${new Date(deadline).toISOString()}.</current_time_reminder>` }],
	};
}

/** A journal suffix can start mid-budget after compaction. Restore its first policy without mutating the journal. */
export function ensurePersistentPolicy(item: unknown): unknown {
	const step = item as ReturnType<typeof persistentStep>;
	const text = step?.content?.[0]?.text;
	if (!isPersistentClockOnly(step)) return item;
	return { ...step, content: [{ type: "input_text", text: PERSISTENT_POLICY + text }] };
}
