import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { BoundedJson } from "@super-pi/codemode/bounded-json";
import { getModel } from "@super-pi/ai/compat";
import { buildOpenAICodexRequestBody, createOpenAICodexTransportOwner } from "../packages/ai/src/api/openai-codex-responses.ts";
import { buildOpenAIResponsesRequestBody, stream as streamAPI } from "../packages/ai/src/api/openai-responses.ts";
import { modelKey } from "../packages/openai-server-compaction/src/openai.ts";
import { prepareHttpFallbackPayload } from "../packages/openai-server-compaction/src/openai-ws-stream.ts";
import { extractCanonicalCompactionRequest, getContextMessages } from "../packages/openai-server-compaction/src/index.ts";
import { remainingToolAudioBytes } from "../packages/coding-agent/src/core/request-audio-budget.ts";
import { SessionManager, type SessionEntry } from "../packages/coding-agent/src/core/session-manager.ts";
import { codexToken, responsesOutput, sseFrames, textEvents } from "./helpers/responses-sse-fixture.ts";
import {
	acceptsAudio, assertResponsesAudio, deriveModelCapabilities, reserveAudioBytes, MAX_INLINE_AUDIO_BYTES, MAX_DECODED_AUDIO_BYTES,
	type AssistantMessage, type Model,
	audioNotice, conservativeModelCapabilities, contextForModelCapabilities, estimateMessageTokens,
	type AudioContent, type Context, type ToolResultMessage, type UserMessage,
} from "../packages/ai/src/index.ts";
import { convertResponsesMessages } from "../packages/ai/src/api/openai-responses-shared.ts";
import { buildRemoteCompactionV2History } from "../packages/openai-server-compaction/src/remote-compaction.ts";
import { toProtocolModelMetadata, toProtocolUserMessage, toProtocolToolResultMessage } from "../packages/server/src/protocol.ts";
import { estimateTokens, prepareCompaction } from "../packages/coding-agent/src/core/compaction/compaction.ts";
import { serializeConversation } from "../packages/coding-agent/src/core/compaction/utils.ts";
import { CodemodeController } from "../packages/coding-agent/src/core/codemode.ts";
import { NestedToolDispatch } from "../packages/agent/src/nested-tool-dispatch.ts";
import { boundCodemodeResult, capCodemodeOutput, persistCodemodeResult, MAX_CODEMODE_AUDIO_CHARS } from "../packages/coding-agent/src/core/codemode-result.ts";
import { createToolResultPresentationOwner } from "../packages/coding-agent/src/core/tool-result-presentation.ts";
import { estimateToolOutputTokens } from "../packages/coding-agent/src/core/tool-output-budget.ts";
import { jsonMessages, toJsonEvent } from "../packages/coding-agent/src/modes/json-event.ts";
import type { AgentSessionEvent } from "../packages/coding-agent/src/core/agent-session.ts";
import { sessionFixture } from "./codemode-recovery/fixture.ts";

function wav(seconds = 1): AudioContent {
	const bytes = Buffer.alloc(44 + 32000 * seconds);
	bytes.write("RIFF");
	bytes.writeUInt32LE(bytes.length - 8, 4);
	bytes.write("WAVEfmt ", 8);
	bytes.writeUInt32LE(16, 16);
	bytes.writeUInt16LE(1, 20);
	bytes.writeUInt16LE(1, 22);
	bytes.writeUInt32LE(16000, 24);
	bytes.writeUInt32LE(32000, 28);
	bytes.writeUInt16LE(2, 32);
	bytes.writeUInt16LE(16, 34);
	bytes.write("data", 36);
	bytes.writeUInt32LE(bytes.length - 44, 40);
	return { type: "audio", mimeType: "audio/wav", data: bytes.toString("base64"), durationSeconds: seconds, source: "clip.wav", startSeconds: 13.8 };
}

const clip = Object.freeze(wav());
const user: UserMessage = { role: "user", content: [clip], timestamp: 1 };
const call = { type: "toolCall", id: "call1", name: "probe", arguments: { code: "text(1)" } } as const;
const result: ToolResultMessage = { role: "toolResult", content: [clip], toolName: call.name, toolCallId: call.id, isError: false, timestamp: 3 };
const codex = getModel("openai-codex", "gpt-6.3-astra");

function checkNotice(value: unknown): void {
	const text = JSON.stringify(value);
	assert.match(text, /audio\/wav clip\.wav \[13\.8, 14\.8\)s omitted/);
	assert.doesNotMatch(text, /UklGR|input_image|input_audio|no tool output/);
}

const api = getModel("openai", "gpt-6.3-astra") as Model<"openai-responses">;
const subscription = codex as Model<"openai-codex-responses">;
const assistant: AssistantMessage = { ...responsesOutput(codex.api), provider: codex.provider, model: codex.id,
	content: [call], timestamp: 2, stopReason: "toolUse" };
const expected = { type: "input_audio", audio_url: "data:audio/wav;base64," + clip.data };
const follow: UserMessage = { role: "user", content: "continue", timestamp: 4 };
const context: Context = { messages: [user, assistant, result, follow] };

test("legacy replay omits retained audio while reserving new audio exactly once", () => {
	const manager = SessionManager.inMemory();
	const kept = manager.appendMessage(user);
	manager.appendMessage(assistant);
	manager.appendMessage(result);
	manager.appendCompaction("prior", kept, 50000);
	checkNotice(manager.buildSessionContext().messages);
	assert.equal(remainingToolAudioBytes({sessionManager:manager} as any, subscription), MAX_DECODED_AUDIO_BYTES);
	manager.appendMessage(user);
	assert.equal(remainingToolAudioBytes({sessionManager:manager} as any, subscription), MAX_DECODED_AUDIO_BYTES - reserveAudioBytes(clip));
	assert.match(JSON.stringify(manager.getEntries()), /UklGR/);
});

test("only the two Astra endpoints accept user audio and only sign-in accepts both tool protocols", () => {
	for (const target of [api, subscription]) {
		assert.equal(acceptsAudio(target, "user"), true);
		assert.equal(acceptsAudio(target, "toolResult"), target === subscription);
		assert.deepEqual(toProtocolModelMetadata(target, true).input, ["text", "image"]);
		const alternate = { ...target, baseUrl: target.baseUrl + ".example.invalid" };
		assert.equal(deriveModelCapabilities(alternate).inputModalities.audio, false);
		checkNotice(contextForModelCapabilities(alternate, context));
		checkNotice(contextForModelCapabilities({ ...target, id: "gpt-6.2-sol" }, context));
		checkNotice(contextForModelCapabilities({ ...target, input: ["text", "image"] }, context));
		for (const grammar of [true, false]) {
			const input = convertResponsesMessages(target, context, new Set([target.provider]),
				grammar ? { grammarToolInputProperties: new Map([[call.name, "code"]]) } : undefined);
			assert.deepEqual(input[0], { role: "user", content: [expected] });
			const output = input.find(item => item.type === (grammar ? "custom_tool_call_output" : "function_call_output"));
			assert.ok(output && "output" in output && "call_id" in output && output.call_id === call.id);
			if (target === subscription) assert.deepEqual(output.output, [expected]);
			else checkNotice(output);
			assertResponsesAudio(target, contextForModelCapabilities(target, context), { input, model: target.id });
		}
	}
});

test("post-checkpoint audio uses fresh user content and the original call protocol without rewriting the artifact", () => {
	const artifact = { type: "compaction", encrypted_content: "checkpoint" };
	const journal = [{ role: "user", content: [{type: "input_text", text: audioNotice(clip, "compacted")}] }, artifact];
	const saved = JSON.stringify(journal);
	for (const grammar of [true, false]) {
		const patched = buildOpenAICodexRequestBody(subscription, { ...context,
			responsesHistory: { checkpointId: "audio", scope: "test", items: journal, version: 2, reservedTokens: 1 } }, {}, "audio",
			grammar ? new Map([[call.name, "code"]]) : undefined);
		assert.equal(patched.previous_response_id, undefined);
		assertResponsesAudio(subscription, context, patched);
		const input = patched.input as unknown as Record<string, unknown>[];
		checkNotice(input[0]);
		assert.deepEqual(input[1], artifact);
		assert.deepEqual(input[2], { role: "user", content: [expected] });
		assert.equal(input[3].type, grammar ? "custom_tool_call" : "function_call");
		assert.equal(input[4].type, grammar ? "custom_tool_call_output" : "function_call_output");
		assert.equal(input[3].call_id, call.id);
		assert.equal(input[4].call_id, call.id);
		assert.deepEqual(input[4].output, [expected]);
		assert.match(JSON.stringify(input.at(-1)), /continue/);
		const stale = { ...patched, input: journal };
		assert.throws(() => assertResponsesAudio(subscription, context, stale), /removed required audio/);
	}
	assert.equal(JSON.stringify(journal), saved);
	checkNotice(journal);
});

test("local retained tails and remote previews release audio without changing the original journal", () => {
	const entries: SessionEntry[] = [];
	for (let index = 0; index < 12; index++) {
		entries.push({ type: "message", id: String(index), parentId: entries.at(-1)?.id ?? null,
			timestamp: new Date(index).toISOString(), message: index === 11 ? user :
				{ role: "user", content: "history".repeat(160), timestamp: index } });
	}
	const local = prepareCompaction(entries, { enabled: true, reserveTokens: 100, keepRecentTokens: 100 });
	assert.ok(local);
	checkNotice(local.retainedTail);
	checkNotice(getContextMessages(entries));
	assert.ok(JSON.stringify(entries.at(-1)).includes(clip.data));
});

test("API WebSocket and HTTP fallback discard a count-only previous id and project tool audio as text", async () => {
	const projected = contextForModelCapabilities(api, context);
	const key = modelKey(api);
	const items = buildOpenAIResponsesRequestBody(api, context, {}).input as unknown[];
	assert.deepEqual(items[0], { role: "user", content: [expected] });
	checkNotice(items[2]);
	assertResponsesAudio(api, projected, { model: api.id, input: items });
	const payload = buildOpenAIResponsesRequestBody(api, context, {});
	const fallback = await prepareHttpFallbackPayload({ payload, payloadModel: api, context, model: api,
		originalOnPayload: () => ({ ...payload, previous_response_id: "old" }),
		remoteCompactionState: undefined, continuationState: { responseId: "old", contextLength: 3, modelKey: key, updatedAt: 0 } });
	assert.deepEqual(fallback, payload);
	assertResponsesAudio(api, projected, fallback);
	const alternate = buildOpenAIResponsesRequestBody({ ...api, baseUrl: "https://example.invalid" }, context, {}).input as unknown[];
	checkNotice(alternate[0]);
	checkNotice(alternate[2]);
});

test("decoded reservations use PCM rather than duration claims and include every history item", () => {
	assert.equal(reserveAudioBytes(clip), 48000);
	assert.throws(() => reserveAudioBytes({ ...clip, durationSeconds: 0.1 }), /duration/);
	assert.throws(() => reserveAudioBytes({ ...clip, data: clip.data.slice(0, -4) + "00!0" }), /PCM WAV/);
	const corrupt = Buffer.from(clip.data, "base64");
	corrupt.writeUInt32LE(2 ** 31, 40);
	assert.throws(() => reserveAudioBytes({ ...clip, data: corrupt.toString("base64") }), /PCM WAV/);
	// Slow the sample clock to exercise the time limit independently of the URL limit.
	corrupt.writeUInt32LE(corrupt.length - 44, 40);
	corrupt.writeUInt32LE(10, 24);
	corrupt.writeUInt32LE(20, 28);
	assert.throws(() => reserveAudioBytes({ ...clip, data: corrupt.toString("base64"), durationSeconds: 1600 }), /20 minutes/);
	assert.throws(() => reserveAudioBytes({ ...clip, data: "A".repeat(MAX_INLINE_AUDIO_BYTES) }), /50 MiB/);
	const n = Math.floor(MAX_DECODED_AUDIO_BYTES / reserveAudioBytes(clip));
	const history: Context = { messages: Array(n).fill(user) };
	const body = { model: api.id, input: Array(n).fill({ role: "user", content: [expected] }) };
	assertResponsesAudio(api, history, body);
	history.messages.push(user);
	body.input.push(body.input[0]);
	assert.throws(() => assertResponsesAudio(api, history, body), /64 MiB/);
});

test("an audio refusal permits text recovery and fresh audio on the same route, transient failures do not retire audio", () => {
	for (const errorMessage of ["400 invalid_audio", "input_audio is not supported", "Audio request rejected. Invalid clip.",
		"Codex error: Audio input is not supported by this model."]) {
		const failed: AssistantMessage = { ...assistant, content: [], stopReason: "error", errorMessage };
		const next = { messages: [user, failed, follow] };
		const projected = contextForModelCapabilities(subscription, next);
		checkNotice(projected.messages[0]);
		assert.equal(projected.messages[1], failed);
		checkNotice(buildOpenAICodexRequestBody(subscription, next, {}, "audio").input);
		const replay = buildOpenAICodexRequestBody(subscription, { messages: [...next.messages, user] }, {}, "audio");
		checkNotice(replay.input?.[0]);
		assert.deepEqual(replay.input?.at(-1), { role: "user", content: [expected] });
		assert.equal(contextForModelCapabilities(api, next), next);
	}
	for (const errorMessage of ["401 invalid token", "fetch failed", "429 requests exceeded", "input_audio connection timed out",
		"Audio input connection timed out", "Video input is not supported by this model."]) {
		const next: Context = { messages: [user, { ...assistant, content: [], stopReason: "error", errorMessage }, follow] };
		assert.equal(contextForModelCapabilities(subscription, next), next);
	}
});

test("the public API serializes only user WAV and keeps the tool receipt at the HTTP boundary", async () => {
	const bodies: string[] = [];
	const answer = await streamAPI(api, context, { apiKey: "offline-fixture", maxRetries: 0,
		fetch: async (_url, init) => {
			bodies.push(String(init?.body));
			return new Response(sseFrames(textEvents()), { headers: { "content-type": "text/event-stream" } });
		} }).result();
	assert.equal(answer.stopReason, "stop", answer.errorMessage);
	assert.equal(bodies.length, 1);
	const input = JSON.parse(bodies[0]).input;
	assert.deepEqual(input[0].content, [expected]);
	assert.equal(input[2].call_id, call.id);
	checkNotice(input[2]);
});

test("SSE compaction accepts only exact audio omissions with the same user, tool pair and response", async t => {
	const code = new CodemodeController(() => {});
	t.after(() => code.close());
	for (const kind of ["function", "custom", "rejected", "mixed", "edited"]) {
		const owner = createOpenAICodexTransportOwner();
		t.after(() => owner.dispose());
		const artifact = { type: "compaction", encrypted_content: "test" } as const;
		const done = [{ type: "response.output_item.done", item: artifact },
			{ type: "response.completed", response: { id: "shorter", status: "completed", output: [artifact] } }];
		const bodies: string[] = [];
		const settings = { apiKey: codexToken(), sessionId: "sse-" + kind, transport: "sse" as const,
			codexRemoteCompaction: true, maxRetries: 0, fetch: async (_url: unknown, init?: RequestInit) => {
				bodies.push(typeof init?.body === "string" ? init.body : zstdDecompressSync(init!.body as Uint8Array).toString());
				return new Response(sseFrames(bodies.length === 2 ? done : textEvents()), { headers: { "content-type": "text/event-stream" } });
			} };
		const name = kind === "custom" ? "codemode" : call.name;
		const history: Context = { messages: [
			{ ...user, content: [{ type: "text", text: "question" }, clip] },
			{ ...assistant, content: [{ ...call, name }] },
			{ ...result, toolName: name, content: [{ type: "text", text: "before" }, clip, { type: "text", text: "after" }] },
		] };
		if (kind === "custom") {
			history.tools = [code.definition];
			history.messages.push({ ...user, content: [clip, { type: "image", mimeType: "image/png", data: "aW1n" }] });
		}
		if (kind === "rejected" || kind === "mixed") {
			history.messages.push({ ...assistant, content: [], stopReason: "error", errorMessage: "400 invalid_audio" });
			if (kind === "mixed") history.messages.push(user);
		}
		history.messages.push(follow);
		const response = await owner.stream(subscription, history, { ...settings, onPayload(payload) {
			if (kind === "edited") (payload as any).input[0].content[0].text = "overwritten";
		} }).result();
		assert.equal(response.stopReason, "stop", response.errorMessage);
		assert.ok(bodies[0].includes(name === "codemode" ? "custom_tool_call_output" : "function_call_output"));
		assert.equal(bodies[0].includes("input_audio"), kind !== "rejected");
		const entries: SessionEntry[] = [...history.messages, response].map((message, i) => ({
			type: "message", id: String(i), timestamp: new Date(i).toISOString(), parentId: i ? String(i - 1) : null, message,
		}));
		const messages = getContextMessages(entries, subscription) as Context["messages"];
		const payload = buildOpenAICodexRequestBody(subscription, { ...history, messages }, settings, settings.sessionId);
		const preview = extractCanonicalCompactionRequest(payload, subscription, settings.sessionId)!;
		const serialized = JSON.stringify(preview.payload);
		assert.doesNotMatch(serialized, /input_audio|UklGR/);
		assert.equal(serialized.includes("earlier audio request rejected"), kind === "rejected" || kind === "mixed");
		for (const term of ["question", "clip.wav", "before", "call1", "héllo✓"]) {
			const changed = serialized.replace(term, "mismatch");
			assert.notEqual(changed, serialized);
			await assert.rejects(owner.compact(subscription, JSON.parse(changed), settings), /input prefix differs/);
		}
		assert.equal(bodies.length, 1);
		if (kind === "edited") {
			await assert.rejects(owner.compact(subscription, preview.payload, settings), /input prefix differs/);
			assert.equal(bodies.length, 1);
			continue;
		}
		const compact = await owner.compact(subscription, preview.payload, { ...settings, shapeDiagnostics: true });
		assert.equal(compact.diagnostics?.inputPrefix, kind === "rejected");
		assert.equal(compact.diagnostics?.audioOmissionPrefix, kind === "rejected" ? undefined : true);
		assert.equal(JSON.parse(bodies[1]).input.at(-1).type, "compaction_trigger");
		assert.doesNotMatch(bodies[1], /input_audio|UklGR/);
		assert.deepEqual(compact.compactionItem, artifact);
		const checkpoint = buildRemoteCompactionV2History(preview.input, artifact);
		assert.doesNotMatch(JSON.stringify(checkpoint), /input_audio|UklGR/);
		const resumed = await owner.stream(subscription, { ...history, messages: [user],
			responsesHistory: { checkpointId: "audio", scope: "test", items: checkpoint, version: 2, reservedTokens: 1 } }, settings).result();
		assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
		assert.equal(bodies.length, 3);
		assert.equal(bodies[2].split("input_audio").length, 2);
		assert.deepEqual(JSON.parse(bodies[2]).input.at(-1).content, [expected]);
	}
});

test("a code-only subscription rejection is recoverable on the next text turn", async t => {
	const owner = createOpenAICodexTransportOwner();
	t.after(() => owner.dispose());
	const bodies: string[] = [];
	const settings = { apiKey: codexToken(), transport: "sse" as const, maxRetries: 0,
		fetch: async (_url: unknown, init?: RequestInit) => {
			bodies.push(typeof init?.body === "string" ? init.body : zstdDecompressSync(init!.body as Uint8Array).toString());
			if (bodies.length === 1) return new Response(JSON.stringify({ error: { code: "invalid_audio", message: "Bad format" } }), { status: 400 });
			return new Response(sseFrames(textEvents()), { headers: { "content-type": "text/event-stream" } });
		} };
	const failed = await owner.stream(subscription, { messages: [user] }, settings).result();
	assert.equal(failed.stopReason, "error");
	assert.match(failed.errorMessage!, /Audio request rejected/);
	assert.deepEqual(JSON.parse(bodies[0]).input[0].content, [expected]);
	const resumed = await owner.stream(subscription, { messages: [user, failed, follow] }, settings).result();
	assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
	assert.equal(bodies.length, 2);
	checkNotice(JSON.parse(bodies[1]).input);
});

test("a subscription audio refusal drops only the rejected soundtrack from the next video request", async t => {
	const owner = createOpenAICodexTransportOwner();
	const code = new CodemodeController(() => {});
	t.after(() => owner.dispose());
	t.after(() => code.close());
	const frame = { type: "image", mimeType: "image/png", data: "aW1n" } as const;
	const video: ToolResultMessage = { ...result, toolName: "codemode", content: [frame, clip] };
	const history: Context = { tools: [code.definition], messages: [
		{ ...user, content: "inspect video" }, { ...assistant, content: [{ ...call, name: "codemode" }] }, video,
	] };
	const bodies: string[] = [];
	const settings = { apiKey: codexToken(), transport: "sse" as const, maxRetries: 0,
		fetch: async (_url: unknown, init?: RequestInit) => {
			const json = typeof init?.body === "string" ? init.body : zstdDecompressSync(init!.body as Uint8Array).toString();
			bodies.push(json);
			if (bodies.length === 1) return new Response(JSON.stringify({ detail: "Audio input is not supported by this model." }), { status: 400 });
			return new Response(sseFrames(textEvents()), { headers: { "content-type": "text/event-stream" } });
		} };
	const failed = await owner.stream(subscription, history, settings).result();
	assert.equal(failed.stopReason, "error");
	assert.match(bodies[0]!, /input_audio/);
	history.messages.push(failed, follow);
	const resumed = await owner.stream(subscription, history, settings).result();
	assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
	assert.equal(bodies.length, 2);
	assert.ok(!/input_audio|UklGR/.test(bodies[1]!), "the follow-up replayed rejected audio");
	const outputs = JSON.parse(bodies[1]!).input.filter((item: any) => item.type === "custom_tool_call_output");
	assert.equal(outputs.length, 1);
	assert.equal(outputs[0].call_id, call.id);
	assert.match(JSON.stringify(outputs[0].output), /earlier audio request rejected/);
	assert.ok(outputs[0].output.some((part: any) => part.type === "input_image" && part.image_url.endsWith(frame.data)));
	assert.deepEqual(video.content, [frame, clip]);
});

test("the final send gate rejects changed media and incompatible models before network dispatch", async t => {
	const owner = createOpenAICodexTransportOwner();
	t.after(() => owner.dispose());
	let sent = 0;
	const settings = { apiKey: codexToken(), transport: "sse" as const, maxRetries: 0,
		fetch: async () => { sent++; return new Response(sseFrames(textEvents()), { headers: { "content-type": "text/event-stream" } }); } };
	for (const change of [{ input: [] }, { model: "gpt-6.2-sol" }, { previous_response_id: "unverified" },
		{ input: [{ role: "user", content: [{ ...expected, audio_url: expected.audio_url.slice(0, -4) + "abcd" }] }] }]) {
		const failed = await owner.stream(subscription, { messages: [user] }, { ...settings,
			onPayload: payload => ({ ...payload as object, ...change }) }).result();
		assert.equal(failed.stopReason, "error");
		assert.match(failed.errorMessage!, /Audio request rejected/);
	}
	assert.equal(sent, 0);
	const bad: UserMessage = { ...user, content: [{ ...clip, durationSeconds: 9 }] };
	const failed = await owner.stream(subscription, { messages: [bad] }, settings).result();
	assert.equal(failed.stopReason, "error");
	assert.equal(sent, 0);
	const resumed = await owner.stream(subscription, { messages: [bad, failed, follow] }, { ...settings,
		onPayload(payload) { assert.doesNotMatch(JSON.stringify(payload), /UklGR|input_audio/); } }).result();
	assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
	assert.equal(sent, 1);
});

test("audio projection after restart leaves the canonical user, call pairing and next turn intact", () => {
	const tail: UserMessage = { role: "user", content: "continue", timestamp: 4 };
	const context: Context = JSON.parse(JSON.stringify({ messages: [user, {
		role: "assistant", content: [call], provider: codex.provider, api: codex.api, model: codex.id,
		timestamp: 2, stopReason: "toolUse",
	}, result, tail] }));
	const original = structuredClone(context);
	for (const model of [getModel("openai", "gpt-6.2-sol"), getModel("openai-codex", "gpt-6.2-sol"), { ...codex, baseUrl: "https://example.invalid" }]) {
		const projected = contextForModelCapabilities(model, context);
		assert.notEqual(projected, context);
		assert.equal(projected.messages[1], context.messages[1]);
		assert.equal(projected.messages[3], context.messages[3]);
		checkNotice(projected.messages[0]);
		checkNotice(projected.messages[2]);
		assert.equal(contextForModelCapabilities(model, projected), projected);
		for (const grammar of [true, false]) {
			const items = convertResponsesMessages(model, context, new Set([model.provider]),
				grammar ? { grammarToolInputProperties: new Map([[call.name, "code"]]) } : undefined);
			const output = items.find(item => item.type === (grammar ? "custom_tool_call_output" : "function_call_output"));
			assert.ok(output && "call_id" in output && output.call_id === call.id);
			checkNotice(output);
			checkNotice(items[0]);
			assert.match(JSON.stringify(items.at(-1)), /continue/);
		}
		assert.deepEqual(context, original);
	}
	const plain = contextForModelCapabilities({ ...codex, capabilities: conservativeModelCapabilities() }, context);
	assert.equal(plain.messages[2]?.role, "user");
	checkNotice(plain.messages[2]);
	assert.deepEqual(context, original);
});

test("audio survives as a reference in local and remote summaries and text/image RPC clients", () => {
	for (const message of [user, result]) {
		checkNotice(getContextMessages([{ type: "message", message } as SessionEntry], subscription));
		checkNotice(serializeConversation([message]));
		assert.equal(estimateTokens(message), 10);
		assert.equal(estimateMessageTokens(message), 10);
	}
	checkNotice(toProtocolUserMessage(user, { id: "one" }));
	checkNotice(toProtocolToolResultMessage(result, { id: "two", call }));
	const presentation = createToolResultPresentationOwner({ enabled: true, budgetTokens: 1024 }, "audio")!;
	try {
		const view = presentation.create([clip], call.id)!;
		assert.equal(view.modelContent[0], clip);
		checkNotice(view.uiContent);
	} finally { presentation.dispose(); }
	let exact = false;
	estimateToolOutputTokens([clip], { estimateToolOutputTokens(input) {
		assert.equal(input.imageCount, 0);
		assert.deepEqual(input.textBlocks, []);
		exact = true;
		return 0;
	} });
	assert.equal(exact, true);
});

test("CLI JSON and RPC events and history omit audio without changing session messages or ordinary events", () => {
	const next: UserMessage = { role: "user", content: "continue", timestamp: 4 };
	const history = [user, result, next];
	const projected = jsonMessages(history);
	assert.equal(projected[2], next);
	assert.equal(jsonMessages(projected), projected);
	assert.deepEqual(history[1]!.content, [clip]);
	checkNotice(projected[0]);
	checkNotice(projected[1]);
	const details = { toolName: call.name, toolCallId: call.id, args: {} };
	const events: AgentSessionEvent[] = [
		{ type: "message_start", message: user },
		{ type: "message_end", message: result, toolResultPresentation: { version: 1, modelContent: [clip] } },
		{ type: "entry_appended", entry: { type: "message", message: user, id: "one", timestamp: "2026-12-14", parentId: null } },
		{ type: "agent_end", messages: history, willRetry: false },
		{ type: "turn_end", message: next, toolResults: [result] },
		{ type: "tool_execution_update", ...details, partialResult: { content: [clip] } },
		{ type: "tool_execution_end", ...details, result, isError: false },
	];
	for (const event of events) {
		checkNotice(toJsonEvent(event));
		assert.ok(JSON.stringify(event).includes(clip.data));
	}
	const ordinary = { type: "tool_execution_update" as const, ...details, partialResult: { content: [{ type: "text", text: "working" }] } };
	assert.equal(toJsonEvent(ordinary), ordinary);
	const sidecar = toJsonEvent({ type: "message_end", message: next, toolResultPresentation: { version: 1, modelContent: [clip] } });
	assert.ok(!JSON.stringify(sidecar).includes(clip.data));
});

test("session history keeps the original shown audio on the next turn without replaying the tool", async t => {
	let calls = 0;
	const f = await sessionFixture(t, { customTools: [{
		name: "fixture_wav", label: "wav", description: "fixture", parameters: { type: "object" },
		execute: async () => { calls++; return { content: [clip], details: {} }; },
	}] });
	const shown = await f.run("await show((await tools.fixture_wav({})).ref);");
	const next = await f.run('text("new turn")');
	const history = next.requests[0]!;
	const persisted = history.find(m => m.role === "toolResult" && m.toolCallId === shown.result.toolCallId);
	assert.ok(persisted?.role === "toolResult" && persisted.content.some(b => b.type === "audio" && b.data === clip.data));
	checkNotice(jsonMessages(history));
	checkNotice(contextForModelCapabilities(getModel("openai-codex", "gpt-6.2-sol"), { messages: history }));
	assert.equal(calls, 1);
});

test("CodeMode only attaches audio with show(ref), never in the script or later invocations", async () => {
	const controller = new CodemodeController(() => {});
	const catalog = [{ name: "probe", label: "probe", description: "probe", parameters: { type: "object" }, execute: async () => ({ content: [], details: {} }) }];
	controller.setTools(catalog);
	let calls = 0;
	const run = (script: string) => {
		const dispatch = new NestedToolDispatch("audio", () => catalog, async child => {
			calls++;
			return { ...result, toolCallId: child.id };
		});
		return (controller as any).execute(script, dispatch) as Promise<ToolResultMessage>;
	};
	try {
		const hidden = await run("const r=await tools.probe({}); text(JSON.stringify(r));");
		assert.equal(hidden.isError, false);
		assert.match(JSON.stringify(hidden.content), /audio audio\/wav.*held by the host/);
		assert.doesNotMatch(JSON.stringify(hidden.content), /UklGR/);
		const shown = await run("const r=await tools.probe({});await show(r.ref);");
		assert.equal(shown.isError, false);
		assert.deepEqual(shown.content.filter(block => block.type === "audio"), [clip]);
		const ref = shown.details.codemode.calls[0].ref;
		assert.ok(ref);
		const stale = await run("await show(" + JSON.stringify(ref) + ");");
		assert.equal(stale.isError, true);
		assert.match(JSON.stringify(stale.content), /expired result reference/);
		assert.equal(calls, 2);
		assert.equal((controller as any).current, undefined);
	} finally { await controller.close(); }
});

test("an over-budget show refuses the whole group and the next invocation starts empty", async t => {
	const long = wav(200);
	assert.ok(long.data.length <= MAX_CODEMODE_AUDIO_CHARS && long.data.length * 2 > MAX_CODEMODE_AUDIO_CHARS);
	const f = await sessionFixture(t, { customTools: [{
		name: "fixture_wav", label: "wav", description: "fixture", parameters: { type: "object" },
		execute: async () => ({ content: [{ type: "text", text: "group marker" }, long], details: {} }),
	}] });
	const script = "const r=await tools.fixture_wav({}); await show(r.ref);";
	const first = (await f.run(script + "await show(r.ref);")).result;
	assert.equal(first.content.filter(b => b.type === "audio").length, 1);
	assert.equal(first.content.filter(b => b.type === "text" && b.text === "group marker").length, 1);
	assert.ok(first.content.some(b => b.type === "text" && b.text.includes("shorter interval")));
	assert.equal(first.details.codemode.displayLimited, true);
	const next = (await f.run(script)).result;
	assert.equal(next.isError, false);
	assert.equal(next.content.filter(b => b.type === "audio").length, 1);
});

test("large text, audio and images have separate limits and text recovery never serializes audio", async t => {
	const root = await mkdtemp(join(tmpdir(), "sp-audio-recovery-"));
	const previous = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
	process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
	t.after(async () => {
		for (const key of ["TMP", "TEMP", "TMPDIR"] as const) {
			if (previous[key] === undefined) delete process.env[key];
			else process.env[key] = previous[key];
		}
		await rm(root, { recursive: true });
	});
	const serializer = new BoundedJson();
	const image = { type: "image", data: "AQID", mimeType: "image/png" } as const;
	const large = { type: "text", text: "word ".repeat(50000) } as const;
	const bounded = await boundCodemodeResult({ ...result, content: [large, clip, ...Array(16).fill(image)] }, serializer);
	assert.equal(bounded.content.filter(b => b.type === "image").length, 16);
	assert.ok(bounded.content.includes(clip));
	const capped = await capCodemodeOutput(bounded.content, 1024);
	assert.ok(capped.includes(clip));
	assert.equal(capped.filter(b => b.type === "image").length, 16);
	const recovery = await persistCodemodeResult(result, serializer);
	const saved = await readFile(recovery.path, "utf8");
	assert.ok(saved.includes(audioNotice(clip)));
	assert.doesNotMatch(saved, /UklGR|data:audio/);
	await assert.rejects(boundCodemodeResult({ ...result, content: [clip, ...Array(17).fill(image)] }, serializer), /shorter interval/);
	await assert.rejects(boundCodemodeResult({ ...result, content: [{ ...clip, data: "A".repeat(MAX_CODEMODE_AUDIO_CHARS + 1) }] }, serializer), /shorter interval/);
});
