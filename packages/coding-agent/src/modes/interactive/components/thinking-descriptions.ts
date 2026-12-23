import type { ThinkingLevel } from "@super-pi/agent-core";

export const THINKING_DESCRIPTIONS: Readonly<Record<ThinkingLevel, string>> = {
	off: "No reasoning",
	minimal: "Very brief reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Extra-high reasoning",
	max: "Maximum reasoning",
	ultra: "Extra-high reasoning · proactive delegation when subagent is active",
	persistent: "∞ Persistent · keep working and verifying with a renewable 24h budget",
};
