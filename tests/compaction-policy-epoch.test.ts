import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "../packages/coding-agent/src/core/extensions/types.ts";
import { compactionEpochFixture, epochAssistant, EPOCH_MODEL } from "./helpers/compaction-epoch-fixture.ts";

import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { thresholdProgress } from "../packages/coding-agent/src/core/compaction/threshold-progress.ts";
import { withLocalCompactionMaintenance } from "../packages/coding-agent/src/core/compaction/normalize-checkpoint.ts";

const model = { ...EPOCH_MODEL, contextWindow: 272000 };
const threshold = 231200;
const accounting = { schemaVersion:1, owner:{ provider:model.provider, model:model.id, api:model.api },
	contextWindow:model.contextWindow, thresholdTokens:threshold, reason:"threshold", materializedTokensAfter:20699, prefixTokens:100 };

test("progress uses ordinary input and resets on verified growth, policy change or manual checkpoint", () => {
	const manager = SessionManager.inMemory();
	const branch = () => JSON.parse(JSON.stringify(manager.getBranch()));
	const decision = () => thresholdProgress(branch(), model, threshold, 100);
	const kept = manager.appendMessage(epochAssistant(234786));
	const checkpoint = (details: object = {}) => manager.appendCompaction("summary", kept, 245000,
		{contextAccounting:accounting, ...details}, true, epochAssistant(900000).usage, []);
	const id = checkpoint();
	const first = epochAssistant(237053);
	manager.appendMessage(first);
	manager.appendMessage({role:"toolResult", toolName:"tool", toolCallId:"c", isError:false,
		content:[{type:"text", text:"x".repeat(488)}],timestamp:2});
	assert.equal(decision(), "stalled");
	assert.equal(thresholdProgress(branch(), model, threshold, 7000), "compact");
	assert.equal(thresholdProgress(branch(), model, threshold - 1, 100), "compact");
	assert.equal(thresholdProgress(branch(), {...model, id:"other"}, threshold, 100), "compact");
	const fork = branch();
	checkpoint(withLocalCompactionMaintenance({contextAccounting:accounting}, "completed-failed-codemode-source", id));
	assert.equal(decision(), "stalled");
	manager.appendMessage(epochAssistant(25000));
	manager.appendMessage(epochAssistant(240000));
	assert.equal(decision(), "compact");
	checkpoint({contextAccounting:{...accounting,reason:"manual"}});
	manager.appendMessage(epochAssistant(240000));
	assert.equal(decision(), "compact");
	assert.equal(thresholdProgress(fork, model, threshold, 100), "stalled");
});

for (const [before, after, output, action] of [
	[230000, 238000, 0, "stalled"], [234786, 231200, 0, "summarize"], [231200, 231200, 0, "stalled"],
	[234786, 25000, 0, "compact"], [234786, 195000, 50000, "compact"], [234786, 0, 0, "unknown"],
] as const) test(`first provider input ${before} -> ${after}, output ${output}: ${action}`, () => {
	const manager = SessionManager.inMemory();
	const kept = manager.appendMessage(epochAssistant(before));
	manager.appendCompaction("summary", kept, 245000, {contextAccounting:accounting}, false, undefined, []);
	manager.appendMessage({...epochAssistant(100), stopReason:"aborted"});
	manager.appendMessage({...epochAssistant(100), model:"other"});
	const message = epochAssistant(after);
	message.usage.output = output;
	message.usage.totalTokens = after + output || 237053;
	manager.appendMessage(message);
	if (after === 25000) manager.appendMessage({role:"toolResult", toolName:"tool", toolCallId:"c", isError:false,
		content:[{type:"text", text:"x".repeat(860000)}],timestamp:2});
	assert.equal(thresholdProgress(manager.getBranch(), model, threshold, 100), action);
});

for (const source of ["trusted", "unverified", "total"] as const)
test(`progress guard does not credit a near-threshold estimate with ${source} input`, () => {
	const manager = SessionManager.inMemory();
	const kept = manager.appendMessage(epochAssistant(234000));
	manager.appendCompaction("summary", kept, 234000, {contextAccounting:{...accounting, materializedTokensAfter:230000}}, false, undefined, []);
	const reply = epochAssistant(237000);
	reply.usage.output = 1200;
	reply.usage.totalTokens += 1200;
	if (source === "unverified") reply.usage.inputUnverified = true;
	if (source === "total") reply.usage.input = 0;
	manager.appendMessage(reply);
	const expected = source === "trusted" ? "stalled" : "unknown";
	assert.equal(thresholdProgress(manager.getBranch(), model, threshold, 100), expected);
	manager.appendMessage({role:"toolResult", toolName:"note",toolCallId:"c",content:[{type:"text",text:"x".repeat(4800)}],isError:false,timestamp:2});
	assert.equal(thresholdProgress(manager.getBranch(), model, threshold, 100), expected);
});

test("progress guard includes only model-visible bash, custom and branch summary growth", () => {
	const large = "x".repeat(28000);
	for (const role of ["bashExecution", "custom_message", "branch_summary", "hidden"] as const) {
		const manager = SessionManager.inMemory();
		const kept = manager.appendMessage(epochAssistant(234000));
		manager.appendCompaction("summary", kept, 234000, {contextAccounting:accounting}, false, undefined, []);
		if (role === "custom_message") manager.appendCustomMessageEntry("fixture", large, false);
		else if (role !== "branch_summary") manager.appendMessage({role:"bashExecution",command:"echo",output:large,
			exitCode:0,cancelled:false,truncated:false,timestamp:2,excludeFromContext:role === "hidden"});
		manager.appendMessage(epochAssistant(237000));
		const branch = manager.getBranch();
		if (role === "branch_summary") branch.splice(2, 0, {type:"branch_summary", id:"branch", parentId:kept,
			timestamp:new Date(0).toISOString(), fromId:kept, summary:large});
		assert.equal(thresholdProgress(branch, model, threshold, 100), role === "hidden" ? "stalled" : "compact", role);
	}
});

test("first ordinary output contributes to real growth without inflating the provider input comparison", () => {
	const small = { ...model, contextWindow: 100000 };
	for (const output of [122, 39999, 40000]) {
		const manager = SessionManager.inMemory();
		const kept = manager.appendMessage(epochAssistant(55000));
		manager.appendCompaction("summary", kept, 55000, { contextAccounting: { ...accounting,
			contextWindow: small.contextWindow, thresholdTokens:50000, materializedTokensAfter:10000 } }, false, undefined, []);
		const message = epochAssistant(55000);
		message.usage.output = output;
		message.usage.totalTokens += output;
		manager.appendMessage(message);
		assert.equal(thresholdProgress(manager.getBranch(), small, 50000, 100), output === 40000 ? "compact" : "stalled");
	}
});

test("mechanical maintenance upgrades to summary and real summaries have a bounded retry", () => {
	const manager = SessionManager.inMemory();
	const kept = manager.appendMessage(epochAssistant(260000));
	for (const [tokens, maintenance, action] of [
		[260000, "tool-result-prune-v1", "summarize"], [250000, undefined, "summarize"], [240000, undefined, "stalled"],
	] as const) {
		manager.appendCompaction("summary", kept, 260000, {contextAccounting:accounting, maintenance}, false, undefined, []);
		manager.appendMessage(epochAssistant(tokens));
		assert.equal(thresholdProgress(manager.getBranch(), model, threshold, 100), action);
	}
});

test("stalled threshold checks warn once, preserve headroom and do not repeat a tool or summary", async t => {
	const f = await compactionEpochFixture();
	t.after(() => f.release());
	f.session.agent.state.model = model;
	const kept = f.sessionManager.appendMessage(epochAssistant(234786));
	f.sessionManager.appendCompaction("summary", kept, 234786, {contextAccounting:{ ...accounting, prefixTokens:undefined }}, true, undefined, []);
	const first = epochAssistant(237053);
	f.sessionManager.appendMessage(first);
	f.session.agent.state.messages = f.sessionManager.buildSessionContext().messages;
	const session = f.session as any;
	let warnings = 0, attempts = 0;
	session._extensionRunner.getUIContext = () => ({notify: () => { warnings++; }});
	session._runAutoCompaction = async () => { attempts++; return {committed:true,continue:false}; };
	await session._checkCompaction(first);
	await session._checkCompaction(first, false);
	assert.equal(attempts, 0);
	assert.equal(warnings, 1);
	f.session.assertAutomaticCompactionReady();
	const overflow = epochAssistant(272001);
	f.sessionManager.appendMessage(overflow);
	f.session.agent.state.messages = f.sessionManager.buildSessionContext().messages;
	await session._checkCompaction(overflow);
	assert.equal(attempts, 1, "independent silent overflow recovery remains available");
});

for (const change of ["percentage", "model"] as const) {
	test(`materialized loop guard permits one fresh compaction after ${change} changes`, async t => {
		let attempts = 0;
		const f = await compactionEpochFixture({ extensions: [(pi: ExtensionAPI) => {
			pi.registerCompactionStrategy!({ id: "new-policy", prepare: () => event => { attempts++; return { compaction: {
				summary: "small new-policy checkpoint", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, retainedTail: [],
			} }; } });
		}] });
		t.after(() => f.release()); await f.session.bindExtensions({});
		const old = epochAssistant(0, 1); old.content = [{ type: "text", text: "x".repeat(1800000) }];
		const kept = f.sessionManager.appendMessage(old);
		f.sessionManager.appendCompaction("large old-policy checkpoint", kept, 490000, { contextAccounting: { schemaVersion: 1,
			owner: { provider: EPOCH_MODEL.provider, model: EPOCH_MODEL.id }, materializedTokensAfter: 425000, thresholdTokens: 425000 } }, true, undefined, [old]);
		if (change === "percentage") await f.session.setAutoCompactionPercentage(10);
		else f.session.agent.state.model = { ...EPOCH_MODEL, provider: "other-provider", id: "other-model", contextWindow: 128000 };
		const blocked = { ...epochAssistant(0, Date.now()), provider: f.session.model!.provider, model: f.session.model!.id, stopReason: "error" as const,
			errorMessage: "Request preparation blocked: context-headroom fixture" };
		f.sessionManager.appendMessage(blocked); f.session.agent.state.messages = f.sessionManager.buildSessionContext().messages;
		await (f.session as any)._checkCompaction(blocked, false);
		assert.equal(attempts, 1);
		await (f.session as any)._checkCompaction(blocked, false);
		assert.equal(attempts, 1, "the fresh policy cannot cause an immediate repeat loop");
	});
}
