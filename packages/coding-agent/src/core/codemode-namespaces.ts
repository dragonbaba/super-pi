import type { AgentToolExecutionContext } from "@super-pi/agent-core";
import { DEFAULT_TIMEOUT_MS } from "@super-pi/codemode/limits";
import type { PendingToolGroup } from "./extensions/pending-namespaces.ts";

export interface NamespaceCatalog {
	groups(): PendingToolGroup[] | undefined;
	owner(name: string): symbol | undefined;
}

const PUNCTUATION = /\p{P}/gu;
function comparable(name: string): string {
	return name.toLowerCase().replace(PUNCTUATION, "");
}

function ambiguous(): never {
	throw new Error("[TOOL_NAMESPACE_AMBIGUOUS] Use an exact, active registered name from the current directory.");
}

/** One invocation owns the selection. Never switch a parked call to a new declaration. */
export class ScriptNamespaces {
	private readonly catalog: NamespaceCatalog;
	private readonly groups: readonly PendingToolGroup[];
	private readonly active: () => ReadonlyMap<string, string>;
	readonly names: string[] = [];

	constructor(catalog: NamespaceCatalog, groups: PendingToolGroup[], active: () => ReadonlyMap<string, string>) {
		this.catalog = catalog;
		this.groups = groups;
		this.active = active;
		for (const group of groups) this.names.push(group.name);
	}

	group(name: string): PendingToolGroup | string | undefined {
		if (!name.includes("__")) return;
		const active = this.active();
		if (active.has(name)) return;
		const lower = name.toLowerCase();
		let match: PendingToolGroup | undefined;
		let collision = false;
		for (const group of this.groups) {
			const prefix = group.name.toLowerCase() + "__";
			if (!lower.startsWith(prefix) || lower.length === prefix.length) continue;
			if (!match || group.name.length > match.name.length) { match = group; collision = false; }
			else if (match.name.length === group.name.length) {
				if (name.startsWith(group.name + "__")) { match = group; collision = false; }
				else if (!name.startsWith(match.name + "__")) collision = true;
			}
		}
		if (collision) ambiguous();
		if (!match) return;
		// Preserve the qualified boundary. An unrelated punctuation-stripped
		// spelling cannot shadow a pending member.
		let alias: string | undefined;
		for (const candidate of active.keys()) {
			if (candidate.toLowerCase() !== lower) continue;
			if (alias) ambiguous();
			alias = candidate;
		}
		return alias ?? match;
	}

	/** Recheck the active owner and exact name in the same turn as dispatch. */
	resolve(group: PendingToolGroup, name: string, context: AgentToolExecutionContext): string {
		const prefix = group.name + "__";
		const member = comparable(name.slice(prefix.length));
		let found: string | undefined;
		let collision = false;
		for (const candidate of this.active().keys()) {
			if (!candidate.startsWith(prefix)) continue;
			if (candidate !== name && (!member || comparable(candidate.slice(prefix.length)) !== member)) continue;
			if (!context.findTool(candidate)) continue;
			if (candidate === name) { found = candidate; collision = false; break; }
			if (found) collision = true;
			found = candidate;
		}
		if (collision) ambiguous();
		if (!found || this.catalog.owner(found) !== group.registration.owner) {
			throw new Error("[TOOL_NAMESPACE_UNAVAILABLE] No matching active tool. Check the current directory and activate an available tool before calling it.");
		}
		return found;
	}

	async documents(names: unknown[], signal: AbortSignal): Promise<Map<string, PendingToolGroup>> {
		const selected = new Map<string, PendingToolGroup>();
		const deadline = performance.now() + DEFAULT_TIMEOUT_MS;
		for (let i = 0; i < names.length; i++) {
			const name = names[i];
			if (typeof name !== "string" || selected.has(name)) continue;
			const group = this.group(name);
			if (!group) continue;
			if (typeof group === "string") { names[i] = group; continue; }
			selected.set(name, group);
			await group.registration.wait(signal, Math.max(0, deadline - performance.now()));
		}
		signal.throwIfAborted();
		return selected;
	}
}
