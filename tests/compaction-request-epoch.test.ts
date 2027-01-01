import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateContextTokens, withHistoricalContextUsage } from "../packages/ai/src/utils/estimate.ts";
import { buildSessionContext, SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { convertToLlm, convertToLlmWithUsageEpoch } from "../packages/coding-agent/src/core/messages.ts";
import { compactionEpochFixture, epochAssistant } from "./helpers/compaction-epoch-fixture.ts";
import { assertResponsesSuffix, selectResponsesSuffix } from "../packages/coding-agent/src/core/responses-history.ts";

test("checkpoint restoration reads just the retained path while full context recovers branch settings", () => {
	const manager = SessionManager.inMemory();
	manager.appendThinkingLevelChange("high");
	const fork = manager.appendModelChange("first", "one");
	manager.appendModelChange("other", "two");
	manager.branch(fork);
	const archived = manager.appendMessage({ role: "user", content: "archived", timestamp: 1 });
	const retained = epochAssistant(512, 2);
	const kept = manager.appendMessage(retained);
	const checkpoint = manager.appendCompaction("summary", kept, 500);
	manager.appendMessage({ role: "user", content: "after", timestamp: 3 });
	const history = manager.getEntries();
	const expected = buildSessionContext(history);
	assert.equal(expected.thinkingLevel, "high");
	assert.equal(expected.model?.modelId, retained.model);
	assert.equal(expected.messages.length, 3);
	manager.getEntries = () => assert.fail("restoring a checkpoint must not copy the complete journal");
	assert.deepEqual(manager.buildSessionContext(), expected);
	const byId = (manager as any).byId as Map<string, unknown>;
	const get = byId.get.bind(byId);
	byId.get = id => { assert.notEqual(id, archived); return get(id); };
	assert.deepEqual(manager.buildContextMessages(), expected.messages);
	assert.equal(manager.buildContextEntries()[0].id, checkpoint);
	manager.appendCompaction("next", archived, 500, undefined, false, undefined, []);
	assert.equal(manager.buildContextMessages().length, 1);
	byId.get = get;
	manager.branch(fork);
	assert.deepEqual(manager.buildSessionContext().model, { provider: "first", modelId: "one" });
	manager.resetLeaf();
	assert.deepEqual(manager.buildSessionContext(), { messages: [], thinkingLevel: "off", model: null });
	assert.deepEqual(buildSessionContext(history, "missing"), expected);
});

for (const legacy of [false, true]) test(`Responses suffix stops at the active checkpoint and its retained range, legacy=${legacy}`, () => {
	const manager = SessionManager.inMemory();
	let old = "";
	for (let i = 0; i < 1000; i++) old = manager.appendMessage({ role: "user", content: "old", timestamp: i });
	const first = { role: "user" as const, content: "one", timestamp: 1001 };
	const last = { role: "user" as const, content: "two", timestamp: 1002 };
	const kept = manager.appendMessage(first);
	manager.appendCustomEntry("metadata", {});
	manager.appendMessage(last);
	const checkpointId = manager.appendCompaction("summary", kept, 1000, {}, true, undefined, legacy ? undefined : [first, last]);
	const history = { checkpointId, scope: "test", version: 2 as const, items: [], reservedTokens: 1 };
	const next = { role: "user" as const, content: "next", timestamp: 1003 };
	const leaf = manager.appendMessage(next);
	const messages = manager.buildSessionContext().messages;
	const getEntry = manager.getEntry.bind(manager);
	let lookups = 0;
	manager.getEntry = id => { lookups++; return getEntry(id); };
	manager.getBranch = () => assert.fail("request must not materialize the branch");
	assert.deepEqual(selectResponsesSuffix(manager, messages, history), [next]);
	assert.equal(lookups, legacy ? 4 : 1);
	manager.appendCustomEntry("hook", {});
	assertResponsesSuffix(manager, [next], history, leaf);
	assert.equal(lookups, legacy ? 6 : 3);
	manager.appendCompaction("summary", leaf, 1001, {}, true, undefined, []);
	assert.throws(() => assertResponsesSuffix(manager, [next], history, leaf), /Stale Responses/);
	manager.branch(old);
	assert.throws(() => selectResponsesSuffix(manager, messages, history), /Stale Responses/);
	manager.branch(leaf);
	assert.deepEqual(selectResponsesSuffix(manager, messages, history), [next]);
	manager.resetLeaf();
	assert.throws(() => assertResponsesSuffix(manager, [next], history, leaf), /Stale Responses/);
});

for (const legacy of [false, true]) test(`checkpoint accepts only the host projection of retained image input, legacy=${legacy}`, async t => {
	const f = await compactionEpochFixture();
	t.after(() => f.release());
	const manager = f.sessionManager;
	const image = { type: "image", mimeType: "image/png", data: "archived" };
	const original: any = { role: "user", timestamp: 1, content: [{ type: "text", text: "raw" }, image],
		imageSubmission: { id: "saved", inputProjection: { text: "expanded", images: [] } } };
	const kept = manager.appendMessage(original);
	const checkpointId = manager.appendCompaction("next", kept, 512568, {}, true, undefined, legacy ? undefined : [original]);
	manager.appendMessage({ role: "user", content: "new", timestamp: 2 });
	const source = manager.buildSessionContext().messages;
	const projected = await f.session.prepareSubmittedImages(source);
	const messages = JSON.parse(JSON.stringify(projected));
	const history = { checkpointId, scope: "test", version: 2 as const, items: [], reservedTokens: 1 };
	assert.equal(messages[1].content[0].text, "expanded");
	assert.deepEqual(selectResponsesSuffix(manager, messages, history, { source, projected }), [messages.at(-1)]);
	messages[1].content[0].text = "hook mutation";
	assert.throws(() => selectResponsesSuffix(manager, messages, history, { source, projected }), /changed by a hook/);
});

for (const legacy of [false, true]) {
	test(`request estimation ignores retained future-clock usage, legacy=${legacy}`, () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "original task", timestamp: 0 });
		const old = epochAssistant(512307, Date.now() + 3600000), raw = JSON.stringify(old);
		const kept = manager.appendMessage(old);
		manager.appendCompaction("new summary", kept, 512568, {}, true, undefined, legacy ? undefined : [old]);
		const context = manager.buildSessionContext().messages;
		const retained = context.find(message => message.role === "assistant")!;
		assert.notEqual(retained, old);
		assert.equal(JSON.stringify(retained), raw, "metadata cannot alter content, reasoning, billing or JSON wire shape");
		assert.equal(JSON.stringify(old), raw, "the archived response remains unchanged");
		assert.equal((retained as any).usage, old.usage);
		assert.equal(withHistoricalContextUsage(retained as any), retained, "marking an owned view is idempotent");
		const estimate = estimateContextTokens({ messages: convertToLlm(context) });
		assert.equal(estimate.lastUsageIndex, null);
		assert.ok(estimate.tokens < 1000);
		const current = epochAssistant(1024, Date.now() + 3600001); manager.appendMessage(current);
		assert.equal(estimateContextTokens({ messages: convertToLlm(manager.buildSessionContext().messages) }).tokens, 1024);
	});
}

test("JSON-copying context hooks cannot revive usage from a prior compaction epoch", async t => {
	const f = await compactionEpochFixture(); t.after(() => f.release());
	const copied = JSON.parse(JSON.stringify(f.session.messages));
	const raw = JSON.stringify(copied);
	const projected = convertToLlmWithUsageEpoch(copied, f.session.getRequestUsageEpoch(copied));
	assert.equal(JSON.stringify(projected), JSON.stringify(convertToLlm(JSON.parse(raw))));
	assert.equal(estimateContextTokens({ messages: projected }).lastUsageIndex, null);
	const current = epochAssistant(1024, Date.now() + 3600000);
	f.sessionManager.appendMessage(current); f.session.agent.state.messages = f.sessionManager.buildSessionContext().messages;
	assert.equal(estimateContextTokens({ messages: convertToLlmWithUsageEpoch(f.session.messages, f.session.getRequestUsageEpoch(f.session.messages)) }).tokens, 1024);
	assert.equal(f.session.getContextUsage()!.tokens, 1024);
});

test("later copied or foreign usage cannot override the exact committed response", async t => {
	const f = await compactionEpochFixture(); t.after(() => f.release());
	const current = epochAssistant(1024, Date.now() + 3600000);
	f.sessionManager.appendMessage(current); f.session.agent.state.messages = f.sessionManager.buildSessionContext().messages;
	const copied = epochAssistant(512307, current.timestamp + 1);
	const raw = [...f.session.messages, copied];
	const projected = convertToLlmWithUsageEpoch(raw, f.session.getRequestUsageEpoch(raw));
	const estimate = estimateContextTokens({ messages: projected });
	assert.equal(estimate.usageTokens, 1024);
	assert.ok(estimate.tokens < 2000);
	assert.equal(JSON.stringify(projected), JSON.stringify(convertToLlm(raw)));
});

test("verified current usage survives historical future clocks but not a replaced canonical prefix", async t => {
	const f = await compactionEpochFixture(); t.after(() => f.release());
	const old = epochAssistant(512307, Date.now() + 3600000), kept = f.sessionManager.appendMessage(old);
	f.sessionManager.appendCompaction("clock-skew checkpoint", kept, 512307, {}, true, undefined, [old]);
	const current = epochAssistant(400000, 1000); f.sessionManager.appendMessage(current);
	f.session.agent.state.messages = f.sessionManager.buildSessionContext().messages;
	const raw = f.session.messages, projected = convertToLlmWithUsageEpoch(raw, f.session.getRequestUsageEpoch(raw));
	assert.equal(estimateContextTokens({ messages: projected }).usageTokens, 400000);
	const replaced = [{ role: "user" as const, content: "A fresh inserted instruction.", timestamp: Date.now() + 7200000 }, ...raw];
	assert.equal(f.session.getRequestUsageEpoch(replaced), null);
	assert.equal(estimateContextTokens({ messages: convertToLlmWithUsageEpoch(replaced, f.session.getRequestUsageEpoch(replaced)) }).lastUsageIndex, null);
});
