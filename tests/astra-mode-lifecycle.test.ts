import assert from "node:assert/strict";
import test from "node:test";
import { runAgentLoop } from "../packages/agent/src/agent-loop.ts";
import { createAssistantMessageEventStream, type AssistantMessage, type Message, type Model } from "@super-pi/ai";
import type { ExtensionAPI } from "@super-pi/coding-agent";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { GoalCommandController } from "../packages/goal/src/commands.ts";
import { registerGoalLifecycle } from "../packages/goal/src/lifecycle.ts";
import { loadGoalStateFromSession } from "../packages/goal/src/persistence.ts";
import { GoalRunController } from "../packages/goal/src/run-protocol.ts";
import { GoalRuntime } from "../packages/goal/src/runtime.ts";

const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
function reply(): AssistantMessage {
	return { role: "assistant", api: "openai-codex-responses", provider: "openai-codex", model: "gpt-6.3-astra",
		timestamp: Date.now(), content: [{ type: "text", text: "progress" }], stopReason: "stop",
		codexPersistentDeadline: Date.now() + 86_400_000, providerThinkingLevel: "disabled",
		usage: { input: 4, output: 3, cacheRead: 5, cacheWrite: 0, totalTokens: 12,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

test("steering rotates Codex routing without renewing the Persistent budget, new user follow-ups start fresh", async t => {
	let now = 1000;
	t.mock.method(Date, "now", () => now);
	const anchors: number[] = [], routes: object[] = [];
	const model = { api: "openai-codex-responses", id: "gpt-6.3-astra", provider: "openai-codex" } as Model<"openai-codex-responses">;
	await runAgentLoop([user("start")], { systemPrompt: "", messages: [], tools: [] }, {
		model, codexMode: "persistent", convertToLlm: messages => messages as Message[],
		getSteeringMessages: async () => anchors.length === 1 ? [user("clarification")] : [],
		getFollowUpMessages: async () => {
			if (anchors.length === 2) return [{ role: "custom" as const, customType: "subagent-completion",
				content: "background task finished", display: true, timestamp: Date.now() }];
			return anchors.length === 3 ? [user("next task")] : [];
		},
	}, () => {}, undefined, (_model, _context, options) => {
		assert.equal(options?.codexMode, "persistent");
		anchors.push(options!.codexTurnStartedAt!);
		routes.push(options!.codexTurnScope!);
		now += 1000;
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: reply() });
		return stream;
	});
	assert.equal(new Set(routes).size, 3);
	assert.equal(routes[1], routes[2]);
	assert.deepEqual(anchors, [1000, 1000, 1000, 4000]);
});

test("a late Persistent renewal survives steering even if context projection drops old replies", async t => {
	let now = 1000;
	const resumed = now + 23 * 3600000;
	t.mock.method(Date, "now", () => now);
	const anchors: number[] = [];
	const model = { api: "openai-codex-responses", id: "gpt-6.3-astra", provider: "openai-codex" } as Model<"openai-codex-responses">;
	await runAgentLoop([user("start")], { systemPrompt: "", messages: [], tools: [] }, {
		model, codexMode: "persistent", convertToLlm: () => [user("current")],
		getSteeringMessages: async () => anchors.length < 3 ? [user("continue")] : [],
	}, () => {}, undefined, (_model, _context, options) => {
		anchors.push(options!.codexTurnStartedAt!);
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: reply() });
		now = resumed + (anchors.length - 1) * 1000;
		return stream;
	});
	assert.deepEqual(anchors, [1000, 1000, resumed]);
});

test("projected history keeps the provider renewal time when the recorded timestamp is later", async t => {
	let now = 1000;
	const renewed = now + 13 * 3_600_000;
	t.mock.method(Date, "now", () => now);
	const anchors: number[] = [];
	const model = { api: "openai-codex-responses", id: "gpt-6.3-astra", provider: "openai-codex" } as Model<"openai-codex-responses">;
	await runAgentLoop([user("start")], { systemPrompt: "", messages: [], tools: [] }, {
		model, codexMode: "persistent", convertToLlm: () => [user("projected")],
		getSteeringMessages: async () => anchors.length < 2 ? [user("continue")] : [],
	}, () => {}, undefined, (_model, _context, options) => {
		anchors.push(options!.codexTurnStartedAt!);
		const stream = createAssistantMessageEventStream();
		now = renewed + 5000;
		stream.push({ type: "done", reason: "stop", message: { ...reply(), codexPersistentDeadline: renewed + 86_400_000 } });
		return stream;
	});
	assert.deepEqual(anchors, [1000, renewed]);
});

test("Persistent leaves continuation ownership, pending background work, pause and explicit resume to /goal", async () => {
	const hooks = new Map<string, Function>(), sent: string[] = [];
	const sessionManager = SessionManager.inMemory();
	let pending = true;
	const ctx = { cwd: process.cwd(), sessionManager, ui: { setStatus() {}, notify() {}, async confirm() { return false; } },
		isIdle: () => true, hasPendingMessages: () => pending };
	const pi = {
		on: (name: string, handler: Function) => hooks.set(name, handler),
		getThinkingLevel: () => "persistent", getActiveTools: () => ["goal_complete", "goal_blocked"],
		appendEntry: (type: string, data: unknown) => sessionManager.appendCustomEntry(type, data),
		sendUserMessage: (text: string) => { sent.push(text); },
	} as unknown as ExtensionAPI;
	const runtime = new GoalRuntime(pi), commands = new GoalCommandController(runtime);
	registerGoalLifecycle(pi, runtime, commands, new GoalRunController(runtime, commands));
	await commands.startGoal("Verify the fixture", 1000, ctx);
	assert.equal(sent.length, 1);
	const id = runtime.activeGoal!.id;
	runtime.beginAgentRun(id, "manual");
	const first = reply();
	sessionManager.appendMessage(first);
	await hooks.get("agent_end")!({ messages: [first] }, ctx);
	const settle = () => hooks.get("agent_settled")!({}, ctx);
	await settle();
	assert.equal(sent.length, 1, "background completion pending");
	pending = false;
	await settle();
	await settle();
	assert.equal(sent.length, 2, "only one goal continuation");
	runtime.beginAgentRun(id, "automatic");
	await hooks.get("agent_end")!({ messages: [{ ...reply(), stopReason: "aborted" }] }, ctx);
	await settle();
	assert.equal(sent.length, 2);
	assert.equal(loadGoalStateFromSession(ctx).goal?.status, "paused");
	await commands.resumeGoal(ctx);
	assert.equal(sent.length, 3);
	assert.match(sent[2]!, /explicitly resumed/);
	assert.equal(runtime.activeGoal?.status, "active");
	assert.equal(runtime.activeGoal?.tokensUsed, 12);
	const resumed = runtime.activeGoal!;
	resumed.tokenBudget = 20;
	runtime.beginAgentRun(resumed.id, "manual");
	const next = reply();
	sessionManager.appendMessage(next);
	await hooks.get("agent_end")!({ messages: [next] }, ctx);
	await settle();
	assert.equal(runtime.activeGoal?.status, "budget_limited");
	await commands.resumeGoal(ctx);
	assert.equal(sent.length, 3, "the renewable clock cannot override an exhausted /goal budget");
});
