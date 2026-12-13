import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BoundedJson } from "@super-pi/codemode/bounded-json";
import { getModel } from "@super-pi/ai/compat";
import {
	audioNotice, conservativeModelCapabilities, contextForModelCapabilities, estimateMessageTokens,
	type AudioContent, type Context, type ToolResultMessage, type UserMessage,
} from "../packages/ai/src/index.ts";
import { convertResponsesMessages } from "../packages/ai/src/api/openai-responses-shared.ts";
import { messageToResponseItems, messageToPortableResponseItems } from "../packages/openai-server-compaction/src/remote-compaction.ts";
import { toProtocolUserMessage, toProtocolToolResultMessage } from "../packages/server/src/protocol.ts";
import { estimateTokens } from "../packages/coding-agent/src/core/compaction/compaction.ts";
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

test("audio projection after restart leaves the canonical user, call pairing and next turn intact", () => {
	const tail: UserMessage = { role: "user", content: "continue", timestamp: 4 };
	const context: Context = JSON.parse(JSON.stringify({ messages: [user, {
		role: "assistant", content: [call], provider: codex.provider, api: codex.api, model: codex.id,
		timestamp: 2, stopReason: "toolUse",
	}, result, tail] }));
	const original = structuredClone(context);
	for (const model of [getModel("openai", "gpt-6.2-sol"), getModel("openai-codex", "gpt-6.2-sol"), codex]) {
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
		checkNotice(messageToResponseItems(message));
		checkNotice(messageToPortableResponseItems(message));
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
