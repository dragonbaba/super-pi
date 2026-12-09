import {
	type Api,
	MODELS_STORE_PROFILE_REVISION,
	type Model,
	type ModelsStoreEntry,
	type Provider,
	isSelectableCatalogModel,
	legacyRuntimeProfileDiagnostics,
	replacesBundledCatalog,
	stripModelProfileMetadata,
	stripModelRuntimeProfile,
	withModelProfile,
} from "@super-pi/ai";
import { VERSION } from "../config.ts";
import { fetchWithRetry } from "../utils/management-http.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import { mergeCatalogModels } from "./model-catalog-merge.ts";

const DEFAULT_CATALOG_BASE_URL = "https://pi.dev";
// Keep each provider request inside the caller's aggregate refresh budget. A slow
// catalog must fail independently instead of aborting every provider refresh.
const REMOTE_CATALOG_REQUEST_TIMEOUT_MS = 10_000;
const REMOTE_CATALOG_MAX_RETRIES = 1;
export const REMOTE_CATALOG_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
// The bundled generator checks these providers' public inventories directly.
// An older secondary feed must not add back rows absent from that inventory.
const DIRECT_INVENTORY_PROVIDERS = new Set(["nvidia", "openrouter", "vercel-ai-gateway"]);

function parseCatalog(providerId: string, value: unknown): Model<Api>[] {
	const entries = Array.isArray(value)
		? value
		: typeof value === "object" && value !== null && "models" in value && Array.isArray(value.models)
			? value.models
			: typeof value === "object" && value !== null
				? Object.values(value)
				: undefined;
	if (!entries) throw new Error(`Invalid model catalog for provider "${providerId}"`);
	return entries
		.filter((entry): entry is Model<Api> => typeof entry === "object" && entry !== null && "id" in entry)
		.map((model) => stripModelProfileMetadata({ ...model, provider: providerId }));
}

function remoteModelId(provider: Provider, model: Model<Api>): string {
	// Old cached and newly downloaded catalogs can still carry models.dev's
	// dotted Claude IDs. Canonicalize before precedence checks and merging;
	// provider profile hooks also run on user-defined models and are too broad.
	if (
		provider.id === "cloudflare-ai-gateway" &&
		model.api === "anthropic-messages" &&
		model.id.startsWith("claude-") &&
		model.id.includes(".")
	) {
		return model.id.replaceAll(".", "-");
	}
	return model.id;
}

function profileRemoteModel(provider: Provider, model: Model<Api>, legacyRuntimeProfile = false): Model<Api> {
	const legacyDiagnostics = legacyRuntimeProfile ? legacyRuntimeProfileDiagnostics(model) : undefined;
	const raw = legacyRuntimeProfile
		? stripModelRuntimeProfile(model)
		: stripModelProfileMetadata(model);
	raw.id = remoteModelId(provider, raw);
	const enriched = provider.profileModel?.(raw) ?? raw;
	return withModelProfile(enriched, "provider-catalog", {
		costKnown: enriched.costKnown ?? true,
		diagnostics: legacyDiagnostics,
	});
}

function remoteModels(
	provider: Provider,
	entry: ModelsStoreEntry | undefined,
	localGeneratedAt: number | undefined,
): readonly Model<Api>[] {
	if (!entry) return [];
	if (localGeneratedAt !== undefined && (entry.lastModified === undefined || entry.lastModified <= localGeneratedAt)) {
		// A newer bundle can correct existing definitions without containing every
		// remote model. Keep remote-only IDs; stale overlaps must not undo fixes.
		// This index is refresh-local, and canonical IDs prevent renamed aliases
		// from bypassing the built-in definition's precedence.
		const builtinIds = new Set<string>();
		for (const model of provider.getModels()) builtinIds.add(model.id);
		return entry.models.filter((model) =>
			model.provider === provider.id && !builtinIds.has(remoteModelId(provider, model)));
	}
	return entry.models;
}

/** Refresh a static built-in provider from the persisted pi.dev catalog. */
export function withRemoteCatalog(
	provider: Provider,
	catalogBaseUrl: string = DEFAULT_CATALOG_BASE_URL,
	localGeneratedAt?: number,
): Provider {
	// These providers publish complete chat catalogs. A retired ID must disappear
	// when a newer snapshot supersedes the bundled one.
	const isZen = provider.id === "opencode";
	const replacesBaseline = replacesBundledCatalog(provider.id);
	const needsNewerOverlay = replacesBaseline || DIRECT_INVENTORY_PROVIDERS.has(provider.id);
	let dynamicModels: readonly Model<Api>[] = [];
	let mergedModels: readonly Model<Api>[] | undefined;

	function selectRemoteModels(entry: ModelsStoreEntry | undefined): readonly Model<Api>[] {
		if (needsNewerOverlay && (entry?.lastModified === undefined || entry.lastModified <= (localGeneratedAt ?? 0))) {
			return [];
		}
		if (!replacesBaseline) {
			return remoteModels(provider, entry, localGeneratedAt).filter((model) => isSelectableCatalogModel(provider.id, model.id));
		}
		return entry?.models.filter((model) =>
			model.provider === provider.id &&
			isSelectableCatalogModel(provider.id, model.id) &&
			(!isZen || model.costKnown === false || model.cost?.input !== 0 || model.cost?.output !== 0)
		) ?? [];
	}

	return {
		...provider,
		publicCatalog: provider.refreshModels === undefined,
		getModels: () => replacesBaseline
			? (dynamicModels.length > 0 ? dynamicModels : provider.getModels())
			: (mergedModels ??= mergeCatalogModels(provider.getModels(), dynamicModels)),
		refreshModels: async (context) => {
			const stored = context.stored;
			const legacyRuntimeProfile = stored !== undefined && stored.profileRevision !== MODELS_STORE_PROFILE_REVISION;
			const restored = selectRemoteModels(stored)
				.filter((model) => model.provider === provider.id)
				.map((model) => profileRemoteModel(provider, model, legacyRuntimeProfile));
			if (
				!(await context.publish({
					persist:
						stored && legacyRuntimeProfile ? stored : undefined,
					migrateLegacyProfile: legacyRuntimeProfile,
					update: () => {
						dynamicModels = restored;
						mergedModels = undefined;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			if (
				!context.force &&
				stored?.checkedAt !== undefined &&
				stored.lastModified !== undefined &&
				Date.now() - stored.checkedAt < REMOTE_CATALOG_REFRESH_INTERVAL_MS
			) {
				return;
			}

			// Only revalidate when a cached body backs the validator, so a 304 can never
			// leave the overlay empty.
			const validator = stored?.models.length ? stored.etag : undefined;
			const url = new URL(`/api/models/providers/${encodeURIComponent(provider.id)}`, catalogBaseUrl);
			const response = await fetchWithRetry(
				url,
				{
					headers: {
						accept: "application/json",
						// The catalog endpoint serves an older snapshot to pi/ clients.
						"User-Agent": getPiUserAgent(VERSION, "superpi"),
						...(validator ? { "if-none-match": validator } : {}),
					},
					signal: context.signal,
				},
				{
					timeoutMs: REMOTE_CATALOG_REQUEST_TIMEOUT_MS,
					maxRetries: REMOTE_CATALOG_MAX_RETRIES,
				},
			);
			if (context.signal.aborted) return;
			const checkedAt = Date.now();
			// Unchanged: dynamicModels already holds the stored overlay, so only the
			// freshness window moves.
			if (response.status === 304 && stored) {
				await context.publish({ persist: { ...stored, checkedAt } });
				return;
			}
			if (response.status === 404 || response.status === 501) {
				if (replacesBaseline) {
					// An unavailable feed is not a new authoritative snapshot.
					throw new Error(`Model catalog request failed for ${provider.id}: ${response.status}`);
				}
				await context.publish({
					persist: {
						...(stored ?? { models: [] }),
						models: [],
						checkedAt,
						lastModified: 0,
						etag: undefined,
					},
					update: () => {
						dynamicModels = [];
						mergedModels = undefined;
					},
				});
				return;
			}
			if (!response.ok) {
				// Leave the last successful check and its validator in place.
				throw new Error(`Model catalog request failed for ${provider.id}: ${response.status}`);
			}
			const rawRefreshed = parseCatalog(provider.id, await response.json());
			const lastModified = Date.parse(response.headers.get("last-modified") ?? "");
			if (context.signal.aborted) return;
			const entry = {
				models: rawRefreshed,
				checkedAt,
				lastModified: Number.isNaN(lastModified) ? 0 : lastModified,
				etag: response.headers.get("etag") ?? undefined,
			};
			const selected = selectRemoteModels(entry);
			if (replacesBaseline && (rawRefreshed.length === 0 || entry.lastModified === 0 ||
				(entry.lastModified > (localGeneratedAt ?? 0) && selected.length === 0))) {
				throw new Error(`Incomplete model catalog for ${provider.id}`);
			}
			if (replacesBaseline && stored && entry.lastModified < (stored.lastModified ?? 0)) {
				await context.publish({ persist: { ...stored, checkedAt } });
				return;
			}
			const published = selected.map((model) => profileRemoteModel(provider, model));
			await context.publish({
				persist: entry,
				update: () => {
					dynamicModels = published;
					mergedModels = undefined;
				},
			});
		},
	};
}
