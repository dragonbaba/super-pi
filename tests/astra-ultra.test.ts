import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryCredentialStore, type Model } from "@super-pi/ai";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import { probeUltra } from "../scripts/bench/astra-ultra.ts";
import { encodeAstraEvidence } from "../scripts/bench/astra-evidence.ts";
import { FakeCodexWebSocket } from "./helpers/codex-websocket-fixture.ts";
import { codexToken } from "./helpers/responses-sse-fixture.ts";

test("Ultra probe forwards one isolated result and rejects writable work before sending a child request", async t => {
	const runtime = await ModelRuntime.create({ modelsPath: null, credentials: new InMemoryCredentialStore() });
	const model = runtime.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const original = globalThis.WebSocket;
	t.after(() => {
		globalThis.WebSocket = original;
		FakeCodexWebSocket.replies = undefined;
		FakeCodexWebSocket.sentBodies.length = 0;
	});
	globalThis.WebSocket = FakeCodexWebSocket as unknown as typeof WebSocket;
	const sent = FakeCodexWebSocket.sentBodies;
	let readOnly = true;
	FakeCodexWebSocket.replies = body => {
		const i = sent.length;
		const text = i === 2 ? body.input[0].content.match(/[a-f0-9]{8}/)?.[0] : body.input[0].output;
		const item = i === 1 ? { type: "function_call", name: "subagent", id: "fc_1", call_id: "call_1",
			arguments: JSON.stringify({ agent: "scout", task: "echo", scope: "code", deliverable: "code", stopCondition: "returned", readOnly }) }
			: { type: "message", role: "assistant", id: "msg_" + i, content: [{ type: "output_text", text, annotations: [] }] };
		return [{ type: "response.output_item.added", output_index: 0, item: i === 1 ? { ...item, arguments: "" } : { ...item, content: [] } },
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { id: "resp_" + i, status: "completed", output: [item] } }];
	};
	const result = await probeUltra(model, { apiKey: codexToken() });
	assert.equal(result.echoed, true);
	assert.deepEqual(JSON.parse(encodeAstraEvidence(result).line), result);
	assert.equal(sent.length, 3);
	assert.equal(sent[0]!.tools[0].name, "subagent");
	assert.deepEqual(sent[0]!.tool_choice, { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "subagent" }] });
	assert.match(sent[0]!.input.at(-1).content[0].text, /^<ultra_mode>/);
	assert.equal(sent[1]!.tools, undefined);
	assert.notEqual(sent[1]!.prompt_cache_key, sent[0]!.prompt_cache_key);
	assert.equal(sent[2]!.previous_response_id, "resp_1");
	assert.equal(sent[2]!.input[0].call_id, "call_1");
	assert.equal(sent[2]!.input[0].type, "function_call_output");
	assert.match(sent[2]!.input.at(-2).content[0].text, /^<ultra_mode>/);
	assert.equal(sent[2]!.input.at(-1).content, "Return only the scout code.");
	assert.ok(!JSON.stringify(result).includes(sent[2]!.input[0].output));
	sent.length = 0;
	readOnly = false;
	await assert.rejects(probeUltra(model, { apiKey: codexToken() }), /read-only scout/);
	assert.equal(sent.length, 1);
});
