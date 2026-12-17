import { calculateCost } from "../models.ts";
import type { ClassifierApi, ClassifierModel, ClassifierOptions, Usage } from "../types.ts";
import { headersToRecord, mergeProviderHeaders, providerHeadersToRecord } from "../utils/headers.ts";
import { requestBodyUtf8Bytes } from "../utils/request-body-observer.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** An HTTP failure in the shape `retryProviderRequest` and `normalizeProviderError` understand. */
export interface ClassifierHttpError extends Error { status: number; headers?: Headers; body: string }

export function requiredNumber(label: string, value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${label} returned an invalid ${field}`);
	}
	return value;
}

/**
 * Posts one JSON classifier request with bearer auth, `onPayload`/`onResponse` hooks, a fresh
 * timeout per attempt, and provider retries. Returns the parsed response body; throws on failure.
 * `noRetryStatuses` lists HTTP statuses that fail at once although they are normally retried.
 */
export async function postClassifierRequest(
	label: string,
	url: URL,
	model: ClassifierModel<ClassifierApi>,
	body: unknown,
	options: ClassifierOptions | undefined,
	noRetryStatuses?: readonly number[],
	observe = true,
): Promise<unknown> {
	options?.signal?.throwIfAborted();
	if (!options?.apiKey && model.api !== "llama-cpp-classify") throw new Error("No API key for " + model.provider);
	if (observe) {
		const replacement = await options?.onPayload?.(body, model, options);
		if (replacement !== undefined) body = replacement;
	}
	const serialized = JSON.stringify(body);
	const headers = providerHeadersToRecord(mergeProviderHeaders(mergeProviderHeaders({
		"content-type": "application/json",
		...(options?.apiKey ? { authorization: "Bearer " + options.apiKey } : {}),
	}, model.headers), options?.headers));
	const send = options?.fetch ?? globalThis.fetch;
	return retryProviderRequest(async () => {
		const timeout = options?.timeoutMs === undefined ? undefined : AbortSignal.timeout(options.timeoutMs);
		const signal = timeout && options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout ?? options?.signal;
		signal?.throwIfAborted();
		if (options?.onRequestBodyBytes) {
			const bytes = requestBodyUtf8Bytes(serialized);
			try { options.onRequestBodyBytes(bytes, bytes); } catch { /* Observational. */ }
		}
		let response: Response;
		try {
			response = await send(url.href, { method: "POST", body: serialized, headers, signal });
		} catch (error) {
			rethrowTransportError(error, options?.signal);
		}
		try {
			if (observe) await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			if (!response.ok) {
				// Preserve HTTP retry policy even if the diagnostic body is truncated.
				const error = new Error(label + " returned " + response.status) as ClassifierHttpError;
				error.status = response.status;
				error.headers = noRetryStatuses?.includes(response.status) ? new Headers({ "x-should-retry": "false" }) : response.headers;
				try { error.body = await response.text(); } catch { error.body = ""; }
				options?.signal?.throwIfAborted();
				throw error;
			}
			try {
				signal?.throwIfAborted();
				const output: unknown = await response.json();
				signal?.throwIfAborted();
				return output;
			} catch (error) {
				rethrowTransportError(error, options?.signal);
			}
		} finally {
			if (!response.bodyUsed) await response.body?.cancel().catch(ignoreCancellation);
		}
	}, { maxRetries: options?.maxRetries, maxRetryDelayMs: options?.maxRetryDelayMs, signal: options?.signal });
}
// Only network I/O reaches this helper. Hook failures and malformed JSON must not replay requests.
function rethrowTransportError(error: unknown, caller?: AbortSignal): never {
	caller?.throwIfAborted();
	if (!(error instanceof TypeError) && !(error instanceof Error && error.name === "TimeoutError")) throw error;
	throw Object.assign(new Error(error.message, { cause: error }), { status: undefined, headers: undefined });
}

function ignoreCancellation(): void {}

function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Usage from a `{ input_tokens, output_tokens }` object, priced from the model catalog like chat
 * usage. A missing or malformed usage object leaves the result without usage instead of failing it.
 * `input_tokens_details.cached_tokens` and `cache_write_tokens` are included in `input_tokens`, as
 * in the Responses API, so they are split out of `input`.
 */
export function parseClassifierUsage(value: unknown, model: ClassifierModel<ClassifierApi>): Usage | undefined {
	if (!isRecord(value) || (!Number.isFinite(value.input_tokens) && !Number.isFinite(value.output_tokens))) return undefined;
	const totalInput = tokenCount(value.input_tokens);
	const output = tokenCount(value.output_tokens);
	const details = isRecord(value.input_tokens_details) ? value.input_tokens_details : undefined;
	const cacheRead = Math.min(tokenCount(details?.cached_tokens), totalInput);
	const cacheWrite = Math.min(tokenCount(details?.cache_write_tokens), totalInput - cacheRead);
	const usage: Usage = {
		input: totalInput - cacheRead - cacheWrite,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: totalInput + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	return usage;
}
