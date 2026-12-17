import { withModelProfile } from "../model-capabilities.ts";
import type { Api, Model } from "../types.ts";
import type { RefreshModelsContext } from "../models.ts";
import { getOpenRouterCost, type OpenRouterPricing } from "./catalog-pricing.ts";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const REQUEST_TIMEOUT_MS = 15_000;

interface AccountRow {
	id: string;
	context_length?: number;
	top_provider?: { context_length?: number; max_completion_tokens?: number };
	pricing?: OpenRouterPricing;
}

function positive(value: number | undefined): number | undefined {
	return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function project(model: Model<Api>, row: AccountRow): Model<Api> {
	const pricing = row.pricing;
	const cost = pricing && pricing.prompt != null && pricing.completion != null &&
		pricing.prompt !== "" && pricing.completion !== "" &&
		Number.isFinite(Number(pricing.prompt)) && Number.isFinite(Number(pricing.completion))
		? getOpenRouterCost(pricing) : undefined;
	const contextWindow = positive(row.top_provider?.context_length) ?? positive(row.context_length) ?? model.contextWindow;
	const maxTokens = positive(row.top_provider?.max_completion_tokens) ?? model.maxTokens;
	const priced = cost && cost.input >= 0 && cost.output >= 0;
	return withModelProfile({
		...model, contextWindow, maxTokens,
		capabilities: model.capabilities && { ...model.capabilities, contextWindow, maxOutputTokens: maxTokens },
		cost: priced ? cost : model.cost,
	}, model.profileSource ?? "provider-catalog", {
		costKnown: priced ? true : model.costKnown, diagnostics: model.profileDiagnostics,
	});
}

/** Only the existing chat inventory can supply model identities, endpoints and capabilities. */
export async function personalizeOpenRouterCatalog(
	catalog: readonly Model<Api>[],
	context: Pick<RefreshModelsContext, "credential" | "signal"> & { baseUrl?: string },
): Promise<readonly Model<Api>[]> {
	const key = context.credential?.type === "oauth" ? context.credential.access : context.credential?.key;
	if (!key) return catalog;
	const signal = AbortSignal.any([context.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
	signal.throwIfAborted();
	const response = await fetch((context.baseUrl ?? OPENROUTER_BASE_URL).replace(/\/+$/, "") + "/models/user", {
		signal, redirect: "error",
		headers: { accept: "application/json", authorization: "Bearer " + key },
	});
	if (!response.ok) {
		await response.body?.cancel().catch(ignoreCancellation);
		if (response.status === 401 || response.status === 403 || response.status === 404) return catalog;
		throw new Error("OpenRouter model list request failed: " + response.status);
	}
	const body: unknown = await response.json();
	signal.throwIfAborted();
	if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data)) {
		throw new Error("Invalid OpenRouter model list response");
	}
	const allowed = new Map<string, AccountRow>();
	for (const row of body.data) {
		if (!row || typeof row.id !== "string" || row.id.length === 0) throw new Error("Invalid OpenRouter model entry");
		allowed.set(row.id, row);
	}
	const result: Model<Api>[] = [];
	for (const model of catalog) {
		const row = allowed.get(model.id);
		if (row) result.push(project(model, row));
	}
	return result;
}

function ignoreCancellation(): void {}
