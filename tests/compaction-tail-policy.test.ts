import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { AgentMessage } from "../packages/agent/src/types.ts";
import type { AssistantMessage, ToolResultMessage } from "../packages/ai/src/types.ts";
import { condenseFailedCodemodeAttempts } from "../packages/coding-agent/src/core/compaction/failed-attempts.ts";
import { normalizeUnconsumedCompaction } from "../packages/coding-agent/src/core/compaction/normalize-checkpoint.ts";
import { SessionManager, buildContextEntries, buildSessionContext, type SessionEntry } from "../packages/coding-agent/src/core/session-manager.ts";
import { getUsageCostBreakdown } from "../packages/coding-agent/src/core/usage-totals.ts";
import { convertToLlm } from "../packages/coding-agent/src/core/messages.ts";
import { epochAssistant } from "./helpers/compaction-epoch-fixture.ts";
import { ALPHA_MODEL, alphaModelRuntime } from "./helpers/alpha-session.ts";
import { createAgentSession } from "../packages/coding-agent/src/core/sdk.ts";
import { DefaultResourceLoader } from "../packages/coding-agent/src/core/resource-loader.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";
import { serializeConversation } from "../packages/coding-agent/src/core/compaction/utils.ts";

import { prepareCompaction, prepareToolResultPruneCheckpoint } from "../packages/coding-agent/src/core/compaction/compaction.ts";
import { buildOriginalPrefixMessages } from "../packages/provider-aware-compaction/src/index.ts";

test("repeat compaction cuts the materialized tail, preserving the original prefix without resurrecting tool output", () => {
	const manager = SessionManager.inMemory();
	const user = (content: string) => manager.appendMessage({role:"user", content, timestamp:1});
	const assistant = (text: string) => manager.appendMessage({...epochAssistant(0), content:[{type:"text",text}]});
	user("start");
	const [call, result] = pair();
	manager.appendMessage({...call, content:[{type:"toolCall",id:"read",name:"read",arguments:{}}]});
	manager.appendMessage({...result, toolCallId:"read", toolName:"read", isError:false, details:undefined,
		content:[{type:"text", text:"a".repeat(33000)+"DISCARDED_TOOL_MIDDLE"+"b".repeat(33000)}]});
	assistant("done");
	for (let i = 0; i < 5; i++) { user("recent"+i); assistant("ok".repeat(100)); }
	const settings = {enabled:true, autoCompactPercentage:50, keepRecentTokens:128, reserveTokens:16384};
	const prune = prepareToolResultPruneCheckpoint(manager.getBranch(), 60000, 100000, settings)!;
	assert.ok(prune);
	const anchor = manager.appendCompaction(prune.summary, prune.firstKeptEntryId, prune.tokensBefore, prune.details, false, undefined, prune.retainedTail);
	user("NEW_SUFFIX"); assistant("answer");
	for (const keepRecentTokens of [32,128,256,512,1024,20000]) {
		const preparation = prepareCompaction(manager.getBranch(), {...settings, keepRecentTokens});
		if (keepRecentTokens === 20000) {
			assert.equal(preparation, undefined, "a maintenance note alone is not a summary request");
			continue;
		}
		assert.ok(preparation);
		assert.equal(preparation.previousSummary, prune.summary);
		const prefix = buildOriginalPrefixMessages({preparation} as any, manager.buildContextEntries());
		assert.doesNotMatch(JSON.stringify([preparation, prefix]), /DISCARDED_TOOL_MIDDLE/);
		assert.match(JSON.stringify(prefix), /Context maintenance/);
		assert.match(JSON.stringify(preparation.retainedTail), /NEW_SUFFIX/);
		if (keepRecentTokens === 512) {
			assert.equal(preparation.retainedTailCut?.checkpointId, anchor);
			assert.equal(preparation.firstKeptEntryId, anchor);
			assert.throws(() => buildOriginalPrefixMessages({preparation} as any, []), /boundary/);
			assert.doesNotMatch(JSON.stringify(prefix), /NEW_SUFFIX/);
		}
	}
	assert.match(JSON.stringify(manager.getEntries()), /DISCARDED_TOOL_MIDDLE/);
});

test("an empty summary queue after a checkpoint does not re-summarize the old summary", () => {
	const manager = SessionManager.inMemory();
	const first = { role: "user" as const, content: "tiny", timestamp: 1 };
	const kept = manager.appendMessage(first);
	manager.appendCompaction("previous", kept, 40000, {}, false, undefined, [first, epochAssistant(10)]);
	manager.appendMessage(first);
	manager.appendMessage(epochAssistant(20));
	assert.equal(prepareCompaction(manager.getBranch(), {enabled:true, autoCompactPercentage:85,
		keepRecentTokens:20000, reserveTokens:16384}), undefined);
});

test("empty tails and folded attempts stay authoritative on the next cut", () => {
	for (const empty of [true, false]) {
		const manager = SessionManager.inMemory();
		const original = pair();
		const kept = manager.appendMessage(original[0]);
		manager.appendMessage(original[1]);
		manager.appendCompaction("prior", kept, 120000, {}, false, undefined, empty ? [] : condenseFailedCodemodeAttempts(original,128));
		for (let i = 0; i < 6; i++) {
			manager.appendMessage({role:"user", content:"u"+i, timestamp:i});
			manager.appendMessage({...epochAssistant(0),content:[{type:"text", text:"Y".repeat(3000)}]});
		}
		const preparation = prepareCompaction(manager.getBranch(), {enabled:true,autoCompactPercentage:85,keepRecentTokens:128,reserveTokens:16384});
		assert.ok(preparation);
		assert.doesNotMatch(JSON.stringify(preparation), /x{1000}/);
		assert.equal(JSON.stringify(preparation).includes("effect-one"), !empty);
	}
});

test("a long post-compaction branch preserves every selected entry in order", () => {
	const timestamp = new Date(0).toISOString();
	const entries: SessionEntry[] = [{ type: "compaction", id: "0", parentId: null, timestamp,
		summary: "summary", firstKeptEntryId: "", tokensBefore: 0, retainedTail: [] }];
	for (let i = 1; i <= 150_000; i++) {
		entries.push({ type: "custom", id: String(i), parentId: entries[i - 1].id, customType: "marker", timestamp });
	}
	const selected = buildContextEntries(entries);
	assert.equal(selected.length, entries.length);
	for (let i = 0; i < selected.length; i++) assert.equal(selected[i], entries[i]);
});

function pair(): [AssistantMessage, ToolResultMessage] {
	const call = epochAssistant(512307, 1);
	call.content = [{ type: "toolCall", id: "failed-script", name: "codemode", arguments: { code: "x".repeat(191310) } }]; call.stopReason = "toolUse";
	return [call, { role: "toolResult", toolCallId: "failed-script", toolName: "codemode", content: [{ type: "text", text: "Script failed; write completed once, then read failed. Do not replay the write." }],
		isError: true, timestamp: 2, details: { codemode: { scriptOk: false, calls: [{ toolName: "write", isError: false, ref: "effect-one" }, { toolName: "read", isError: true }] } } }];
}

test("completed failed oversized source folds at compaction without losing outcomes or changing raw records", () => {
	const messages = pair(), original = JSON.stringify(messages), reduced = condenseFailedCodemodeAttempts(messages, 20000);
	assert.equal(reduced.length, 2); assert.equal(reduced[0].role, "assistant");
	assert.match(JSON.stringify(convertToLlm(reduced)), /write completed once/);
	assert.doesNotMatch(JSON.stringify(reduced), /x{1000}/);
	assert.equal(reduced[1], messages[1]);
	assert.equal(JSON.stringify(messages), original);
	assert.equal(condenseFailedCodemodeAttempts(reduced, 20000), reduced);
	const zero = condenseFailedCodemodeAttempts(messages, 0);
	assert.doesNotMatch(JSON.stringify(zero), /x{1000}/, "zero retention still removes oversized failed source at the boundary");
	assert.equal(condenseFailedCodemodeAttempts(zero, 0), zero, "even zero-retention notices must be idempotent");
});

test("failed source condensation preserves adjacent assistant explanation and signed thinking", () => {
	const messages = pair(), assistant = messages[0] as AssistantMessage;
	const explanation = { type: "text" as const, text: "Keep this independent decision and its rationale." };
	const thinking = { type: "thinking" as const, thinking: "Preserve this reasoning.", thinkingSignature: "opaque-thinking-signature" };
	assistant.content.unshift(explanation, thinking);
	const raw = JSON.stringify(messages), reduced = condenseFailedCodemodeAttempts(messages, 20000);
	assert.equal(reduced[0].role, "assistant");
	assert.equal((reduced[0] as AssistantMessage).content[0], explanation);
	assert.equal((reduced[0] as AssistantMessage).content[1], thinking);
	assert.doesNotMatch(JSON.stringify(reduced), /x{1000}/);
	assert.equal(JSON.stringify(messages), raw);
});

test("condensed failed outcomes keep the existing summary bound and complete checkpoint result", () => {
	const messages = pair();
	(messages[0] as AssistantMessage).content = [{ type: "toolCall", id: "failed-script", name: "codemode", arguments: { code: "x".repeat(513) } }];
	(messages[1] as ToolResultMessage).content = [{ type: "text", text: "z".repeat(30000) }];
	const before = serializeConversation(convertToLlm(messages)), reduced = condenseFailedCodemodeAttempts(messages, 128);
	const after = serializeConversation(convertToLlm(reduced));
	assert.ok(after.length <= before.length, `summary grew: ${before.length} -> ${after.length}`);
	assert.ok(after.length < 3000);
	assert.equal(reduced[1], messages[1], "full original outcomes remain in the checkpoint");
});

test("pending, successful, mismatched and mixed tool batches keep their complete source and pairing", () => {
	for (const mode of ["pending", "success", "mismatch", "mixed", "within-budget", "signed-call"] as const) {
		const messages = pair();
		if (mode === "pending") messages.pop();
		if (mode === "success") (messages[1] as any).isError = false;
		if (mode === "mismatch") (messages[1] as any).toolCallId = "other";
		if (mode === "mixed") (messages[0] as any).content.push({ type: "toolCall", id: "other", name: "ask_user", arguments: {} });
		if (mode === "signed-call") (messages[0] as any).content[0].thoughtSignature = "opaque-call-signature";
		assert.equal(condenseFailedCodemodeAttempts(messages, mode === "within-budget" ? 100000 : 20000), messages);
	}
});

function checkpoint(cwd?: string) {
	const manager = SessionManager.inMemory(cwd);
	manager.appendMessage({ role: "user", content: "original task", timestamp: 0 });
	const messages = pair(), kept = manager.appendMessage(messages[0]); manager.appendMessage(messages[1]);
	const remoteCompaction = { version: 2, replacementHistory: [{ type: "message", role: "user", content: "original task" }, { type: "compaction", encrypted_content: "opaque-fixture" }] };
	manager.appendCompaction("original summary", kept, 512568, { remoteCompaction, contextAccounting: { schemaVersion: 1, materializedTokensAfter: 70807 }, usageComponents: { remoteCompaction: messages[0].role === "assistant" ? messages[0].usage : undefined } }, true,
		messages[0].role === "assistant" ? messages[0].usage : undefined, messages);
	return manager;
}

function hash(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

test("unconsumed legacy checkpoint gets durable local maintenance with identical native history and billing", () => {
	const manager = checkpoint(), old = manager.getLeafEntry()!, raw = JSON.stringify(old), totals = getUsageCostBreakdown(manager.getEntries());
	const nativeHash = hash((old as any).details.remoteCompaction);
	assert.equal(normalizeUnconsumedCompaction(manager, 20000), true);
	const current = manager.getLeafEntry() as any;
	assert.notEqual(current.id, old.id); assert.equal(current.usage, undefined);
	assert.equal(hash(current.details.remoteCompaction), nativeHash);
	assert.equal(JSON.stringify(old), raw);
	assert.deepEqual(getUsageCostBreakdown(manager.getEntries()), totals);
	assert.ok(current.details.contextAccounting.materializedTokensAfter < 1000);
	assert.equal(normalizeUnconsumedCompaction(manager, 20000), false);
	manager.appendMessage(epochAssistant(1000, Date.now() + 1000));
	const restored = buildSessionContext(JSON.parse(JSON.stringify(manager.getEntries()))).messages;
	assert.doesNotMatch(JSON.stringify(restored), /x{1000}/, "source cannot reappear after the next response/reload");
});

test("consumed checkpoints keep established request history until another compaction boundary", () => {
	const manager = checkpoint(); manager.appendMessage(epochAssistant(1000, Date.now() + 1000));
	const before = JSON.stringify(manager.getEntries());
	assert.equal(normalizeUnconsumedCompaction(manager, 20000), false);
	assert.equal(JSON.stringify(manager.getEntries()), before);
});

test("failed local maintenance leaves the old checkpoint intact", t => {
	const manager = checkpoint(), before = JSON.stringify(manager.getEntries());
	t.mock.method(manager, "appendCompaction", () => { throw new Error("fixture journal write failed"); });
	assert.throws(() => normalizeUnconsumedCompaction(manager, 20000), /journal write failed/);
	assert.equal(JSON.stringify(manager.getEntries()), before);
});

test("SDK restore publishes the durable reduced checkpoint before exposing model history", async t => {
	const resources = createOwnedTaskFixture("compaction-restore-");
	const manager = checkpoint(resources.root), settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 20000 } });
	const loader = new DefaultResourceLoader({ cwd: resources.root, agentDir: resources.root, settingsManager: settings,
		noExtensions: true, noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true });
	await loader.reload();
	const before = manager.getLeafId();
	const { session } = await createAgentSession({ cwd: resources.root, agentDir: resources.root, sessionManager: manager,
		settingsManager: settings, resourceLoader: loader, model: ALPHA_MODEL, modelRuntime: alphaModelRuntime(), noTools: "all" });
	t.after(async () => { try { session.dispose(); await session.waitForSessionLeaseRelease(); } finally { resources.cleanup(); } });
	assert.notEqual(manager.getLeafId(), before);
	assert.doesNotMatch(JSON.stringify(session.messages), /x{1000}/);
	assert.match(JSON.stringify(session.messages), /write completed once/);
	const maintenance = manager.getEntries().find(entry => entry.type === "compaction" && (entry.details as any)?.contextMaintenance);
	assert.equal((maintenance as any).details.contextMaintenance.kind, "completed-failed-codemode-source");
});
