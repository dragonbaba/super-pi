import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import type { AssistantMessage } from "../packages/ai/src/types.ts";
import { recordProviderFailure } from "../packages/ai/src/utils/error-body.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../packages/ai/src/utils/retry.ts";

function message(errorMessage?: string, stopReason: AssistantMessage["stopReason"] = "error"): AssistantMessage {
	return { role: "assistant", content: [], api: "openai-responses", provider: "fixture", model: "fixture", timestamp: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason, errorMessage };
}

test("provider diagnostics ignore arbitrary numbers, prose and cancellations, preserving transport causes", () => {
	const target = message("429");
	recordProviderFailure(target, new Error("429 rate_limit_exceeded 503"));
	assert.equal(target.providerFailure, undefined);
	assert.equal(target.providerErrorCode, undefined);
	assert.equal(target.providerHttpStatus, undefined);
	const aborted = message("cancelled", "aborted");
	recordProviderFailure(aborted, Object.assign(new Error(), { status: 429 }));
	assert.equal(aborted.providerFailure, undefined);
	assert.equal(aborted.providerHttpStatus, undefined);
	const socket = Object.assign(new Error(), { code: "ECONNRESET" });
	recordProviderFailure(target, new Error("SDK", { cause: new TypeError("fetch failed", { cause: socket }) }));
	assert.equal(target.providerFailure, "transient");
	assert.equal(target.providerErrorCode, "ECONNRESET");
	const http = message();
	recordProviderFailure(http, Object.assign(new Error("private"), { status: 503, code: "secret", error: { type: "overloaded_error" } }));
	assert.equal(http.providerHttpStatus, 503);
	assert.equal(http.providerErrorCode, "overloaded_error");
	const unknown = message();
	recordProviderFailure(unknown, Object.assign(new Error("HTTP 502"), { status: 123456, code: "SECRET", type: "PRIVATE" }));
	assert.equal(unknown.providerErrorCode, undefined);
	assert.equal(unknown.providerHttpStatus, undefined);
});

test("Google SDK settlement preserves the transient finish reason and partial text", async t => {
	const { stream } = await import("../packages/ai/src/api/google-generative-ai.ts");
	const { GOOGLE_MODELS } = await import("../packages/ai/src/providers/google.models.ts");
	const candidate = { content: { role: "model", parts: [{ text: "partial" }] }, finishReason: "MALFORMED_RESPONSE" };
	t.mock.method(globalThis, "fetch", async () => new Response("data: " + JSON.stringify({ candidates: [candidate] }) + "\n\n",
		{ headers: { "Content-Type": "text/event-stream" } }));
	const result = await stream(GOOGLE_MODELS["gemini-3-flash-preview"],
		{ messages: [{ role: "user", content: "start", timestamp: 1 }] }, { apiKey: "fixture", maxRetries: 0 }).result();
	assert.equal(result.rawStopReason, "MALFORMED_RESPONSE");
	assert.equal(result.providerFailure, "transient");
	assert.equal(result.errorMessage, "Provider stopped with: MALFORMED_RESPONSE");
	assert.equal(result.stopReason, "error");
	assert.equal(result.content[0]?.type === "text" && result.content[0].text, "partial");
	assert.equal(isRetryableAssistantError(result), true);
});

const capacity = "Selected model is at capacity";
const policy = { enabled: true, maxRetries: 2, baseDelayMs: 0 };

const transientErrors = [
	"server_busy",
	'{"error":{"type":"server_busy","message":"Servers are currently busy. Please try again later."}}',
	"servers are currently busy",
	"The pending stream has been canceled",
	"The pending stream has been canceled (caused by: socket closed)",
	"Provider stopped with: MALFORMED_RESPONSE",
	"upstream_error: upstream SSE stream failed",
	"Throttling error: Too many tokens, please wait before trying again.",
];

for (const error of transientErrors) {
	test(`transient provider failure recovers through the shared retry policy: ${error}`, async () => {
		const failed = message(error);
		assert.equal(isRetryableAssistantError(failed), true);
		let attempts = 0;
		const success = message(undefined, "stop");
		assert.equal(await retryAssistantCall(async () => ++attempts === 1 ? failed : success, policy, undefined), success);
		assert.equal(attempts, 2);
	});
}

test("transient wording preserves terminal quota priority, aborts and disabled/zero retry budgets", async () => {
	for (const error of transientErrors) {
		for (const terminal of ["insufficient_quota", "billing", "quota exceeded", "GoUsageLimitError", "FreeUsageLimitError", "ANTHROPIC_SUBSCRIPTION_DISABLED"]) {
			const failed = message(`${terminal}: ${error}`);
			let attempts = 0;
			assert.equal(isRetryableAssistantError(failed), false);
			assert.equal(await retryAssistantCall(async () => { attempts++; return failed; }, policy, undefined), failed);
			assert.equal(attempts, 1);
		}
		for (const stopReason of ["stop", "aborted"] as const) assert.equal(isRetryableAssistantError(message(error, stopReason)), false);
		for (const limited of [{ ...policy, enabled: false }, { ...policy, maxRetries: 0 }]) {
			let attempts = 0;
			const failed = message(error);
			assert.equal(await retryAssistantCall(async () => { attempts++; return failed; }, limited, undefined), failed);
			assert.equal(attempts, 1);
		}
	}
	for (const error of [
		"400 invalid_request_error: invalid parameter", "401 invalid_api_key", "Request canceled", "Provider stopped with: unmapped_error",
		"Validation error: Throttling error: Too many tokens", "401 invalid_api_key: upstream_error: upstream SSE stream failed",
		"Provider stopped with: MALFORMED_FUNCTION_CALL", "Provider stopped with: SAFETY",
	]) {
		assert.equal(isRetryableAssistantError(message(error)), false);
	}
});

test("request byte limits and embedded digits never start an unchanged retry", async () => {
	for (const text of ["decoded body exceeds 50331648 bytes", "HTTP 503: decoded body exceeds 1024 bytes",
		"validation failed at offset 150031", "received 42900 tokens"]) {
		const failed = message(text);
		let requests = 0;
		assert.equal(await retryAssistantCall(async () => { requests++; return failed; }, policy, undefined), failed);
		assert.equal(requests, 1, text);
	}
	for (const text of ["HTTP 503 Service Unavailable", "429: too many requests", "gateway status=502"]) {
		assert.equal(isRetryableAssistantError(message(text)), true, text);
	}
});

test("transient retries retain exponential backoff, bounded attempts and cancellation cleanup", async () => {
	for (const error of transientErrors) {
		const controller = new AbortController();
		const failed = message(error);
		const scheduled: number[][] = [];
		let attempts = 0;
		assert.equal(await retryAssistantCall(async () => { attempts++; return failed; }, { ...policy, baseDelayMs: 1 }, controller.signal, {
			onRetryScheduled(attempt, max, delay) { scheduled.push([attempt, max, delay]); },
		}), failed);
		assert.equal(attempts, 3);
		assert.deepEqual(scheduled, [[1, 2, 1], [2, 2, 2]]);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		attempts = 0;
		const result = await retryAssistantCall(async () => { attempts++; return failed; }, { ...policy, baseDelayMs: 60_000 }, controller.signal, {
			onRetryScheduled() { setImmediate(() => controller.abort()); },
		});
		assert.equal(result.stopReason, "aborted");
		assert.equal(attempts, 1);
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	}
});

for (const error of [capacity, "MODEL IS AT CAPACITY. Please wait.", '{"error":{"message":"Selected model is at capacity"}}']) {
	test(`capacity classifier accepts transient provider text: ${error}`, () => {
		assert.equal(isRetryableAssistantError(message(error)), true);
	});
}

for (const terminal of ["insufficient_quota", "billing", "ANTHROPIC_SUBSCRIPTION_DISABLED"]) {
	test(`capacity wording cannot override terminal ${terminal}`, async () => {
		const failed = message(`${terminal}: ${capacity}`);
		let calls = 0;
		assert.equal(isRetryableAssistantError(failed), false);
		assert.equal(await retryAssistantCall(async () => { calls++; return failed; }, policy, undefined), failed);
		assert.equal(calls, 1);
	});
}

test("capacity retry returns the successful response and releases its abort listener", async () => {
	const controller = new AbortController();
	const success = message(undefined, "stop"), calls: string[] = [];
	let attempts = 0;
	const result = await retryAssistantCall(async () => {
		calls.push("produce");
		return ++attempts === 1 ? message(capacity) : success;
	}, policy, controller.signal, {
		onRetryScheduled(attempt, max, delay, error) {
			assert.deepEqual([attempt, max, delay, error], [1, 2, 0, capacity]); calls.push("scheduled");
		},
		onRetryAttemptStart() { calls.push("start"); },
		onRetryFinished(ok, attempt) { assert.equal(ok, true); assert.equal(attempt, 1); calls.push("finished"); },
	});
	assert.equal(result, success);
	assert.deepEqual(calls, ["produce", "scheduled", "start", "produce", "finished"]);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("capacity retries stop exactly at the configured budget", async () => {
	const failed = message(capacity);
	let attempts = 0;
	const scheduled: number[] = [], finished: unknown[] = [];
	assert.equal(await retryAssistantCall(async () => { attempts++; return failed; }, policy, undefined, {
		onRetryScheduled(attempt) { scheduled.push(attempt); },
		onRetryFinished(ok, attempt, error) { finished.push([ok, attempt, error]); },
	}), failed);
	assert.equal(attempts, 3);
	assert.deepEqual(scheduled, [1, 2]);
	assert.deepEqual(finished, [[false, 2, capacity]]);
});

test("capacity backoff cancellation does not start another request or retain listeners", async () => {
	const controller = new AbortController();
	let attempts = 0, finished = 0;
	const result = await retryAssistantCall(async () => { attempts++; return message(capacity); }, policy, controller.signal, {
		onRetryScheduled() { controller.abort(); },
		onRetryFinished(ok, attempt) { assert.equal(ok, false); assert.equal(attempt, 1); finished++; },
	});
	assert.equal(result.stopReason, "aborted");
	assert.equal(result.errorMessage, undefined);
	assert.equal(attempts, 1);
	assert.equal(finished, 1);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("capacity wording is inert for success, abort and disabled retry", async () => {
	for (const stopReason of ["stop", "aborted"] as const) {
		const response = message(capacity, stopReason);
		let calls = 0;
		assert.equal(isRetryableAssistantError(response), false);
		assert.equal(await retryAssistantCall(async () => { calls++; return response; }, policy, undefined), response);
		assert.equal(calls, 1);
	}
	let calls = 0;
	const failed = message(capacity);
	assert.equal(await retryAssistantCall(async () => { calls++; return failed; }, { ...policy, enabled: false }, undefined), failed);
	assert.equal(calls, 1);
});

test("a failed fetch names its cause, stays retryable, and the default is six retries", async () => {
	const { formatProviderError, normalizeProviderError } = await import("../packages/ai/src/utils/error-body.ts");
	const { SettingsManager } = await import("../packages/coding-agent/src/core/settings-manager.ts");
	const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
	const text = formatProviderError(normalizeProviderError(new TypeError("fetch failed", { cause: reset })));
	assert.equal(text, "fetch failed (ECONNRESET)");
	assert.equal(isRetryableAssistantError(message(text)), true);
	assert.equal(formatProviderError(normalizeProviderError(new TypeError("fetch failed", { cause: new Error("other side closed") }))), "fetch failed (other side closed)");
	assert.equal(formatProviderError(normalizeProviderError(new TypeError("fetch failed"))), "fetch failed");
	assert.deepEqual(SettingsManager.inMemory({}).getRetrySettings(), { enabled: true, maxRetries: 6, baseDelayMs: 2000 });
});

test("shared summary retries cap six waits at 30s and release cancellation listeners", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const controller = new AbortController(), delays: number[] = [];
	const failed = message("fetch failed");
	let calls = 0;
	assert.equal(await retryAssistantCall(async () => { calls++; return failed; },
		{ enabled: true, maxRetries: 6, baseDelayMs: 2000 }, controller.signal,
		{ onRetryScheduled(_attempt, _max, delay) { delays.push(delay); setImmediate(() => t.mock.timers.tick(delay)); } }), failed);
	assert.equal(calls, 7);
	assert.deepEqual(delays, [2000, 4000, 8000, 16000, 30000, 30000]);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
