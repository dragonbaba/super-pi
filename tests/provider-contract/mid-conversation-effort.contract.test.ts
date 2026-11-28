import assert from "node:assert/strict";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { stream as codex } from "../../packages/ai/src/api/openai-codex-responses.ts";
import { stream as responses } from "../../packages/ai/src/api/openai-responses.ts";
import { stream as anthropic } from "../../packages/ai/src/api/anthropic-messages.ts";
import type { Context, Model, StreamFunction } from "../../packages/ai/src/types.ts";
import { codexModel, codexToken, sseFrames, textEvents } from "../helpers/responses-sse-fixture.ts";

for (const [provider, baseUrl, run] of [
	["openai-codex", "https://chatgpt.com/backend-api", codex],
	["github-copilot", "https://api.individual.githubcopilot.com", responses],
	["openai", "https://api.openai.com/v1", responses],
	["openai-codex", "https://proxy.invalid", codex],
] as const) test(`Responses effort across turns on ${baseUrl}`, async () => {
	const enabled = !baseUrl.includes("proxy.invalid");
	const model = { ...codexModel, provider, baseUrl, api: run === codex ? "openai-codex-responses" : "openai-responses",
		id: "gpt-6.2-sol", reasoning: true } as Model<any>;
	const context: Context = { messages: [] };
	const bodies: any[] = [];
	for (const effort of ["high", "low", "low", "high"] as const) {
		context.messages.push({ role: "user", content: "Continue", timestamp: 1 });
		const reply = await (run as StreamFunction<any,any>)(model, context, {
			apiKey: run === codex ? codexToken() : "offline", transport: "sse", reasoningEffort: effort,
			fetch: async (_url: unknown, init: RequestInit) => {
				bodies.push(JSON.parse(typeof init.body === "string" ? init.body : zstdDecompressSync(init.body as Uint8Array).toString()));
				return new Response(sseFrames(textEvents()), { headers: { "content-type": "text/event-stream" } });
			},
		}).result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.equal(reply.providerThinkingLevel, enabled ? effort : undefined);
		context.messages.push(JSON.parse(JSON.stringify(reply)));
	}
	const markers = (body: any) => body.input.filter((item: any) => item.type === "configuration_update").map((item: any) => item.reasoning.effort);
	assert.deepEqual(bodies.map(markers), enabled ? [[], ["low"], ["low"], ["low", "high"]] : [[], [], [], []]);
	assert.deepEqual(bodies.map(body => body.reasoning.effort), enabled ? ["high", "high", "high", "high"] : ["high", "low", "low", "high"]);
	for (let i = 1; i < bodies.length; i++) assert.deepEqual(bodies[i].input.slice(0, bodies[i - 1].input.length), bodies[i - 1].input);
});

test("Copilot Claude keeps tool declarations and top-level effort stable across new selections", async () => {
	const model: Model<"anthropic-messages"> = { ...codexModel, id: "claude-opus-5.5", provider: "github-copilot",
		api: "anthropic-messages", baseUrl: "https://api.individual.githubcopilot.com", reasoning: true, compat: { forceAdaptiveThinking: true } };
	const tool = { name: "one", description: "One", parameters: { type: "object" as const, properties: {} } };
	const context: Context = { messages: [], tools: [tool] };
	const bodies: any[] = [];
	for (const effort of ["high", "low"] as const) {
		context.messages.push({ role: "user", content: "Continue", timestamp: 1 });
		const reply = await anthropic(model, context, { apiKey: "offline", maxRetries: 0, thinkingEnabled: true, effort,
			fetch: async (input, init) => {
				const req = new Request(input, init);
				assert.match(req.headers.get("anthropic-beta") ?? "", /mid-conversation-output-config/);
				bodies.push(await req.json());
				const events = [
					{ type: "message_start", message: { id: "msg", usage: {} } },
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "OK" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
					{ type: "message_stop" },
				];
				return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
			},
		}).result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.equal(reply.providerThinkingLevel, effort);
		context.messages.push(JSON.parse(JSON.stringify(reply)));
		context.tools = [tool, { ...tool, name: "two" }];
	}
	assert.deepEqual(bodies[0].tools, bodies[1].tools);
	assert.equal(bodies[1].thinking.block_binding.prefix_mismatch_behavior, "drop_block");
	assert.deepEqual(bodies.map(body => body.output_config.effort), ["low", "low"]);
	assert.deepEqual(bodies[1].messages.filter((m: any) => m.output_config).map((m: any) => m.output_config.effort), ["high","low"]);
	assert.ok(bodies[1].messages.some((m: any) => Array.isArray(m.content) && m.content.some((b: any) => b.type === "tool_addition")));
});
