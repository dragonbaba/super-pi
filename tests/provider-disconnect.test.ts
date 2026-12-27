import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { BedrockRuntimeClient, ThrottlingException } from "@aws-sdk/client-bedrock-runtime";
import { stream as bedrock } from "../packages/ai/src/api/bedrock-converse-stream.ts";
import { isRetryableAssistantError } from "../packages/ai/src/utils/retry.ts";
import { createOpenAIResponsesOwner } from "../packages/openai-server-compaction/src/custom-stream.ts";
import { bedrockArgumentsModel } from "./helpers/bedrock-arguments-fixture.ts";
import { codexModel, codexToken, responsesContext, textEvents } from "./helpers/responses-sse-fixture.ts";

const routes = [
	["openai-completions", "deepseek"], ["openai-completions", "opencode-go"], ["openai-completions", "openrouter"],
	["openai-responses", "openai"], ["openai-codex-responses", "openai-codex"], ["azure-openai-responses", "azure-openai-responses"],
	["anthropic-messages", "anthropic"], ["mistral-conversations", "mistral"], ["google-generative-ai", "google"],
	["google-vertex", "google-vertex"], ["pi-messages", "fixture"],
] as const;

function socketReset() {
	return Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
}

for (const [api, provider] of routes) {
	test(`${provider} (${api}) distinguishes a stream reset from terminal HTTP failures`, async t => {
		let status: number | "reset" | "message-only" = "reset";
		let calls = 0;
		t.mock.method(globalThis, "fetch", async () => {
			calls++;
			if (typeof status !== "number") return new Response(new ReadableStream({
				pull(c) { c.error(status === "message-only" ? new Error("read ECONNRESET") : socketReset()); } }),
				{ headers: { "content-type": "text/event-stream" } });
			const code = status === 401 ? "invalid_api_key" : status === 429 ? "insufficient_quota" : "invalid_request";
			return new Response(JSON.stringify({ error: { code, message: "proxy timeout during upstream connect" } }),
				{ status, headers: { "content-type": "application/json", "retry-after-ms": "0" } });
		});
		const { stream } = await import(`../packages/ai/src/api/${api}.ts`);
		const model = { ...codexModel, id: "offline-test", api, provider, baseUrl: "https://example.invalid/v1" };
		for (const [http, failure] of [["reset", "transient"], ["message-only", undefined], [401, "auth"],
			[400, "request"], [413, "request"], [429, "quota"]] as const) {
			status = http;
			calls = 0;
			const result = await stream(model, responsesContext, { apiKey: codexToken(), fetch: globalThis.fetch,
				maxRetries: api === "openai-codex-responses" ? 1 : 0,
				transport: "sse", timeoutMs: 1500, azureDeploymentName: "test", env: {} }).result();
			assert.equal(calls, 1, String(status));
			assert.equal(result.stopReason, "error");
			// Some SDKs only expose HTTP 429 and the quota code in the display body.
			if (http !== 429) assert.equal(result.providerFailure, failure, result.errorMessage);
			assert.equal(isRetryableAssistantError(result), typeof http !== "number", result.errorMessage);
		}
	});
}

test("Codex subscription and authentication failures stop both retry layers even behind a gateway", async () => {
	const { stream } = await import("../packages/ai/src/api/openai-codex-responses.ts");
	for (const [status, code, failure] of [[429, "usage_limit_reached", "quota"], [503, "usage_not_included", "quota"],
		[503, "invalid_api_key", "auth"]] as const) {
		let calls = 0;
		const result = await stream(codexModel, responsesContext, { apiKey: codexToken(), transport: "sse", maxRetries: 1,
			fetch: async () => {
				calls++;
				return new Response(JSON.stringify({ error: { code, message: "service unavailable" } }),
					{ status, headers: { "retry-after-ms": "0" } });
			} }).result();
		assert.equal(calls, 1);
		assert.equal(result.providerFailure, failure);
		assert.equal(isRetryableAssistantError(result), false);
	}
});

test("Bedrock preserves Smithy status, socket causes and named throttling exceptions", async t => {
	let error: Error;
	t.mock.method(BedrockRuntimeClient.prototype, "send", async () => { throw error; });
	for (const [cause, failure, retry] of [
		[new Error("disconnected", { cause: socketReset() }), "transient", true],
		[Object.assign(new Error("timeout"), { $metadata: { httpStatusCode: 403 } }), "auth", false],
		[new ThrottlingException({ message: "slow down", $metadata: { httpStatusCode: 400 } }), "rate_limit", true],
	] as const) {
		error = cause;
		const result = await bedrock(bedrockArgumentsModel, responsesContext, { region: "us-east-1", apiKey: "synthetic", env: {} }).result();
		assert.equal(result.providerFailure, failure, result.errorMessage);
		assert.equal(isRetryableAssistantError(result), retry, result.errorMessage);
	}
});

for (const code of [1012, 1008, 1009]) test(`direct OpenAI Responses releases a ${code} socket and classifies the close`, async () => {
	let connections = 0;
	let sends = 0;
	class Socket extends EventEmitter {
		readyState = 1;
		send() {
			sends++;
			queueMicrotask(() => {
				if (sends === 1) this.emit("close", code, Buffer.from(""));
				else for (const event of textEvents()) this.emit("message", JSON.stringify(event));
			});
		}
		close() { this.readyState = 3; }
		terminate() { this.close(); }
	}
	const owner = createOpenAIResponsesOwner({ socketFactory: async () => { connections++; return new Socket(); } });
	const model = { ...codexModel, api: "openai-responses", provider: "openai", id: "gpt-5.1", baseUrl: "https://api.openai.com/v1" };
	const run = () => owner.streamSimple(model, responsesContext, { apiKey: "synthetic", sessionId: "fixture", transport: "websocket" }).result();
	try {
		const result = await run();
		assert.ok(result.errorMessage?.includes("code=" + code));
		assert.equal(isRetryableAssistantError(result), code === 1012);
		assert.equal(sends, 1);
		assert.equal((await run()).stopReason, "stop");
		assert.equal(connections, 2);
		assert.equal(sends, 2);
	} finally { await owner.dispose(); }
});
