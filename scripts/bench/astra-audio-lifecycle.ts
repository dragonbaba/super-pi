// Offline only. Exercise the actual Codex owner, CodeMode wire format and checkpoint projection.
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import { getModel } from "@super-pi/ai/compat";
import { buildOpenAICodexRequestBody, createOpenAICodexTransportOwner } from "../../packages/ai/src/api/openai-codex-responses.ts";
import { reserveAudioBytes } from "../../packages/ai/src/responses-audio.ts";
import type { AudioContent, Context, Model, UserMessage } from "../../packages/ai/src/types.ts";
import { CodemodeController } from "../../packages/coding-agent/src/core/codemode.ts";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager.ts";
import { extractCanonicalCompactionRequest, getContextMessages } from "../../packages/openai-server-compaction/src/index.ts";
import { applyRemoteHistoryPayloadPatch } from "../../packages/openai-server-compaction/src/openai.ts";
import { buildRemoteCompactionV2History, postCompactionResponseItems } from "../../packages/openai-server-compaction/src/remote-compaction.ts";
import { FakeCodexWebSocket } from "../../tests/helpers/codex-websocket-fixture.ts";
import { fixtureWav } from "../../tests/helpers/media-wav.ts";
import { codexToken } from "../../tests/helpers/responses-sse-fixture.ts";

assert.ok(global.gc, "Run with --expose-gc");
const model = getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
const artifact = { type: "compaction", encrypted_content: "synthetic" } as const;
const refs: WeakRef<object>[] = [], sockets: Socket[] = [], wire: number[] = [], meter: number[] = [];
const cache = { missing: 0, zero: 0, positive: 0 };
let regular = 0, compactions = 0, full = 0, reserved = 0, delivered = 0;
let expected: AudioContent[] = [];
class Socket extends FakeCodexWebSocket {
	constructor() { super(); sockets.push(this); }
	override send(frame: string) {
		wire.push(Buffer.byteLength(frame));
		assert.equal(meter[wire.length - 1], wire.at(-1));
		super.send(frame);
		FakeCodexWebSocket.sentBodies.pop();
	}
}

function clip(): AudioContent {
	const bytes = fixtureWav();
	bytes[bytes.length - 1] = expected.length;
	const block: AudioContent = { type: "audio", mimeType: "audio/wav", durationSeconds: 1, data: bytes.toString("base64") };
	expected.push(block);
	refs.push(new WeakRef(block));
	reserved += reserveAudioBytes(block);
	return block;
}

function reply(body: Record<string, any>) {
	const items = body.input;
	assert.equal(body.tools[0].name, "codemode");
	assert.equal(body.prompt_cache_key, "synthetic-audio");
	if (items.at(-1).type === "compaction_trigger") {
		assert.equal(body.previous_response_id, "resp_" + regular);
		assert.deepEqual(items, [{ type: "compaction_trigger" }]);
		compactions++;
		if (compactions === 1) return [{ type: "response.failed", response: { error: { message: "fixture rejected compression" } } }];
		return [{ type: "response.output_item.done", item: artifact },
			{ type: "response.completed", response: { id: "checkpoint", status: "completed", output: [artifact] } }];
	}
	const rebuild = regular === 0 || regular === 15 || regular === 32;
	if (rebuild) full++;
	assert.equal(body.previous_response_id, rebuild ? undefined : regular === 64 ? "checkpoint" : "resp_" + regular);
	if (!rebuild) assert.equal(items.length, 1);
	let count = 0, pairs = 0;
	for (const item of items) {
		if (item.call_id) {
			assert.equal(item.type, rebuild && pairs % 2 === 0 ? "custom_tool_call" : "custom_tool_call_output");
			assert.equal(item.call_id, "call_" + (rebuild ? (pairs - pairs % 2 + 1) : regular));
			pairs++;
		}
		const parts = item.output ?? item.content;
		if (Array.isArray(parts)) for (const part of parts) {
			if (part.type !== "input_audio") continue;
			const source = rebuild ? expected[count] : expected.at(-1);
			assert.ok(source && part.audio_url === "data:audio/wav;base64," + source.data);
			count++;
		}
	}
	assert.equal(count, rebuild ? regular + 1 : 1);
	assert.equal(pairs, rebuild ? regular + regular % 2 : regular % 2);
	delivered += count;
	const n = ++regular, tool = n % 2 === 1 && n < 65;
	const item = tool
		? { type: "custom_tool_call", id: "ctc_" + n, call_id: "call_" + n, name: "codemode", input: "text(" + n + ")" }
		: { type: "message", id: "msg_" + n, role: "assistant", content: [{ type: "output_text", text: "done", annotations: [] }] };
	const usage = { input_tokens: 128, output_tokens: 1, input_tokens_details: n % 3 ? { cached_tokens: n % 3 === 1 ? 0 : 64 } : {} };
	return [{ type: "response.output_item.added", output_index: 0, item: tool ? { ...item, input: "" } : { ...item, content: [] } },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "resp_" + n, status: "completed", output: [item], usage } }];
}

const times: number[] = [];
let peak = 0;
async function run() {
	const code = new CodemodeController(() => {});
	const owner = createOpenAICodexTransportOwner();
	const history: Context = { messages: [], tools: [code.definition] };
	refs.push(new WeakRef(owner), new WeakRef(history), new WeakRef(code));
	const options = { apiKey: codexToken(), sessionId: "synthetic-audio", transport: "websocket-cached" as const,
		maxRetries: 0, codexRemoteCompaction: true, onRequestBodyBytes(bytes: number) { meter.push(bytes); },
		fetch: async () => { throw new Error("unexpected HTTP replay"); } };
	try {
		for (let turn = 0; turn < 32; turn++) {
			history.messages.push({ role: "user", content: [{ type: "text", text: "request " + turn }, clip()], timestamp: turn });
			for (const request of [true, false]) {
				if (!request && turn === 7) sockets[0]!.close();
				const start = performance.now();
				const answer = await owner.stream(model, history, options).result();
				times.push(performance.now() - start);
				peak = Math.max(peak, process.memoryUsage().heapUsed);
				assert.equal(answer.stopReason, request ? "toolUse" : "stop", answer.errorMessage);
				const { cacheReadReported, cacheRead } = answer.usage;
				assert.equal(cacheReadReported, regular % 3 !== 0);
				if (cacheReadReported) assert.equal(cacheRead, regular % 3 === 1 ? 0 : 64);
				cache[!cacheReadReported ? "missing" : cacheRead ? "positive" : "zero"]++;
				history.messages.push(answer);
				if (request) {
					const call = answer.content[0];
					assert.ok(call?.type === "toolCall" && call.name === "codemode");
					history.messages.push({ role: "toolResult", toolName: call.name, toolCallId: call.id, timestamp: turn,
						isError: false, content: [{ type: "text", text: "result " + turn }, clip()] });
				}
			}
			if (turn !== 15 && turn !== 31) continue;
			const entries: SessionEntry[] = history.messages.map((message, i) => ({ type: "message", message,
				id: String(i), parentId: i ? String(i - 1) : null, timestamp: new Date(i).toISOString() }));
			const messages = getContextMessages(entries, model) as Context["messages"];
			const payload = buildOpenAICodexRequestBody(model, { ...history, messages }, options, options.sessionId);
			const preview = extractCanonicalCompactionRequest(payload, model, options.sessionId)!;
			assert.doesNotMatch(JSON.stringify(preview.input), /input_audio|UklGR/);
			if (turn === 15) {
				await assert.rejects(owner.compact(model, preview.payload, options), /fixture rejected compression/);
				assert.equal(owner.diagnostics.consumed, 1);
				continue;
			}
			const result = await owner.compact(model, preview.payload, options);
			assert.deepEqual(result.compactionItem, artifact);
			const checkpoint = buildRemoteCompactionV2History(preview.input, artifact);
			const next: UserMessage = { role: "user", content: [clip()], timestamp: 33 };
			const resumed = await owner.stream(model, { ...history, messages: [next] }, { ...options,
				onPayload: input => applyRemoteHistoryPayloadPatch({ payload: input as Record<string, unknown>,
					explicitHistory: [...checkpoint, ...postCompactionResponseItems(next, false)] }),
			}).result();
			assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
		}
	} finally {
		await owner.dispose();
		await code.close();
		expected = [];
	}
	for (const value of Object.values(owner.diagnostics)) assert.equal(value, 0);
}

const original = globalThis.WebSocket, inspector = new Session();
inspector.connect();
try {
	globalThis.WebSocket = Socket as unknown as typeof WebSocket;
	FakeCodexWebSocket.replies = reply;
	global.gc();
	const initial = process.memoryUsage().heapUsed;
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 8192, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	const cpu = process.cpuUsage();
	await run();
	const elapsed = process.cpuUsage(cpu);
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	const pending = [profile.head], sites: { site: string; bytes: number }[] = [];
	let sampled = 0, listeners = 0;
	while (pending.length) {
		const node = pending.pop()!;
		sampled += node.selfSize;
		if (node.selfSize) sites.push({ site: node.callFrame.functionName, bytes: node.selfSize });
		for (const child of node.children) pending.push(child);
	}
	for (const socket of sockets) for (const set of socket.listeners.values()) listeners += set.size;
	assert.equal(listeners, 0);
	assert.deepEqual(meter, wire);
	assert.deepEqual([regular, compactions, full, delivered, sockets.length], [65, 2, 3, 112, 3]);
	for (let i = 0; i < 5; i++) { await tick(); global.gc(); }
	const retained = refs.filter(ref => ref.deref()).length;
	assert.equal(retained, 0);
	const steady = times.filter((_ms, i) => i !== 0 && i !== 15 && i !== 32).sort((a, b) => a - b);
	console.log(JSON.stringify({ regular, compactions, full, delivered, reserved, cache, listeners, tracked: refs.length, retained,
		firstMs: times[0], reconnectMs: [times[15], times[32]], steadyP50Ms: steady[30], steadyP95Ms: steady[57], maxMs: Math.max(...times),
		fullBytes: [wire[0], wire[15], wire[33]], firstDeltaBytes: wire[1], compactBytes: [wire[32], wire[65]], resumedBytes: wire[66],
		cpuMicros: elapsed.user + elapsed.system, sampled, top: sites.sort((a, b) => b.bytes - a.bytes).slice(0, 5),
		initial, observedPeak: peak, finalHeap: process.memoryUsage().heapUsed, maxRSSKiB: process.resourceUsage().maxRSS }));
} finally {
	globalThis.WebSocket = original;
	FakeCodexWebSocket.replies = undefined;
	inspector.disconnect();
}
