import type { LlamaModelInfo } from "./client.ts";

/** Resolve the router's explicit draft repositories once per catalog snapshot. */
export function llamaDraftOwners(catalog: readonly LlamaModelInfo[]): Map<string, string[]> {
	const repos = new Map<string, Set<string>>();
	for (const model of catalog) {
		const args = model.status.args;
		if (model.source !== "preset" || !Array.isArray(args)) continue;
		for (let i = 0; i + 1 < args.length; i++) {
			if (args[i] !== "--hf-repo-draft" || typeof args[i + 1] !== "string") continue;
			const repo = args[i + 1].toLowerCase();
			let owners = repos.get(repo);
			if (!owners) {
				owners = new Set();
				repos.set(repo, owners);
			}
			owners.add(model.id);
		}
	}
	const drafts = new Map<string, string[]>();
	for (const model of catalog) {
		if (model.source !== "cache" && model.source !== "hf-cache") continue;
		const id = model.id.toLowerCase();
		const tag = id.indexOf(":");
		const exact = repos.get(id);
		const untagged = tag < 0 ? undefined : repos.get(id.slice(0, tag));
		if (exact && untagged) drafts.set(model.id, [...new Set([...exact, ...untagged])]);
		else if (exact) drafts.set(model.id, [...exact]);
		else if (untagged) drafts.set(model.id, [...untagged]);
	}
	return drafts;
}
