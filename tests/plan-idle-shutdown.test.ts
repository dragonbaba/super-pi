import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeOwnedFixture } from "./helpers/owned-fixture-cleanup.ts";
import { createJiti } from "jiti";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";

const { default: planMode } = await createJiti(import.meta.url).import<typeof import("../packages/plan-mode/src/plan-mode.ts")>("../packages/plan-mode/src/plan-mode.ts");
const type = "plan-mode-state";
function host(session: SessionManager, configured = "inherit") {
	const events = new Map<string, Function>();
	let level = "medium";
	const noop = () => {};
	const api = { registerFlag: noop, registerCommand: noop, registerTool: noop, registerExecutionOwner: noop,
		on: (name: string, fn: Function) => events.set(name, fn), getFlag: () => false,
		getThinkingLevel: () => level, setThinkingLevel: (value: string) => { level = value; },
		getActiveTools: () => [], getAllTools: () => [], setActiveTools: noop, transitionExecution: async (fn: Function) => fn(),
		appendEntry: (name: string, data: unknown) => session.appendCustomEntry(name, data) };
	planMode(api as never, { readSettings: async () => ({ kind: "loaded", settings: { thinkingLevel: configured as "inherit" } }) });
	const ctx = { sessionManager: session, ui: { setStatus: noop, setWidget: noop }, mode: "rpc" };
	return { start: () => events.get("session_start")!({}, ctx), stop: () => events.get("session_shutdown")!({}, ctx), level: api.setThinkingLevel };
}

test("idle and duplicate Plan shutdown preserve a newer branch record", async () => {
	const session = SessionManager.inMemory();
	const idle = host(session);
	await idle.start();
	await Promise.all([idle.stop(), idle.stop()]);
	assert.equal(session.getEntryCount(), 0);
	const base = session.appendCustomEntry(type, { enabled: false, awaitingAction: false });
	await idle.start();
	const active = host(session);
	await active.start();
	const ready = session.appendCustomEntry(type, { enabled: false, savedPlan: { plan: "Implement the saved plan", source: "plan_mode_complete" } });
	await active.stop();
	await idle.stop();
	assert.equal(session.getLeafId(), ready);
	session.branch(base);
	await idle.start();
	await idle.stop();
	assert.equal(session.getLeafId(), base);
});

test("Plan shutdown saves a manual thinking change once and respects a changed branch", async () => {
	const session = SessionManager.inMemory();
	const base = session.appendCustomEntry(type, { enabled: true, previousThinkingLevel: "low", appliedThinkingLevel: "high" });
	const owner = host(session, "high");
	await owner.start();
	owner.level("medium");
	await Promise.all([owner.stop(), owner.stop()]);
	const entry = session.getLeafEntry();
	assert.ok(entry?.type === "custom");
	assert.equal((entry.data as {manualThinkingLevel: string}).manualThinkingLevel, "medium");
	assert.equal(session.getEntryCount(), 2);
	session.branch(base);
	await owner.start();
	const saved = session.appendCustomEntry(type, { enabled: false, savedPlan: { plan: "Preserve this plan", source: "plan_mode_complete" } });
	owner.level("low");
	await owner.stop();
	assert.equal(session.getLeafId(), saved);
});

test("Plan shutdown preserves recovered completions and checkpoints a superseded tool result", async () => {
	const session = SessionManager.inMemory();
	const start = session.appendCustomEntry(type, { enabled: true, awaitingAction: false });
	const appendResult = () => session.appendMessage({
		role: "toolResult", toolName: "plan_mode_complete", toolCallId: "plan", timestamp: 1, isError: false,
		content: [{ type: "text", text: "Done" }], details: { version: 1, source: "plan_mode_complete", plan: "Recovered plan" },
	});
	const result = appendResult();
	const owner = host(session);
	await owner.start();
	await owner.stop();
	assert.equal(session.getLeafId(), result);
	session.branch(start);
	await owner.start();
	const superseded = appendResult();
	await owner.stop();
	const checkpoint = session.getLeafEntry();
	assert.ok(checkpoint?.type === "custom" && checkpoint.customType === type);
	assert.equal(checkpoint.parentId, superseded);
	assert.equal((checkpoint.data as {latestPlan?: string}).latestPlan, undefined);
});

test("an idle independent instance leaves the newer journal leaf intact", async t => {
	const dir = mkdtempSync(join(tmpdir(), "plan-shutdown-"));
	t.after(() => removeOwnedFixture(dir));
	const first = SessionManager.create(dir, dir);
	first.appendMessage({ role: "user", content: "plan fixture", timestamp: 1 });
	const file = first.getSessionFile()!;
	const second = SessionManager.open(file, dir);
	const idle = host(first);
	await idle.start();
	const newer = second.appendCustomEntry(type, { enabled: false, savedPlan: { source: "plan_mode_complete", plan: "Newer plan" } });
	const before = readFileSync(file);
	await idle.stop();
	assert.deepEqual(readFileSync(file), before);
	assert.equal(SessionManager.open(file, dir).getLeafId(), newer);
});
