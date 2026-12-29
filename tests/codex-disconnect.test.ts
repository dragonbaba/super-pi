import assert from "node:assert/strict";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { Type } from "typebox";
import { createOpenAICodexTransportOwner } from "../packages/ai/src/api/openai-codex-responses.ts";
import { alphaModelRuntime, alphaSession } from "./helpers/alpha-session.ts";
import { FakeCodexWebSocket } from "./helpers/codex-websocket-fixture.ts";
import { codexModel, codexToken, sseFrames, textEvents } from "./helpers/responses-sse-fixture.ts";

const state = "x-codex-turn-state";
const model = { ...codexModel, id: "gpt-6.3-astra", baseUrl: "https://chatgpt.com/backend-api" };

const limitCode = "websocket_connection_limit_reached";
const limitMessage = "Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.";

async function simulate(scenario: "before" | "started" | "twice" | "exhausted" | "disabled" | "cancelled", socketError?: string) {
	const owner = createOpenAICodexTransportOwner();
	const calls: { transport: string; body: any; routed: boolean }[] = [];
	const sockets: FakeCodexWebSocket[] = [];
	const effects: number[] = [];
	const retries: string[] = [];
	let nextUser = false;
	let completed = 0;
	function events() {
		if (nextUser || completed === 2) return textEvents();
		const n = ++completed;
		const item = { type: "function_call", name: "probe", id: "fc_" + n, call_id: "call_" + n,
			arguments: JSON.stringify({ n }), status: "completed" };
		return [
			{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { id: "tool_" + n, status: "completed", output: [item] } },
		];
	}
	class Socket extends FakeCodexWebSocket {
		readonly routed: boolean;
		constructor(url: string, opts?: { headers?: HeadersInit }) {
			super(url, opts);
			this.routed = new Headers(opts?.headers).has(state);
		}
		override send(frame: string) {
			sockets.push(this);
			const body = JSON.parse(frame);
			const index = calls.push({ transport: "ws", body, routed: this.routed || !!body.client_metadata?.[state] });
			const drop = !nextUser && (index === 2 || (index === 3 && (scenario === "twice" || scenario === "exhausted")));
			const deliver = (event: unknown) => this.emit("message", { data: JSON.stringify(event) });
			queueMicrotask(() => {
				deliver({ type: "response.metadata", headers: { [state]: "synthetic-turn-route" } });
				if (drop) {
					if (socketError) {
						const item = { type: "function_call", name: "probe", id: "fc_partial", call_id: "call_partial", arguments: "" };
						deliver({ type: "response.output_item.added", output_index: 0, item });
						deliver({ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"n":99' });
						deliver({ type: "error", status: 400, error: { type: "invalid_request_error", code: socketError,
							message: socketError === "previous_response_not_found" ? "previous response not found" : limitMessage } });
						return;
					}
					if (scenario === "started") {
						deliver({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "partial", role: "assistant", content: [] } });
						deliver({ type: "response.output_text.delta", output_index: 0, delta: "partial before restart" });
					} else if (scenario !== "before") {
						deliver({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } });
					}
					this.readyState = 3;
					this.emit("close", { code: 1012, reason: "", wasClean: true });
					return;
				}
				for (const event of events()) deliver(event);
			});
		}
	}
	const fetch: typeof globalThis.fetch = async (_url, init) => {
		const raw = typeof init?.body === "string" ? init.body : zstdDecompressSync(init?.body as Uint8Array).toString();
		calls.push({ transport: "sse", body: JSON.parse(raw), routed: new Headers(init?.headers).has(state) });
		return new Response(sseFrames(events()), { headers: { "content-type": "text/event-stream" } });
	};
	const runtime = alphaModelRuntime((_model, context, options) => {
		assert.equal(globalThis.WebSocket, Socket);
		return owner.streamSimple(model, context, { ...options, apiKey: codexToken(), transport: "auto", maxRetries: 0, fetch });
	});
	const fixture = await alphaSession({ runtime, settings: { compaction: { enabled: false },
		retry: { enabled: scenario !== "disabled", maxRetries: scenario === "exhausted" ? 1 : 2, baseDelayMs: 1 } },
		customTools: [{ name: "probe", label: "probe", description: "synthetic", parameters: Type.Object({ n: Type.Number() }),
			execute: async (_id: string, args: { n: number }) => {
				effects.push(args.n);
				return { content: [{ type: "text", text: "success " + args.n }], details: {} };
			} }] });
	const original = globalThis.WebSocket;
	const originalFetch = globalThis.fetch;
	// An explicit fetch override also keeps the session dispatcher from installing undici globals.
	globalThis.fetch = fetch;
	globalThis.WebSocket = Socket as unknown as typeof WebSocket;
	try {
		const { session, internal, sessionManager } = fixture;
		await session.setModel(model);
		internal.subscribeToAgent();
		session.subscribe(event => {
			if (event.type.startsWith("auto_retry")) retries.push(event.type);
			if (event.type === "auto_retry_start" && scenario === "cancelled") session.abortRetry();
		});
		await session.prompt("run two tools");
		const render = () => internal.chatContainer.render(110).join("\n") as string;
		const live = render();
		internal.chatContainer.clear();
		internal.renderSessionEntries(sessionManager.getBranch());
		const rebuilt = render();
		const entries = sessionManager.getEntries();
		const messages = entries.flatMap(entry => entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []);
		assert.doesNotMatch(JSON.stringify(entries), /synthetic-turn-route/);
		assert.equal(internal.retryCandidate, undefined);
		assert.equal(owner.diagnostics.fallbacks, 0, JSON.stringify(messages.map(m => [m.errorMessage, m.diagnostics])));
		nextUser = true;
		await session.prompt("independent next turn");
		assert.equal(calls.at(-1)?.transport, "ws");
		assert.equal(calls.at(-1)?.routed, false);
		return { calls: calls.slice(0, -1), sockets, effects, retries, live, rebuilt, messages };
	} finally {
		globalThis.WebSocket = original;
		globalThis.fetch = originalFetch;
		await fixture.release();
		await owner.dispose();
		for (const count of Object.values(owner.diagnostics)) assert.equal(count, 0);
	}
}

test("Codex 1012 after stream start retries the pending response with full paired history, then resumes deltas", async () => {
	const { calls, effects, retries, live, rebuilt, messages } = await simulate("started");
	assert.deepEqual(calls.map(c => c.transport), ["ws", "ws", "ws", "ws"]);
	assert.deepEqual(calls.map(c => c.body.previous_response_id), [undefined, "tool_1", undefined, "tool_2"]);
	assert.equal(calls[2].routed, true);
	assert.deepEqual(calls[2].body.input.filter((i: any) => i.call_id).map((i: any) => [i.type, i.call_id]),
		[["function_call", "call_1"], ["function_call_output", "call_1"]]);
	assert.deepEqual(effects, [1, 2]);
	assert.deepEqual(retries, ["auto_retry_start", "auto_retry_end"]);
	assert.equal(messages[1].providerFailure, "transient");
	assert.equal(messages[1].diagnostics?.[0].details?.recovery, "reconnect");
	assert.equal(messages[2].codexRequestTrace?.recovery, "reconnected");
	assert.equal(messages[3].codexRequestTrace?.recovery, undefined);
	for (const output of [live, rebuilt]) assert.match(output, /partial before restart/);
	assert.doesNotMatch(live + rebuilt, /WebSocket closed 1012/);
});

for (const code of [limitCode, "previous_response_not_found"]) {
	test("Codex session recovers " + code + " during tool arguments without replaying work", async () => {
		const { calls, sockets, effects, retries, live, rebuilt, messages } = await simulate("started", code);
		assert.deepEqual(retries, ["auto_retry_start", "auto_retry_end"]);
		assert.deepEqual(effects, [1, 2]);
		assert.deepEqual(calls.map(c => c.transport), ["ws", "ws", "ws", "ws"]);
		assert.equal(sockets[1].readyState, 3);
		assert.notEqual(sockets[1], sockets[2]);
		assert.equal(sockets[2], sockets[3]);
		assert.deepEqual(calls.map(c => c.body.previous_response_id), [undefined, "tool_1", undefined, "tool_2"]);
		assert.equal(calls[2].routed, true);
		assert.deepEqual(calls[2].body.input.filter((i: any) => i.call_id).map((i: any) => [i.type, i.call_id]),
			[["function_call", "call_1"], ["function_call_output", "call_1"]]);
		assert.equal(messages[1].providerFailure, "transient");
		assert.equal(messages[1].providerErrorCode, code);
		assert.ok(messages[1].content.some(c => c.type === "toolCall" && c.id.startsWith("call_partial")));
		assert.equal(messages[1].diagnostics?.[0].details?.recovery, "reconnect");
		assert.equal(messages[2].codexRequestTrace?.recovery, "reconnected");
		assert.equal(messages[3].codexRequestTrace?.recovery, undefined);
		for (const output of [live, rebuilt]) {
			assert.match(output, /probe — not executed/);
			assert.doesNotMatch(output, /websocket connection limit reached|previous response not found/);
		}
	});
}

for (const scenario of ["disabled", "cancelled", "exhausted", "started"] as const) {
	test("Codex late limit respects retry policy and requires a structured error code: " + scenario, async () => {
		const { calls, effects, retries, live, rebuilt } = await simulate(scenario, scenario === "started" ? "other_error" : limitCode);
		assert.equal(calls.length, scenario === "exhausted" ? 3 : 2);
		assert.deepEqual(effects, [1]);
		assert.deepEqual(retries, scenario === "disabled" || scenario === "started" ? [] : ["auto_retry_start", "auto_retry_end"]);
		for (const output of [live, rebuilt]) assert.equal(output.match(/websocket connection limit reached/g)?.length, 1);
	});
}

test("Codex repeated late limits fall back only for this turn", async () => {
	const { calls, effects, messages } = await simulate("twice", limitCode);
	assert.deepEqual(calls.map(c => c.transport), ["ws", "ws", "ws", "sse", "sse"]);
	assert.deepEqual(effects, [1, 2]);
	assert.equal(messages[2].diagnostics?.[0].details?.recovery, "sse");
	assert.equal(messages[3].codexRequestTrace?.recovery, "temporary-sse");
});

test("cancelling Codex backoff issues no retry and leaves the journal intact", async () => {
	const { calls, effects, retries, messages, live, rebuilt } = await simulate("cancelled");
	assert.equal(calls.length, 2);
	assert.deepEqual(effects, [1]);
	assert.deepEqual(retries, ["auto_retry_start", "auto_retry_end"]);
	assert.equal(messages.at(-1)?.stopReason, "error");
	for (const output of [live, rebuilt]) assert.equal(output.match(/WebSocket closed 1012/g)?.length, 1);
});

test("Codex 1012 before output uses SSE once without consuming session retries", async () => {
	const { calls, effects, retries, messages } = await simulate("before");
	assert.deepEqual(calls.map(c => c.transport), ["ws", "ws", "sse", "ws"]);
	assert.deepEqual(effects, [1, 2]);
	assert.deepEqual(retries, []);
	assert.equal(messages[1].codexRequestTrace?.recovery, "temporary-sse");
	assert.equal(messages[2].codexRequestTrace?.recovery, "reconnected");
});

test("Codex repeated disconnects use SSE through the rest of the current turn only", async () => {
	const { calls, effects, retries, live, rebuilt, messages } = await simulate("twice");
	assert.deepEqual(calls.map(c => c.transport), ["ws", "ws", "ws", "sse", "sse"]);
	assert.equal(calls[3].routed, true);
	assert.deepEqual(effects, [1, 2]);
	assert.deepEqual(retries, ["auto_retry_start", "auto_retry_start", "auto_retry_end"]);
	assert.equal(messages[2].diagnostics?.[0].details?.recovery, "sse");
	assert.equal(messages[3].codexRequestTrace?.recovery, "temporary-sse");
	assert.doesNotMatch(live + rebuilt, /WebSocket closed 1012/);
});

for (const scenario of ["exhausted", "disabled"] as const) {
	test(`Codex retry ${scenario} keeps the terminal failure visible once and never replays effects`, async () => {
		const { calls, effects, live, rebuilt } = await simulate(scenario);
		assert.equal(calls.length, scenario === "disabled" ? 2 : 3);
		assert.deepEqual(effects, [1]);
		for (const output of [live, rebuilt]) assert.equal(output.match(/WebSocket closed 1012/g)?.length, 1);
	});
}
