import type { ThinkingLevel } from "@super-pi/agent-core";
import { type Api, getSupportedThinkingLevels, type Model, type ModelThinkingLevel } from "@super-pi/ai";
import type { ModelRuntime } from "../model-runtime.ts";
import type { SessionPermissionMode } from "../permission-mode.ts";
import type { Capability, SwarmMember } from "./members.ts";

/** Host policy input. Only the current model and explicitly approved dynamic uses belong here.
 * Preset-only assignments must stay out of this pool, regardless of the member's display name. */
export interface SwarmRoute {
	readonly id: string;
	readonly model: Model<Api>;
	readonly family?: string;
	readonly costTier?: string;
	readonly strengths?: readonly string[];
	readonly allowedUses: readonly Capability[];
	readonly allowedThinking: readonly ThinkingLevel[];
	readonly maxConcurrent: number;
	readonly active: number;
}

export interface SwarmRoutes {
	readonly queues?: boolean;
	readonly routes: readonly SwarmRoute[];
	readonly runtime: Pick<ModelRuntime, "getAvailableSnapshot">;
}

/** Use the actual catalog entries. Never resolve an unapproved model by alias or substitute a provider. */
function currentRoutes(host: SwarmRoutes) {
	const available = host.runtime.getAvailableSnapshot();
	const catalog = host.routes.length > 1 ? new Set(available) : undefined;
	const models = new Set<string>();
	const entries = new Map<string, { route: SwarmRoute; thinking: ModelThinkingLevel[]; remaining: number }>();
	for (const route of host.routes) {
		if (catalog ? !catalog.has(route.model) : !available.includes(route.model)) continue;
		const key = routeKey(route.model);
		if (!route.id || entries.has(route.id) || models.has(key)) throw Error("Ambiguous Swarm route");
		if (!Number.isSafeInteger(route.maxConcurrent) || route.maxConcurrent < 1 ||
			!Number.isSafeInteger(route.active) || route.active < 0) throw Error("Invalid Swarm route capacity");
		const supported = getSupportedThinkingLevels(route.model);
		const thinking: ModelThinkingLevel[] = [];
		for (const level of route.allowedThinking) {
			if (level !== "ultra" && level !== "persistent" && supported.includes(level) && !thinking.includes(level)) thinking.push(level);
		}
		entries.set(route.id, { route, thinking, remaining: Math.max(0, route.maxConcurrent - route.active) });
		models.add(key);
	}
	return entries;
}

/** Explicit projection. Model objects can contain credential headers and private transport metadata. */
export function visibleModels(host: SwarmRoutes & { readonly mode: SessionPermissionMode }) {
	const result = [];
	for (const { route, thinking, remaining } of currentRoutes(host).values()) {
		if (!route.allowedUses.length || !thinking.length) continue;
		const allowedUses: Capability[] = [];
		for (const use of route.allowedUses) {
			if (use !== "implementer" || host.mode !== "read-only") allowedUses.push(use);
		}
		if (!allowedUses.length) continue;
		result.push({ route: route.id, provider: route.model.provider, model: route.model.id, family: route.family ?? "unknown",
			...(route.costTier ? { costTier: route.costTier } : {}), ...(route.strengths ? { strengths: route.strengths } : {}),
			allowedThinking: thinking, allowedUses, maxConcurrent: route.maxConcurrent, remaining });
	}
	return result;
}

/** Whole-batch check only. The scheduler must reserve live capacity before dispatch. */
export function checkRoutes(host: SwarmRoutes, members: readonly SwarmMember[]) {
	const routes = currentRoutes(host);
	const bindings = [];
	for (const member of members) {
		const entry = routes.get(member.route);
		if (!entry || !entry.route.allowedUses.includes(member.capability)) throw Error("Unavailable or unauthorized Swarm route");
		const thinking = member.thinkingLevel ?? entry.thinking[0];
		if (!thinking || thinking === "ultra" || thinking === "persistent" || !entry.thinking.includes(thinking))
			throw Error("Unsupported or unauthorized thinking level");
		if (!host.queues && --entry.remaining < 0) throw Error("Swarm route capacity exceeded");
		const model = entry.route.model;
		bindings.push(Object.freeze({ model, thinking, key: routeKey(model), maxConcurrent: entry.route.maxConcurrent,
			canImplement: entry.route.allowedUses.includes("implementer") }));
	}
	return Object.freeze(bindings);
}

export function routeKey(model: Model<Api>): string {
	return JSON.stringify([model.provider, model.id, model.api, model.baseUrl]);
}
