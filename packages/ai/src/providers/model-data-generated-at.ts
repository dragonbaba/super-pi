import modelDataManifest from "./data/.manifest.json" with { type: "json" };

/** Generation timestamp for a built-in catalog, including individually refreshed snapshots. */
export function getBuiltinModelDataGeneratedAt(providerId?: string): number | undefined {
	const byProvider = "generatedAtByProvider" in modelDataManifest
		? modelDataManifest.generatedAtByProvider as Partial<Record<string, string>>
		: undefined;
	const generatedAt = Date.parse((providerId && byProvider && Object.hasOwn(byProvider, providerId) && byProvider[providerId]) || modelDataManifest.generatedAt);
	return Number.isNaN(generatedAt) ? undefined : generatedAt;
}
