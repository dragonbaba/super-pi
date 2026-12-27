// Shared normalization for provider HTTP error objects.
//
// Endpoints behind a proxy / gateway may return a non-2xx response whose body
// the provider SDK cannot fold into `error.message`. The SDK error object still
// carries the HTTP status and the raw/parsed body, but under SDK-specific field
// names. Provider catch blocks that read only `error.message` therefore drop
// the body and surface opaque messages like `"403 status code (no body)"` or
// collapse to `"Unknown: UnknownError"`.
//
// `normalizeProviderError` probes the known SDK field shapes (Mistral,
// `openai`, `@google/genai`, AWS Bedrock) and returns a struct each provider
// composes into its display string. The `messageCarriesBody` flag captures the
// Anthropic / `@google/genai` happy path where the SDK already folded the body
// into the message, so providers can preserve it without double-printing.

import type { AssistantMessage, ProviderFailure } from "../types.ts";

export const MAX_PROVIDER_ERROR_BODY_CHARS = 4000;

export interface NormalizedProviderError {
	/** HTTP status code, when one could be extracted from the SDK error object. */
	status?: number;
	/** Raw HTTP body reason, already trimmed and truncated to the cap. */
	body?: string;
	/** `error.message`, or `safeJsonStringify(error)` for a non-`Error` throw. */
	message: string;
	/** True when `message` already contains the body (no separate body to add). */
	messageCarriesBody: boolean;
}

type SdkErrorShape = Error & {
	statusCode?: unknown;
	status?: unknown;
	body?: unknown;
	error?: unknown;
	$metadata?: { httpStatusCode?: unknown };
	$response?: { statusCode?: unknown; body?: unknown };
};

export function providerFailureFromCode(code: unknown): ProviderFailure | undefined {
	switch (code) {
		case "insufficient_quota": case "quota_exceeded": case "usage_limit_reached":
		case "usage_not_included": case "billing_hard_limit_reached": return "quota";
		case "rate_limit": case "rate_limit_error": case "rate_limit_exceeded":
		case "rate_limit_exceeded_error": case "RESOURCE_EXHAUSTED": return "rate_limit";
		case "invalid_api_key": case "authentication_error": case "permission_error": return "auth";
		case "overloaded_error": case "server_error": case "temporarily_unavailable":
		case "server_busy": case "upstream_error": case "MALFORMED_RESPONSE":
		case "EPIPE": case "ECONNREFUSED": case "ECONNRESET": case "ETIMEDOUT": case "EAI_AGAIN": case "UND_ERR_CONNECT_TIMEOUT":
		case "UND_ERR_SOCKET": case "UND_ERR_HEADERS_TIMEOUT": case "UND_ERR_BODY_TIMEOUT": return "transient";
	}
}

// OpenAI exposes code/type directly, Anthropic may wrap its error envelope twice.
// Do not infer routing decisions from display messages, request IDs or arbitrary body text.
function classifyFailure(error: SdkErrorShape, output: AssistantMessage): ProviderFailure | undefined {
	const status = extractStatus(error);
	if (status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599) output.providerHttpStatus = status;
	let value: unknown = error;
	let failure: ProviderFailure | undefined;
	for (let i = 0; i < 3 && value && typeof value === "object"; i++) {
		const entry = value as { code?: unknown; type?: unknown; error?: unknown };
		const code = providerFailureFromCode(entry.code) ? entry.code : entry.type;
		const kind = providerFailureFromCode(code);
		if (kind && typeof code === "string" && (!failure || kind === "quota" || kind === "auth")) {
			output.providerErrorCode = code;
			failure = kind;
			if (kind === "quota" || kind === "auth") break;
		}
		value = entry.error;
	}
	if (status === 402) return "quota";
	if (status === 401 || status === 403) return "auth";
	if (status === 413) return "request";
	// Smithy can surface Bedrock throttling as a 400 with a named exception.
	if (error.$metadata && error.name === "ThrottlingException") return "rate_limit";
	if (failure === "quota" || failure === "auth") return failure;
	if (status === 429) return "rate_limit";
	if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529) return "transient";
	if (failure) return failure;
	if (status !== undefined && status >= 400 && status < 500) return "request";
	// The SDK can wrap a failed fetch whose own cause is a socket error.
	value = error.cause;
	for (let i = 0; i < 2 && value instanceof Error; i++, value = value.cause) {
		const code = (value as { code?: unknown }).code;
		if (typeof code === "string" && providerFailureFromCode(code) === "transient") {
			output.providerErrorCode = code;
			return "transient";
		}
	}
}

export function recordProviderFailure(output: AssistantMessage, error: unknown): void {
	if (output.stopReason !== "error" || !(error instanceof Error)) return;
	let failure = classifyFailure(error, output);
	if (!failure) {
		failure = providerFailureFromCode(output.rawStopReason);
		if (failure) output.providerErrorCode = output.rawStopReason;
	}
	if (failure) output.providerFailure = failure;
}

export function normalizeProviderError(error: unknown): NormalizedProviderError {
	if (!(error instanceof Error)) {
		return { message: safeJsonStringify(error), messageCarriesBody: false };
	}

	const sdkError = error as SdkErrorShape;
	const status = extractStatus(sdkError);
	const body = extractBody(sdkError);
	const messageCarriesBody = body === undefined || error.message.includes(body);

	return {
		status,
		body,
		message: withFetchCause(error),
		messageCarriesBody,
	} satisfies NormalizedProviderError;
}

/**
 * Node reports every transport failure as "fetch failed" and keeps the reason
 * (ECONNRESET, UND_ERR_CONNECT_TIMEOUT, ...) on `cause`. Without it a reset by
 * a local proxy and a DNS failure look the same to the user.
 */
function withFetchCause(error: Error): string {
	if (error.message !== "fetch failed" || error.cause === undefined || error.cause === null) return error.message;
	const causes: unknown[] = error.cause instanceof AggregateError ? error.cause.errors : [error.cause];
	let codes = "";
	let text = "";
	for (const cause of causes) {
		if (typeof cause !== "object" || cause === null) continue;
		const code = (cause as { code?: unknown }).code;
		if (typeof code === "string" && !codes.split(", ").includes(code)) codes += (codes ? ", " : "") + code;
		if (!text && cause instanceof Error && cause.message) text = cause.message;
	}
	if (codes) return `fetch failed (${codes})`;
	return text ? `fetch failed (${truncateErrorText(text, 200)})` : error.message;
}

/**
 * Probe the HTTP status, first numeric hit wins, in SDK-field order:
 * `statusCode` (Mistral) → `status` (`openai`, `@google/genai`) →
 * `$metadata.httpStatusCode` (Bedrock) → `$response.statusCode` (Bedrock).
 */
function extractStatus(error: SdkErrorShape): number | undefined {
	if (typeof error.statusCode === "number") return error.statusCode;
	if (typeof error.status === "number") return error.status;
	if (typeof error.$metadata?.httpStatusCode === "number") return error.$metadata.httpStatusCode;
	if (typeof error.$response?.statusCode === "number") return error.$response.statusCode;
	return undefined;
}

/**
 * Probe the raw body reason, first usable hit wins, in SDK-field order:
 * `body` string (Mistral) → `error` parsed JSON body object (`openai` SDK's
 * `this.error`) → `$response.body` (Bedrock). Empty objects and unread response
 * streams are treated as no body so they do not surface as `"{}"` or serialized
 * stream internals. The chosen body is truncated to the cap.
 */
function extractBody(error: SdkErrorShape): string | undefined {
	const bodyText = pickBodyText(error);
	if (bodyText === undefined) return undefined;
	const trimmed = bodyText.trim();
	if (trimmed.length === 0) return undefined;
	return truncateErrorText(trimmed, MAX_PROVIDER_ERROR_BODY_CHARS);
}

function pickBodyText(error: SdkErrorShape): string | undefined {
	if (typeof error.body === "string") return error.body;
	if (isPlainNonEmptyObject(error.error)) return safeJsonStringify(error.error);
	const responseBody = error.$response?.body;
	if (typeof responseBody === "string") return responseBody;
	if (isReadableStreamLike(responseBody)) return undefined;
	if (isPlainNonEmptyObject(responseBody)) return safeJsonStringify(responseBody);
	return undefined;
}

function isReadableStreamLike(value: unknown): boolean {
	return typeof value === "object" && value !== null && "pipe" in value && typeof value.pipe === "function";
}

/**
 * Only a PLAIN object counts as an HTTP body. SDK error fields can hold class
 * instances instead of parsed bodies — AWS SDK v3's `$response.body` is an
 * HTTP stream/response wrapper object, and stringifying one produced garbage
 * like `{"_events":...}` as the "body", which then REPLACED `error.message`
 * in the composed display string. `error.message` is where the SDK puts the
 * real deserialized exception text ("Input is too long...", schema validation
 * details, ...), so the one useful string was discarded for noise. A class
 * instance yields no body, `messageCarriesBody` stays true, and the real
 * message survives. Complements the `pipe` sniffing above: web
 * ReadableStreams (pipeTo/pipeThrough, no `pipe`) and non-stream SDK wrapper
 * classes fail the prototype check, while parsed JSON bodies (plain objects
 * by construction) still pass.
 */
function isPlainNonEmptyObject(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return false;
	return Object.keys(value).length > 0;
}

/**
 * Compose a display string from a normalized error. When the message already
 * carries the body (Anthropic / `@google/genai` happy path) or no body/status
 * was extracted, the message is returned unchanged. Otherwise the status and
 * body are surfaced, with an optional provider prefix.
 *
 * - no prefix: `"<status>: <body>"`
 * - prefix:    `"<prefix> (<status>): <body>"`
 */
export function formatProviderError(norm: NormalizedProviderError, prefix?: string): string {
	if (norm.messageCarriesBody || norm.status === undefined || norm.body === undefined) {
		return prefix !== undefined && norm.status !== undefined
			? `${prefix} (${norm.status}): ${norm.message}`
			: norm.message;
	}
	return prefix !== undefined ? `${prefix} (${norm.status}): ${norm.body}` : `${norm.status}: ${norm.body}`;
}

export function truncateErrorText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}... [truncated ${text.length - maxChars} chars]`;
}

export function safeJsonStringify(value: unknown): string {
	try {
		const serialized = JSON.stringify(value);
		return serialized === undefined ? String(value) : serialized;
	} catch {
		return String(value);
	}
}
