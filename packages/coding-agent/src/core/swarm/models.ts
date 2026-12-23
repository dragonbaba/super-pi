import { getSupportedThinkingLevels, type Api, type Model } from "@super-pi/ai";
import type { ModelRuntime } from "../model-runtime.ts";
import { CAPABILITIES, loadSwarmPool, modelIdentity, saveSwarmPool, type RouteChoice } from "./pool.ts";
import { HARD_MAX_CONCURRENT } from "../tasks/limits.ts";
import { supportsWorkerApi } from "./protocol.ts";

/** The standard selector uses provider/id. Never let an ambiguous display id authorize a different endpoint. */
export function modelSelection(agentDir: string, primary: Model<Api>, runtime: ModelRuntime, assertCurrent: () => void) {
	const saved = loadSwarmPool(agentDir);
	const choices = new Map<string, RouteChoice>();
	for (const route of saved ?? []) choices.set(route.identity, route);
	const visible = new Map<string, Model<Api> | undefined>();
	for (const model of runtime.getAvailableSnapshot()) {
		if (!supportsWorkerApi(model.api)) continue;
		const name = model.provider + "/" + model.id;
		visible.set(name, visible.has(name) ? undefined : model);
	}
	const allModels: Model<Api>[] = [], enabledModelIds: string[] = [];
	const entries = new Map<string, RouteChoice>();
	const pinned = new Set(choices.keys());
	const current = modelIdentity(primary);
	for (const [name, model] of visible) {
		if (!model) continue;
		const identity = modelIdentity(model), route = choices.get(identity);
		pinned.delete(identity);
		allModels.push(model);
		if (route || !saved && identity === current) enabledModelIds.push(name);
		entries.set(name, route ?? { id: "route-" + identity.slice(0, 12), identity, allowedUses: CAPABILITIES,
			allowedThinking: getSupportedThinkingLevels(model), maxConcurrent: HARD_MAX_CONCURRENT });
	}
	// The selector renders unavailable entries and lets the user explicitly remove them.
	const availableNames = Array.from(entries.keys());
	for (const id of pinned) {
		const route = choices.get(id)!;
		const key = "[unavailable] " + route.id;
		entries.set(key, route);
		enabledModelIds.push(key);
	}
	return {
		allModels, enabledModelIds,
		save(ids: string[] | null) {
			assertCurrent();
			if (JSON.stringify(loadSwarmPool(agentDir)) !== JSON.stringify(saved)) throw Error("Swarm model settings changed. Reopen the selector.");
			const selected: RouteChoice[] = [];
			for (const id of ids ?? availableNames) {
				const choice = entries.get(id);
				if (!choice) throw Error("Unknown Swarm route");
				selected.push(choice);
			}
			saveSwarmPool(agentDir, selected);
		},
	};
}
