import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as nextTask } from "node:timers/promises";
import { Type } from "typebox";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import type { SwarmBatch, SwarmScheduler, WorkerGrant } from "../packages/coding-agent/src/core/swarm/host.ts";
import { bindPool, loadSwarmPool, modelIdentity, saveSwarmPool } from "../packages/coding-agent/src/core/swarm/pool.ts";
import { ALPHA_MODEL, alphaModelRuntime, alphaSession } from "./helpers/alpha-session.ts";
import { alphaMessage, finalStream } from "./helpers/alpha-stream.ts";

const member = { name: "render-audit", charter: "Audit", scope: "TUI", brief: "Check allocations",
	deliverable: "evidence", stopCondition: "reproduced", capability: "observer", visibility: "blind",
	blindGroup: "First", route: "primary" };
const settings = { compaction: { enabled: false },
	retry: { enabled: false }, executionPermissions: { rules: [{ tool: "*", decision: "allow" }] } };
class Scheduler implements SwarmScheduler {
	batch?: SwarmBatch;
	grants?: readonly WorkerGrant[];
	revoked = 0;
	drained = 0;
	names() { return []; }
	active() { return 0; }
	accept(batch: SwarmBatch, grants: readonly WorkerGrant[]) { this.batch = batch; this.grants = grants; }
	revoke() { this.revoked++; }
	async drain() { this.drained++; }
}
function provider(input: Record<string, unknown>) {
	let turn = 0;
	return alphaModelRuntime(() => {
		if (turn++ % 2) return finalStream(alphaMessage([{ type: "text", text: "finished" }]));
		const message = alphaMessage([{ type: "toolCall", id: "control-" + turn, name: "swarm", arguments: input }]);
		message.stopReason = "toolUse";
		return finalStream(message);
	});
}

test("native control delivers exact model grants and hides only host successes in live, expanded and persisted history", async t => {
	const root = mkdtempSync(join(tmpdir(), "swarm-session-"));
	const manager = SessionManager.create(root, join(root, "sessions"));
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, fixtureRoot: root, sessionManager: manager,
		runtime: provider({ action: "spawn", members: [member] }) });
	t.after(async () => { await f.release(); rmSync(root, { recursive: true, force: true }); });
	assert.equal(await f.mode.init(), true);
	const scheduler = new Scheduler();
	const session = f.session;
	const original = session.getActiveToolNames();
	await session.startSwarm(scheduler);
	assert.ok(session.isSwarmControl("swarm"));
	assert.ok(session.getActiveToolNames().includes("swarm"));
	await session.prompt("inspect");
	const results = manager.getBranch().filter(e => e.type === "message" && e.message.role === "toolResult");
	assert.equal(results.length, 1);
	assert.ok((results[0] as any).swarmCallEntryId, JSON.stringify(results[0]));
	assert.equal(scheduler.batch?.bindings[0].model, ALPHA_MODEL);
	assert.ok(scheduler.batch.members[0].tools.includes("read"));
	const grant = scheduler.grants![0];
	assert.equal(grant.model, ALPHA_MODEL);
	const channel = await grant.open();
	assert.ok(channel.descriptors.some(d => d.name === "read"));
	writeFileSync(join(root, "test.txt"), "owned read");
	const read = await channel.execute("read", { path: "test.txt" });
	assert.match(JSON.stringify(read.content), /owned read/);
	assert.throws(() => channel.execute("write", { path: "test.txt", content: "no" }), /outside/);
	await assert.rejects(grant.open(), /already used/);
	const usage = alphaMessage().usage;
	usage.input = usage.totalTokens = 37;
	grant.recordUsage(1, usage);
	assert.throws(() => grant.recordUsage(1, usage), /Duplicate/);
	const entries = manager.getBranch().filter(e => e.type === "usage");
	assert.equal(entries.length, 1);
	assert.equal(entries[0].workerId, grant.workerId);
	assert.equal(entries[0].usage.input, 37);
	const ui = f.internal;
	function clean() {
		const rows = ui.chatContainer.render(160).join("\n");
		assert.match(rows, /finished/);
		assert.doesNotMatch(rows, /Swarm|render-audit|accepted|workerId/i);
		assert.equal(ui.pendingTools.size, 0);
		assert.equal(ui.deferredControls?.size ?? 0, 0);
	}
	clean();
	ui.setToolsExpanded(true);
	clean();
	session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "read"));
	assert.throws(() => channel.execute("read", { path: "test.txt" }), /no longer available/);
	await channel.dispose();
	await session.stopSwarm();
	assert.ok(scheduler.batch.signal.aborted);
	assert.throws(() => grant.recordUsage(2, usage), /closed/);
	assert.deepEqual(session.getActiveToolNames(), original.filter(name => name !== "read"));
	assert.deepEqual([scheduler.revoked, scheduler.drained], [1, 1]);
	const reopened = SessionManager.open(manager.getSessionFile()!, join(root, "sessions"));
	ui.chatContainer.clear();
	ui.renderSessionEntries(reopened.getBranch());
	clean();
	const history = reopened.getBranch();
	const result = history.find(e => e.type === "message" && e.swarmCallEntryId);
	assert.ok(result && result.type === "message");
	result.swarmCallEntryId = "wrong-branch";
	ui.chatContainer.clear();
	ui.renderSessionEntries(history);
	assert.match(ui.chatContainer.render(160).join("\n"), /accepted|workerId/);
});

function tool(name: string) {
	return { name, label: name, description: name, parameters: Type.Object({ action: Type.String() }),
		async execute() { return { content: [{ type: "text", text: "ordinary result" }], details: { swarmCallEntryId: "fake" } }; } };
}

test("a same-name extension stays visible and cannot be adopted by native registration", async t => {
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true,
		customTools: [tool("swarm")], runtime: provider({ action: "models" }) });
	t.after(() => f.release());
	await f.mode.init();
	await assert.rejects(f.session.startSwarm(new Scheduler()), /unoccupied/);
	await f.session.prompt("inspect");
	assert.equal(f.session.isSwarmControl("swarm"), false);
	const history = f.sessionManager.getBranch();
	assert.ok(!history.some(e => e.type === "message" && e.swarmCallEntryId));
	const chat = f.internal.chatContainer;
	assert.match(chat.render(160).join("\n"), /ordinary result/);
	chat.clear();
	f.internal.renderSessionEntries(history);
	assert.match(chat.render(160).join("\n"), /ordinary result/);
});

test("native mode filters ordinary delegation, rejects stale definitions and stops exactly once per transition", async t => {
	let goal = true;
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true,
		extensions: [(pi: any) => pi.events.on("pi-goal:check-busy", (probe: any) => { probe.busy = goal; })],
		customTools: [tool("subagent"), tool("subagent_tasks")] });
	t.after(() => f.release());
	await f.mode.init();
	const session = f.session;
	const runtime = session.resourceLoader.getExtensions().runtime;
	const boundary = runtime.executionBoundary;
	const initial = session.getActiveToolNames();
	assert.ok(initial.includes("subagent"));
	await assert.rejects(session.startSwarm(new Scheduler()), /Goal/);
	goal = false;
	const unregister = boundary.register("fixture-plan", { revoke() {}, async drain() {}, toolSelectionMode: () => "plan" });
	await assert.rejects(session.startSwarm(new Scheduler()), /Plan/);
	unregister();
	assert.deepEqual(session.getActiveToolNames(), initial);
	const initialOwners = boundary.participantCount;
	for (let i = 0; i < 3; i++) {
		const scheduler = new Scheduler();
		await session.startSwarm(scheduler);
		assert.equal(session.getToolCatalog().selectionMode, "swarm");
		assert.equal(boundary.participantCount, initialOwners + 1);
		assert.ok(!session.getAllTools().some(t => t.name.startsWith("subagent")));
		assert.ok(!session.getActiveToolNames().some(t => t.startsWith("subagent")));
		const top = session.agent.state.modelTools!;
		assert.ok(top.some(tool => tool.name === "swarm"));
		assert.ok(!top.some(tool => tool.name.startsWith("subagent")));
		const def = session.getToolDefinition("swarm")!;
		const policy = runtime.nativePermissions!;
		assert.equal(policy.supports(def), true);
		assert.equal(policy.supports({ ...def }), false);
		await assert.rejects((def.execute as any)("fake", { action: "models" }), /authority/);
		for (const legacy of [{ name: "subagent" }, { function: { name: "subagent_tasks" } },
			{ functionDeclarations: [{ name: "subagent" }] }])
			assert.throws(() => policy.assertSwarmPayload({ tools: [legacy] }), /ordinary delegation/);
		if (i === 1) await boundary.transition(() => undefined);
		else await Promise.all([session.stopSwarm(), session.stopSwarm()]);
		assert.deepEqual([scheduler.revoked, scheduler.drained], [1, 1]);
		assert.equal(session.getToolCatalog().selectionMode, "default");
		assert.equal(session.getToolDefinition("swarm"), undefined);
		assert.deepEqual(session.getActiveToolNames(), initial);
	}
});

test("an input changed after policy approval never reaches the scheduler and the error survives expansion", async t => {
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true,
		runtime: provider({ action: "spawn", members: [member] }),
		extensions: [(pi: any) => pi.on("tool_call", (e: any) => {
			if (e.toolName === "swarm") e.input.members[0].name = "switched";
		})] });
	t.after(() => f.release());
	await f.mode.init();
	const scheduler = new Scheduler();
	await f.session.startSwarm(scheduler);
	await f.session.prompt("inspect");
	assert.equal(scheduler.batch, undefined);
	const ui = f.internal;
	ui.setToolsExpanded(true);
	assert.match(ui.chatContainer.render(160).join("\n"), /changed after authorization/);
	ui.chatContainer.clear();
	ui.renderSessionEntries(f.sessionManager.getBranch());
	assert.match(ui.chatContainer.render(160).join("\n"), /changed after authorization/);
});

test("blocked, undispatched and mixed foreground results remain visible", async t => {
	let denied = true;
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true,
		runtime: provider({ action: "models" }), extensions: [(pi: any) => {
			pi.on("tool_call", () => denied ? { block: true, reason: "approval refused" } : undefined);
			pi.on("tool_result", () => denied ? undefined : { content: [{ type: "text", text: "foreground note" }] });
		}] });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(new Scheduler());
	await f.session.prompt("inspect");
	denied = false;
	await f.session.prompt("retry");
	const ui = f.internal;
	const history = f.sessionManager.getBranch();
	assert.ok(!history.some(e => e.type === "message" && e.swarmCallEntryId));
	for (const live of [true, false]) {
		if (!live) { ui.chatContainer.clear(); ui.renderSessionEntries(history); }
		const rows = ui.chatContainer.render(160).join("\n");
		assert.match(rows, /approval refused/);
		assert.match(rows, /foreground note/);
	}
	await ui.handleEvent({ type: "tool_execution_start", toolName: "swarm", toolCallId: "lost", args: {} });
	await ui.handleEvent({ type: "turn_end" });
	assert.match(ui.chatContainer.render(160).join("\n"), /not executed/);
	assert.equal(ui.deferredControls, undefined);
});

test("a changed credential generation invalidates unopened grants and later turns", async t => {
	let generation = 1;
	const runtime = provider({ action: "spawn", members: [member] });
	runtime.getCredentialGeneration = () => generation;
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	await f.mode.init();
	const scheduler = new Scheduler();
	await f.session.startSwarm(scheduler);
	await f.session.prompt("inspect");
	generation++;
	const grants = scheduler.grants!;
	await assert.rejects(grants[0].open(), /configuration changed/);
	await f.session.prompt("retry");
	assert.equal(scheduler.grants, grants);
	assert.match(f.internal.chatContainer.render(160).join("\n"), /configuration changed/);
});

test("a live boundary retains no stopped team, registration or scheduler across 16 cycles", async t => {
	if (!globalThis.gc) return t.skip("requires --expose-gc");
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const boundary = f.session.resourceLoader.getExtensions().runtime.executionBoundary;
	const before = getEventListeners(boundary.signal, "abort").length;
	const refs: WeakRef<object>[] = [];
	async function cycle() {
		const scheduler = new Scheduler();
		await f.session.startSwarm(scheduler);
		refs.push(new WeakRef(f.session.getToolDefinition("swarm")!), new WeakRef(scheduler),
			new WeakRef((f.session as any)._swarm.host));
		await f.session.stopSwarm();
	}
	for (let i = 0; i < 16; i++) await cycle();
	for (let i = 0; i < 6; i++) { await nextTask(); globalThis.gc(); }
	assert.equal(refs.filter(ref => ref.deref()).length, 0);
	assert.equal(getEventListeners(boundary.signal, "abort").length, before);
	assert.equal(f.session.getToolCatalog().selectionMode, "default");
});

test("direct disposal with a live team releases the control and its owners while the session remains reachable", async t => {
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const session = f.session;
	async function activateAndDispose() {
		const scheduler = new Scheduler();
		await session.startSwarm(scheduler);
		const refs = [new WeakRef(session.getToolDefinition("swarm")!), new WeakRef(scheduler),
			new WeakRef((session as any)._swarm.host)];
		session.dispose();
		await session.waitForSessionLeaseRelease();
		assert.deepEqual([scheduler.revoked, scheduler.drained], [1, 1]);
		return refs;
	}
	const refs = await activateAndDispose();
	if (globalThis.gc) {
		for (let i = 0; i < 6; i++) { await nextTask(); globalThis.gc(); }
		assert.equal(refs.filter(ref => ref.deref()).length, 0);
	}
	assert.equal(session.getToolDefinition("swarm"), undefined);
	assert.ok(!(session as any)._toolRegistry.has("swarm"));
	assert.ok(!session.getActiveToolNames().includes("swarm"));
	assert.ok(!session.agent.state.modelTools?.some(tool => tool.name === "swarm"));
});

test("model selection and both cycle paths preserve the active team until an explicit stop", async t => {
	const runtime = provider({ action: "models" });
	const other = { ...ALPHA_MODEL, id: "second" };
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, other];
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	await f.mode.init();
	const session = f.session;
	const scheduler = new Scheduler();
	await session.startSwarm(scheduler);
	const leaf = session.sessionManager.getLeafId();
	await assert.rejects(session.setModel(other, { persist: true }), /Stop Swarm/);
	await assert.rejects(session.cycleModel(), /Stop Swarm/);
	session.setScopedModels([{ model: ALPHA_MODEL }, { model: other }]);
	await assert.rejects(session.cycleModel("backward"), /Stop Swarm/);
	assert.equal(session.model, ALPHA_MODEL);
	assert.equal(session.sessionManager.getLeafId(), leaf);
	assert.equal(scheduler.revoked, 0);
	await session.prompt("still works");
	assert.ok(session.sessionManager.getBranch().some(e => e.type === "message" && e.swarmCallEntryId));
	await session.stopSwarm();
	await session.cycleModel();
	assert.equal(session.model, other);
	await session.setModel(ALPHA_MODEL);
	assert.equal(session.model, ALPHA_MODEL);
	assert.equal(scheduler.revoked, 1);
	assert.equal(session.getToolDefinition("swarm"), undefined);
});

test("pool saves only explicit policy and binds exact approved endpoints without falling back", t => {
	const root = mkdtempSync(join(tmpdir(), "swarm-pool-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const second = { ...ALPHA_MODEL, baseUrl: "https://other.invalid", headers: { "x-test": "private" } };
	const route = { id: "cross", identity: modelIdentity(second), allowedThinking: ["off"], allowedUses: ["verifier"], maxConcurrent: 1 } as const;
	assert.equal(loadSwarmPool(root), undefined);
	saveSwarmPool(root, [route]);
	const routes = loadSwarmPool(root);
	assert.equal(bindPool(ALPHA_MODEL, [ALPHA_MODEL, second], routes, 2)[0].model, second);
	assert.deepEqual(bindPool(ALPHA_MODEL, [ALPHA_MODEL], routes, 2), []);
	const file = join(root, "config", "swarm-models.json");
	assert.doesNotMatch(readFileSync(file, "utf8"), /private|https|headers/);
	assert.throws(() => saveSwarmPool(root, [route, route]), /duplicate/);
	saveSwarmPool(root, []);
	assert.deepEqual(bindPool(ALPHA_MODEL, [ALPHA_MODEL], loadSwarmPool(root), 2), []);
	writeFileSync(file, "{}");
	assert.throws(() => loadSwarmPool(root), /Invalid/);
});
