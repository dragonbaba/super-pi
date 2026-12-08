import assert from "node:assert/strict";
import test from "node:test";
import { stream } from "../../packages/ai/src/api/openai-completions.ts";
import { deriveModelCapabilities } from "../../packages/ai/src/model-capabilities.ts";
import { openrouterProvider } from "../../packages/ai/src/providers/openrouter.ts";
import type { Context, Model } from "../../packages/ai/src/types.ts";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.ts";
import { createOwnedTaskFixture } from "../helpers/owned-task-fixture.ts";

const catalog = openrouterProvider().getModels().find(m => m.id === "anthropic/claude-sonnet-4.6")!;
const encrypted = { type: "reasoning.encrypted", index: 3, id: "call_1", data: "opaque-data" };
const expected = [
	{ type: "reasoning.text", index: 0, id: "first", text: "", signature: "opaque-0" },
	{ type: "reasoning.text", index: 1, text: "progress", signature: "opaque-1" },
	{ type: "reasoning.summary", index: 2, summary: "a b" },
	encrypted,
];
function chunk(delta: unknown, finish_reason: string | null = null) {
	return "data: " + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
}
const initial = chunk({ reasoning: "visible thinking", reasoning_details: [{ type: "reasoning.text", index: 0, id: "first", text: "" }] })
	+ chunk({ reasoning_details: [{ type: "reasoning.text", index: 1, text: "progress" }] })
	+ chunk({ reasoning_details: [{ type: "reasoning.text", id: "first", signature: "opaque-" }] })
	+ chunk({ reasoning_details: [{ type: "reasoning.text", index: 1, signature: "opaque-1" }] })
	+ chunk({ reasoning_details: [{ type: "reasoning.text", index: 0, signature: "0" }] })
	+ chunk({ reasoning_details: [{ type: "reasoning.summary", index: 2, summary: "a" }, { type: "reasoning.summary", summary: " b" }, encrypted] })
	+ chunk({ content: "checking", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "inspect", arguments: "{}" } }] }, "tool_calls");

for (const scene of ["catalog", "bifrost", "reload", "legacy", "other-model", "other-provider", "disabled"] as const) {
	test(`signed completions history from SSE to the next request: ${scene}`, async t => {
		const model: Model<"openai-completions"> = scene === "bifrost"
			? { ...catalog, provider: "bifrost", capabilities: undefined } : catalog;
		const ctx: Context = { messages: [{ role: "user", content: "start", timestamp: 0 }] };
		const bodies: Record<string, any>[] = [];
		const fetch: typeof globalThis.fetch = async (url, init) => {
			bodies.push(await new Request(url, init).json() as Record<string, any>);
			return new Response((bodies.length === 1 ? initial : chunk({ content: "ok" }, "stop")) + "data: [DONE]\n\n",
				{ headers: { "Content-Type": "text/event-stream" } });
		};
		const opts = { apiKey: "fixture", fetch, maxRetries: 0 };
		const first = await stream(model, ctx, opts).result();
		assert.equal(first.stopReason, "toolUse", first.errorMessage);
		assert.deepEqual(first.openAIReasoningDetails, expected);
		const tool = first.content.find(b => b.type === "toolCall")!;
		assert.deepEqual(JSON.parse(tool.thoughtSignature!), encrypted);
		if (scene === "legacy") delete first.openAIReasoningDetails;
		ctx.messages.push(first, { role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [{ type: "text", text: "result" }], isError: false, timestamp: 2 });
		if (scene === "reload") {
			const fixture = createOwnedTaskFixture("signed-completions-");
			t.after(() => fixture.cleanup());
			const manager = SessionManager.create(fixture.root, fixture.root);
			for (const msg of ctx.messages) manager.appendMessage(msg);
			ctx.messages = SessionManager.open(manager.getSessionFile()!).buildSessionContext().messages as Context["messages"];
		}
		const next = scene === "other-model" ? { ...model, id: "other" }
			: scene === "other-provider" ? { ...model, provider: "other" }
			: scene === "disabled" ? { ...model, capabilities: { ...deriveModelCapabilities(model), thoughtSignatureRoundTrip: false } } : model;
		const before = JSON.stringify(ctx.messages);
		const second = await stream(next, ctx, opts).result();
		assert.equal(second.stopReason, "stop", second.errorMessage);
		assert.equal(before, JSON.stringify(ctx.messages));
		const history = bodies[1].messages;
		const replay = history.find((m: any) => m.role === "assistant");
		assert.equal(replay.tool_calls[0].id, history.find((m: any) => m.role === "tool").tool_call_id);
		if (scene === "legacy") assert.deepEqual(replay.reasoning_details, [encrypted]);
		else if (scene === "other-model" || scene === "other-provider" || scene === "disabled") assert.equal(replay.reasoning_details, undefined);
		else {
			assert.deepEqual(replay.reasoning_details, expected);
			assert.equal(replay.reasoning, undefined);
		}
	});
}
