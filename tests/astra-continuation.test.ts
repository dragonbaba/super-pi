import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryCredentialStore, type Model } from "@super-pi/ai";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import { probeContinuation } from "../scripts/bench/astra-continuation.ts";
import { encodeAstraEvidence } from "../scripts/bench/astra-evidence.ts";
import { FakeCodexWebSocket } from "./helpers/codex-websocket-fixture.ts";
import { codexToken, textEvents } from "./helpers/responses-sse-fixture.ts";

test("Astra probe preserves the third user across native compaction and rejects fixed replies", async t => {
	const runtime = await ModelRuntime.create({ modelsPath: null, credentials: new InMemoryCredentialStore() });
	const model = runtime.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
	const original = globalThis.WebSocket, send = FakeCodexWebSocket.prototype.send;
	t.after(() => {
		globalThis.WebSocket = original;
		FakeCodexWebSocket.replies = undefined;
		FakeCodexWebSocket.sentBodies.length = 0;
	});
	globalThis.WebSocket = FakeCodexWebSocket as unknown as typeof WebSocket;
	let stale = false;
	FakeCodexWebSocket.replies = body => {
		const id = "resp_" + FakeCodexWebSocket.sentBodies.length;
		if (body.input.some((item: any) => item.type === "compaction_trigger")) {
			const item = { type: "compaction", encrypted_content: "fixture" };
			return [{ type: "response.output_item.done", item, output_index: 0 },
				{ type: "response.completed", response: { id, status: "completed", output: [item] } }];
		}
		const text = stale && body.input.some((item: any) => item.type === "compaction") ? "READY" :
			body.input.find((item: any) => item.role === "user").content[0].text.split(" ").at(-1);
		const events: any[] = structuredClone(textEvents());
		events[1].delta = text;
		events[0].item.id = events[2].item.id = "msg_" + id;
		events[2].item.content[0].text = text;
		events[3].response.id = id;
		return events;
	};
	const result = await probeContinuation(model, { apiKey: codexToken() });
	assert.equal(result.results.length, 3);
	assert.deepEqual(result.results.map(row => row.cacheRead), [null, null, null]);
	assert.deepEqual(JSON.parse(encodeAstraEvidence(result).line), result);
	const missingUser = structuredClone(result);
	missingUser.results[2].user = 0;
	missingUser.results[2].persistent = 2;
	assert.throws(() => encodeAstraEvidence(missingUser), /continuation step/);
	const last = FakeCodexWebSocket.sentBodies[3]!;
	assert.equal(last.previous_response_id, undefined);
	assert.equal(last.input[1].type, "compaction");
	assert.match(FakeCodexWebSocket.sentBodies[1]!.input.at(-1).content[0].text, /^<current_time_reminder>/);
	assert.deepEqual(last.input.map((item: any) => item.role), ["developer", undefined, "user", "developer", "developer"]);
	assert.match(last.input[3].content[0].text, /^<persistent_mode>/);
	assert.equal(last.input[4].content, "Return only the latest user code.");
	assert.equal(FakeCodexWebSocket.prototype.send, send);
	FakeCodexWebSocket.sentBodies.length = 0;
	stale = true;
	await assert.rejects(probeContinuation(model, { apiKey: codexToken() }), /code mismatch/);
	assert.equal(FakeCodexWebSocket.sentBodies.length, 4);
	assert.equal(FakeCodexWebSocket.prototype.send, send);
});
