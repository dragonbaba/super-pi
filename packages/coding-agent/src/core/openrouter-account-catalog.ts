import { isCommandConfigValue, resolveConfigValue } from "./resolve-config-value.ts";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { Api, Model, Provider } from "@super-pi/ai";
import { OPENROUTER_BASE_URL, personalizeOpenRouterCatalog } from "@super-pi/ai/providers/openrouter-user-models";

// Compare the local configuration before exposing an earlier selection during
// recomposition. Never run a key command to recover an unverified identity.
function localScope(baseUrl: string, apiKey: string | undefined): string | undefined {
	if (apiKey !== undefined && isCommandConfigValue(apiKey)) return undefined;
	const key = apiKey === undefined ? process.env.OPENROUTER_API_KEY : resolveConfigValue(apiKey);
	return createHash("sha256").update(baseUrl).update(apiKey === undefined ? "\0env" : "\0config")
		.update("\0").update(key ?? "").digest("hex");
}

interface AccountSnapshot {
	scope?: string;
	identity: string;
	baseline: readonly Model<Api>[];
	models: readonly Model<Api>[];
	checkedAt: number;
}

const ACCOUNT_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;

function sameInventory(previous: readonly Model<Api>[], current: readonly Model<Api>[]): boolean {
	if (previous === current) return true;
	if (previous.length !== current.length) return false;
	for (let i = 0; i < current.length; i++) {
		if (current[i] !== previous[i] && !isDeepStrictEqual(current[i], previous[i])) return false;
	}
	return true;
}

/** One private snapshot per runtime. Public inventory alone goes through ModelsStore. */
export class OpenRouterAccountCatalog {
	private snapshot?: AccountSnapshot;

	clear(): void {
		this.snapshot = undefined;
	}

	wrap(provider: Provider, endpoint?: string, apiKey?: string): Provider {
		const baseUrl = (endpoint ?? provider.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/+$/, "");
		const scope = localScope(baseUrl, apiKey);
		if (!scope || this.snapshot?.scope !== scope) this.clear();
		let activeIdentity = this.snapshot?.identity;
		return {
			...provider,
			accountCatalog: this.snapshot ? "local" : "online",
			getModels: () => activeIdentity && activeIdentity === this.snapshot?.identity
				? this.snapshot.models : provider.getModels(),
			refreshModels: async context => {
				const { credential, signal } = context;
				const key = credential?.type === "oauth" ? credential.access : credential?.key;
				const identity = key ? createHash("sha256").update(baseUrl).update("\0").update(key).digest("hex") : undefined;
				const previous = identity && this.snapshot?.identity === identity ? this.snapshot : undefined;
				if (!await context.publish({ update: () => {
					activeIdentity = identity;
					if (!previous) this.clear();
				} })) return;
				// Public metadata and the private filter are independent. Keep the public error visible.
				let inventoryError: unknown;
				try {
					await provider.refreshModels?.(context);
				} catch (error) {
					if (signal.aborted || !identity || !context.allowNetwork) throw error;
					inventoryError = error;
				}
				if (!context.allowNetwork || !identity || signal.aborted) return;
				const baseline = provider.getModels();
				const fresh = previous && Date.now() - previous.checkedAt < ACCOUNT_REFRESH_INTERVAL_MS &&
					sameInventory(previous.baseline, baseline);
				if (context.force || !fresh) {
					const models = await personalizeOpenRouterCatalog(baseline, { credential, signal, baseUrl });
					await context.publish({ update: () => {
						this.snapshot = models === baseline ? undefined : { scope, identity, baseline, models, checkedAt: Date.now() };
					} });
				}
				if (inventoryError) throw inventoryError;
			},
		};
	}
}
