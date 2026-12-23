import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync, realpathSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { StderrTail } from "../packages/extensions/subagent/stderr-tail.ts";
import { getEventListeners } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Session as InspectorSession } from "node:inspector/promises";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createEventBus } from "../packages/coding-agent/src/core/event-bus.ts";
import { SessionExecutionBoundary } from "../packages/coding-agent/src/core/execution-boundary.ts";
import { attachSubagentWorkspaceDelegation, SESSION_PERMISSION_EVENT } from "../packages/extensions/resource-lifecycle-guard/permission-contract.ts";
import { SubagentScheduler } from "../packages/extensions/subagent/scheduler.ts";
import { SubagentTasks } from "../packages/extensions/subagent/tasks.ts";
import { ForegroundTask } from "../packages/extensions/subagent/foreground.ts";
import { isPathInside } from "../packages/extensions/subagent/child-security.ts";
import { subagentActivity } from "../packages/coding-agent/src/core/tasks/managed-tasks.ts";
import { formatTaskCompletion, TASK_COMPLETION_CHARS } from "../packages/extensions/managed-tasks.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { convertToLlm } from "../packages/coding-agent/src/core/messages.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";
import { stripVTControlCharacters } from "node:util";
import { releaseComponentRenderCaches } from "@super-pi/tui";
import { ToolExecutionComponent } from "../packages/coding-agent/src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { TuiAltScreen } from "../packages/tui/src/tui-alt-screen.ts";
import { FakeTerminal } from "./helpers/runtime-instrumentation.ts";

// Set before loading the extension's config-path constants; never inspect user configuration.
const ownedFixture = createOwnedTaskFixture("sp-managed-subagents-"), fixtureRoot = ownedFixture.root;
const oldTemps = [process.env.TMP, process.env.TEMP, process.env.TMPDIR];
process.env.TMP = fixtureRoot; process.env.TEMP = fixtureRoot; process.env.TMPDIR = fixtureRoot;
const oldAgentDir = process.env.SP_CODING_AGENT_DIR;
const oldLauncher = process.env.SP_SOURCE_LAUNCHER;
const oldBundled = process.env.SP_BUNDLED_AGENTS_DIR;
const defaultWorker = readFileSync(new URL("../.sp/agents/worker.md", import.meta.url), "utf8");
process.env.SP_CODING_AGENT_DIR = join(fixtureRoot, "agent");
process.env.SP_SOURCE_LAUNCHER = fileURLToPath(new URL("fixtures/subagent-managed-child.mjs", import.meta.url));
delete process.env.SP_BUNDLED_AGENTS_DIR;
mkdirSync(join(process.env.SP_CODING_AGENT_DIR, "agents"), { recursive: true });
mkdirSync(join(process.env.SP_CODING_AGENT_DIR, "config"), { recursive: true });
writeFileSync(join(process.env.SP_CODING_AGENT_DIR, "agents", "scout.md"), "---\nname: scout\ndescription: Offline test agent\ntools: read\n---\nFixture prompt.");
writeFileSync(join(process.env.SP_CODING_AGENT_DIR, "agents", "worker.md"), defaultWorker);
const { default: extension, assertTaskCount, snapshotSubagentDetails, boundedMessage, SubagentProcessRun, finishCancelledProcessGroup } = await import("../packages/extensions/subagent/index.ts");
const { parseSubagentLimits, loadSubagentLimits, SUBAGENT_LIMITS_PATH } = await import("../packages/extensions/subagent/limits.ts");
test.after(() => {
	for (const [name, value] of [["SP_CODING_AGENT_DIR", oldAgentDir], ["SP_SOURCE_LAUNCHER", oldLauncher], ["SP_BUNDLED_AGENTS_DIR", oldBundled]]) {
		if (value === undefined) delete process.env[name!]; else process.env[name!] = value;
	}
	for (const [index, key] of ["TMP", "TEMP", "TMPDIR"].entries()) {
		const value = oldTemps[index]; if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
	ownedFixture.cleanup();
});

test("limits accept explicit capacity, reject invalid values, and bound file reads", async () => {
	assert.equal(SubagentTasks, (await import("@super-pi/coding-agent/internal/tasks/tasks")).SubagentTasks);
	assert.equal(SubagentScheduler, (await import("@super-pi/coding-agent/internal/tasks/scheduler")).SubagentScheduler);
	assert.equal(ForegroundTask, (await import("@super-pi/coding-agent/internal/tasks/foreground")).ForegroundTask);
	assert.deepEqual(parseSubagentLimits("{}"), { maxConcurrent: 16 });
	assert.deepEqual(parseSubagentLimits('{"maxConcurrent":64,"maxTasks":256}'), { maxConcurrent: 64, maxTasks: 256 });
	for (const input of ["null", "[]", '{"maxConcurrent":null}', '{"maxConcurrent":65}', '{"maxTasks":257}', '{"maxConcurrent":2,"maxTasks":1}', '{"maxTasks":1.5}', '{"unexpected":1}']) assert.throws(() => parseSubagentLimits(input));
	const path = join(fixtureRoot, "oversized.json");
	writeFileSync(path, " ".repeat(4097));
	assert.throws(() => loadSubagentLimits(path), /4096/);
	assert.throws(() => assertTaskCount({ tasks: new Array(65) }, { maxConcurrent: 16, maxTasks: 64 }), /requested 65, maximum 64.*no task was started/);
});

const readonlyWorkspace = { canonicalCwd: realpathSync(fixtureRoot), allowMutation: false };
test("POSIX root close escalates the recorded group and preserves cleanup failure", { skip: process.platform === "win32" }, t => {
	const calls: Array<[number, unknown]> = [];
	const kill = t.mock.method(process, "kill", (pid: number, signal: unknown) => { calls.push([pid, signal]); return true; });
	finishCancelledProcessGroup(321); assert.deepEqual(calls, [[-321, "SIGKILL"]]);
	kill.mock.mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
	let finished = false;
	const run: any = Object.create(SubagentProcessRun.prototype);
	Object.assign(run, { settled: false, childClosed: false, killRequested: true, proc: { pid: 321 }, buffer: "", stdoutDecoder: new StringDecoder("utf8"),
		stderrTail: new StderrTail(32768), result: {}, settle() { finished = true; } });
	run.onClose(0); assert.equal(finished, true); assert.match(run.cleanupError, /process-group cleanup failed: denied/);
});
test("shared FIFO handles multiple batches and releases cancelled queue entries", async () => {
	const scheduler = new SubagentScheduler({ maxConcurrent: 2, maxTasks: 4 });
	const first = scheduler.reserve([readonlyWorkspace, readonlyWorkspace]);
	const second = scheduler.reserve([readonlyWorkspace, readonlyWorkspace]);
	assert.throws(() => scheduler.reserve([readonlyWorkspace]), /4 reserved by unfinished calls \+ 1 requested/);
	const starts: number[] = [];
	const finish: Array<() => void> = [];
	const execute = (n: number) => async () => { starts.push(n); await new Promise<void>(resolve => { finish[n] = resolve; }); };
	const a = scheduler.run(undefined, execute(0));
	const b = scheduler.run(undefined, execute(1));
	const abort = new AbortController();
	const c = scheduler.run(abort.signal, execute(2));
	const cRejected = assert.rejects(c, /cancelled/);
	const d = scheduler.run(undefined, execute(3));
	assert.deepEqual(starts, [0, 1]);
	assert.equal(scheduler.queued, 2);
	abort.abort(new Error("cancelled"));
	await cRejected;
	finish[0](); await a; await tick();
	assert.deepEqual(starts, [0, 1, 3]);
	finish[1](); finish[3](); await Promise.all([b, d]);
	first.completed(); first.completed();
	assert.equal(scheduler.outstanding, 2);
	assert.equal(scheduler.reserved, 2);
	const replacements = scheduler.reserve([readonlyWorkspace, readonlyWorkspace]);
	assert.equal(scheduler.reserved, 4);
	replacements.release();
	first.release(); second.release();
	assert.equal(scheduler.highWaterMark, 2);
	assert.equal(scheduler.active + scheduler.queued + scheduler.outstanding + scheduler.reserved + scheduler.reservationCount, 0);
	scheduler.dispose();
});

test("writer overlap is rejected across batches, including nested paths", () => {
	const scheduler = new SubagentScheduler({ maxConcurrent: 2, maxTasks: 4 });
	const reservation = scheduler.reserve([{ ...readonlyWorkspace, allowMutation: true }]);
	assert.throws(() => scheduler.reserve([{ canonicalCwd: join(fixtureRoot, "nested"), allowMutation: false }]), /overlapping/);
	reservation.completed(); reservation.release(); reservation.release();
	assert.equal(scheduler.outstanding, 0);
	scheduler.reserve([readonlyWorkspace]).release();
	scheduler.dispose();
});

test("parent-routed tasks share write scope even when assigned cwd paths are disjoint", () => {
  const scheduler = new SubagentScheduler({ maxConcurrent: 2, maxTasks: 4 });
  const first = { canonicalCwd: join(fixtureRoot, "one"), allowMutation: true, sharedParentScope: true };
  const second = { canonicalCwd: join(fixtureRoot, "two"), allowMutation: true, sharedParentScope: true };
  try {
    assert.throws(() => scheduler.reserve([first, second]), /overlapping/);
    const reservation = scheduler.reserve([first]);
    assert.throws(() => scheduler.reserve([{ ...second, allowMutation: false }]), /overlapping/);
    reservation.release();
    scheduler.reserve([first, second], "chain").release();
    scheduler.reserve([{ ...first, allowMutation: false }, { ...second, allowMutation: false }]).release();
  } finally { scheduler.dispose(); }
  assert.equal(scheduler.reserved + scheduler.outstanding + scheduler.reservationCount, 0);
});

test("parallel admission rejects internal writer overlaps without reserving capacity", () => {
	const scheduler = new SubagentScheduler({ maxConcurrent: 2, maxTasks: 4 });
	const parent = { ...readonlyWorkspace, allowMutation: true };
	const child = { canonicalCwd: join(fixtureRoot, "nested"), allowMutation: true };
	for (const paths of [[parent, parent], [parent, child], [child, parent]]) {
		for (const writes of [[true, true], [true, false], [false, true]]) {
			assert.throws(() => scheduler.reserve(paths.map((path, i) => ({ ...path, allowMutation: writes[i] }))), /tasks 1 and 2.*overlapping.*no task was started/);
			assert.equal(scheduler.active + scheduler.queued + scheduler.outstanding + scheduler.reserved + scheduler.reservationCount, 0);
		}
	}
	const readers = scheduler.reserve([readonlyWorkspace, { ...child, allowMutation: false }]);
	readers.release();
	const isolated = scheduler.reserve([child, { canonicalCwd: join(fixtureRoot, "nested-other"), allowMutation: true }]);
	isolated.release();
	const chain = scheduler.reserve([parent, child], "chain");
	assert.throws(() => scheduler.reserve([readonlyWorkspace], "chain"), /already reserved/, "sequential steps still exclude overlapping calls");
	chain.release();
	assert.equal(scheduler.outstanding + scheduler.reserved + scheduler.reservationCount, 0);
	scheduler.dispose();
});

test("scheduler disposal rejects queued work and clears reservations", async () => {
	const scheduler = new SubagentScheduler({ maxConcurrent: 1, maxTasks: 2 });
	const reservation = scheduler.reserve([readonlyWorkspace, readonlyWorkspace]);
	let finish!: () => void;
	const active = scheduler.run(undefined, () => new Promise<void>(resolve => { finish = resolve; }));
	const queued = scheduler.run(undefined, async () => assert.fail("must not start"));
	const rejected = assert.rejects(queued, /ended before launch/);
	scheduler.dispose(); finish(); await active; await rejected; reservation.release();
	assert.equal(scheduler.active + scheduler.queued + scheduler.outstanding + scheduler.reservationCount, 0);
});

test("default admission separates live assignments, one request and retained history", t => {
	const limits = parseSubagentLimits("{}");
	const scheduler = new SubagentScheduler(limits);
	const registry = new SubagentTasks(64, "Subagent", 512);
	const session = { file: join(fixtureRoot, "multi.jsonl"), id: "multi", cwd: fixtureRoot };
	registry.configureHistory(session, "subagent");
	t.after(() => { registry.dispose(); scheduler.dispose(); });
	const batch = new Array(130).fill(readonlyWorkspace);
	assertTaskCount({ tasks: batch }, limits);
	const first = scheduler.reserve(batch), second = scheduler.reserve(batch);
	const records = Array.from({ length: 260 }, () => registry.create("scout", fixtureRoot));
	assert.equal(scheduler.outstanding, 260);
	for (let i = 0; i < records.length; i++) {
		registry.finish(records[i], "done", false);
		(i < 130 ? first : second).completed();
	}
	assert.equal(scheduler.outstanding, 0);
	assert.equal(registry.size, 64);
	first.release(); second.release();
	registry.dispose();
	const reopened = new SubagentTasks(64);
	try {
		reopened.configureHistory(session, "subagent");
		assert.equal(reopened.historyError, undefined);
		assert.equal(reopened.size, 64);
	} finally { reopened.dispose(); }
});

test("hard-ceiling batches run 64 of 256 admitted tasks and drain without oversubscription", async () => {
	const scheduler = new SubagentScheduler({ maxConcurrent: 64, maxTasks: 256 });
	const reservation = scheduler.reserve(new Array(256).fill(readonlyWorkspace));
	const jobs: Promise<void>[] = [];
	let completed = 0;
	for (let i = 0; i < 256; i++) jobs.push(scheduler.run(undefined, async () => { await tick(); completed++; reservation.completed(); }));
	assert.equal(scheduler.active, 64); assert.equal(scheduler.queued, 192);
	await Promise.all(jobs); reservation.release();
	assert.equal(completed, 256); assert.equal(scheduler.highWaterMark, 64);
	assert.equal(scheduler.active + scheduler.queued + scheduler.outstanding, 0);
	scheduler.dispose();
});

test("wait deadlines and aborted waits do not cancel tasks; result history stays bounded", async () => {
	const registry = new SubagentTasks(1);
	const first = registry.create("scout"); registry.start(first);
	await registry.wait(first.id, 1);
	assert.equal(first.state, "running");
	const abort = new AbortController();
	const waiting = registry.wait(first.id, 60_000, abort.signal);
	const rejected = assert.rejects(waiting);
	abort.abort(); await rejected;
	assert.equal(first.controller?.signal.aborted, false);
	assert.equal(registry.waiterCount, 0);
	registry.cancel(first.id);
	assert.equal(first.state, "cancelling");
	registry.finish(first, "x".repeat(60_000), true);
	assert.equal(first.state, "cancelled");
	assert.ok(first.result!.length < 12_100);
	assert.equal(first.controller, undefined);
	const second = registry.create("scout"); registry.finish(second, "done", false);
	assert.throws(() => registry.get(first.id), /expired/);
	assert.equal(first.result, undefined);
	registry.dispose();
	assert.equal(second.result, undefined);
	assert.equal(registry.size, 0);
});

test("history retains the latest completions even when an older task finishes last", () => {
	const registry = new SubagentTasks(2);
	const slow = registry.create("slow");
	const first = registry.create("first"); registry.finish(first, "first", false);
	const second = registry.create("second"); registry.finish(second, "second", false);
	registry.finish(slow, "latest", false);
	assert.throws(() => registry.get(first.id), /expired/);
	assert.equal(registry.get(slow.id).result, "latest");
	assert.equal(registry.get(second.id).result, "second");
	registry.dispose();
});

test("dispose releases waiters and ignores late results", async () => {
	const registry = new SubagentTasks(2);
	const task = registry.create("scout");
	const waiting = registry.wait(task.id, 60_000);
	const rejected = assert.rejects(waiting, /session ended/);
	registry.dispose(); await rejected;
	registry.finish(task, "late result", false);
	assert.equal(task.result, undefined);
	assert.equal(registry.waiterCount + registry.size + registry.retainedResults, 0);
});

const responsibility = { scope: "Fixture workspace only", deliverable: "Fixture result and evidence", stopCondition: "Return when the assigned fixture completes or report its blocker" };

function harness(t: test.TestContext, options: { persistent?: boolean; shutdownError?: RegExp; assertCurrent?: () => void; revocationSignal?: AbortSignal; boundary?: SessionExecutionBoundary } = {}) {
	assert.ok(SUBAGENT_LIMITS_PATH.startsWith(fixtureRoot), "configuration must stay in the recorded fixture directory");
	writeFileSync(SUBAGENT_LIMITS_PATH, '{"maxConcurrent":2,"maxTasks":8}');
	const tools = new Map<string, any>(); const commands = new Map<string, any>(); const hooks = new Map<string, any>();
	const startHooks: any[] = [], notices: Array<{ text: string; level: string }> = [];
	const events = createEventBus(); const messages: any[] = [];
	let completion!: () => void;
	let notified = new Promise<void>(resolve => { completion = resolve; });
	const pi: any = { events, registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, command: any) => commands.set(name, command), on: (name: string, hook: any) => { hooks.set(name, hook); if (name === "before_agent_start") startHooks.push(hook); }, sendMessage: (message: any) => { messages.push(message); completion(); } };
	if (options.boundary) pi.registerExecutionOwner = (name: string, owner: any) => options.boundary!.register(name, owner);
	const usageRecords: any[] = [];
	pi.captureSubagentUsage = () => (record: unknown) => { usageRecords.push(structuredClone(record)); };
	extension(pi);
	pi.getAllTools = () => [...tools.values()];
	const entries: any[] = [];
	pi.appendEntry = (customType: string, data: unknown) => { entries.push({ type: "custom", customType, data }); };
	const cwd = realpathSync(mkdtempSync(join(fixtureRoot, "workspace-")));
	const ctx: any = { cwd, mode: "tui", hasUI: false, isIdle: () => true, isProjectTrusted: () => false, getActiveTools: () => ["subagent", "subagent_tasks"], modelRegistry: {}, model: undefined, ui: { notify(text: string, level: string) { notices.push({ text, level }); } } };
	if (options.persistent) ctx.sessionManager = { getSessionFile: () => join(cwd, "session.jsonl"), getSessionId: () => "fixture", getLeafId: () => null, getEntries: () => entries };
	let sequence = 0;
	const run = (params: any, onUpdate?: (value: any) => void, signal?: AbortSignal) => {
		const id = `call-${++sequence}`;
		const items = params.tasks ?? params.chain ?? [params];
		for (const item of items) { item.scope ??= responsibility.scope; item.deliverable ??= responsibility.deliverable; item.stopCondition ??= responsibility.stopCondition; }
		const grants = items.map((item: any) => { const canonicalCwd = item.cwd ?? cwd; const stat = statSync(canonicalCwd, { bigint: true }); return { canonicalCwd, device: stat.dev, inode: stat.ino, permissionMode: item.readOnly ? "read-only" : "workspace-write", writable: !item.readOnly, source: isPathInside(canonicalCwd, cwd) ? "primary" : "additional" }; });
		attachSubagentWorkspaceDelegation(params, { schemaVersion: 1, sequence, toolCallId: id, grants, assertCurrent: options.assertCurrent ?? (() => {}), revocationSignal: options.revocationSignal ?? new AbortController().signal });
		return tools.get("subagent").execute(id, params, signal, onUpdate, ctx);
	};
	const control = async (action: string, id?: string, timeoutMs?: number) => (await tools.get("subagent_tasks").execute("control", { action, id, timeoutMs }, undefined)).content[0].text as string;
	t.after(async () => { if (options.shutdownError) await assert.rejects(hooks.get("session_shutdown")(), options.shutdownError); else await hooks.get("session_shutdown")(); events.clear(); });
	return { tools, commands, hooks, startHooks, notices, events, ctx, run, control, messages, entries, usageRecords, notified: () => notified, resetNotification: () => { notified = new Promise<void>(resolve => { completion = resolve; }); } };
}

test("worker dock observes real tasks and shares the existing manual quit confirmation", async t => {
	const h = harness(t);
	const a = subagentActivity(h.events)!;
	const prompts: string[] = [];
	h.ctx.ui.confirm = async (_title: string, message: string) => { prompts.push(message); return false; };
	const quit = h.hooks.get("session_before_shutdown"), signal = new AbortController().signal;
	assert.equal(await quit({ signal }, h.ctx), undefined);
	assert.deepEqual(await quit({ signal, swarmPending: true }, h.ctx), { cancel: true });
	const states: number[] = [];
	a.changed = () => { states.push(a.running); };
	initTheme("dark");
	const ui = new TuiAltScreen(new FakeTerminal(140, 24), false, undefined, { mouse: false });
	const args = { agent: "scout", task: "dock-probe", readOnly: true };
	const component = new ToolExecutionComponent("subagent", "call-1", args, {}, h.tools.get("subagent"), ui, h.ctx.cwd);
	t.after(async () => { releaseComponentRenderCaches(component); await ui.dispose(); });
	let compact = false;
	const result = await h.run(args, update => {
		component.updateResult(update, true, false);
		compact = component.render(140).join("\n").includes("子代理进度见输入框上方");
		assert.equal((component as any).resultRendererComponent.getLifecycleCounts().timers, 0);
		releaseComponentRenderCaches(component);
		assert.equal((component as any).rendererState.live, undefined);
	});
	assert.ok(compact);
	component.updateResult(result, false, false);
	assert.match(component.render(140).join("\n"), /1\/1 completed/);
	assert.ok(states.includes(1));
	assert.equal(a.pending, 0);
	assert.equal(a.counts.done, 1);
	assert.equal(prompts.length, 1);
	assert.match(prompts[0], /团队.*不会自动续跑/);
});

test("agent modes reduce to standard child effort and preserve read-only delegation", async t => {
	const h = harness(t);
	h.ctx.model = { provider: "openai-codex", id: "gpt-6.3-astra" };
	h.ctx.modelRegistry.getProviderAuth = async () => undefined;
	for (const [mode, effort] of [["ultra", "xhigh"], ["persistent", "high"], ["off", "off"]]) {
		h.ctx.thinkingLevel = mode;
		const task = "inspect-" + mode;
		const result = await h.run({ agent: "scout", task, readOnly: true });
		assert.equal(result.details.results[0].exitCode, 0);
		const pid = await startedChild(h.ctx.cwd, task);
		const child = JSON.parse(readFileSync(join(h.ctx.cwd, "child-" + pid + ".ready.json"), "utf8"));
		assert.equal(child.thinking, effort);
		assert.doesNotMatch(child.tools ?? "", /write|edit|subagent/);
	}
});

test("real child stderr tail reaches the final tool result alongside an explicit error", async t => {
	const previous = process.env.SP_SOURCE_LAUNCHER;
	process.env.SP_SOURCE_LAUNCHER = fileURLToPath(new URL("./fixtures/subagent-stream-child.mjs", import.meta.url));
	try {
		const h = harness(t);
		for (const task of ["stderr-explicit", "stderr-short"]) {
			await assert.rejects(h.run({ agent: "scout", task, readOnly: true }), (error: Error) => {
				const text = error.message;
				assert.ok(Buffer.byteLength(text) <= 4096 + "Agent error: ".length);
				if (task === "stderr-explicit") {
					assert.match(text, /EXPLICIT_FAILURE/); assert.match(text, /尾部🙂FINAL_ERROR_MARKER/);
					assert.match(text, /truncated/); assert.doesNotMatch(text, /�/);
				} else assert.match(text, /short failure/);
				return true;
			});
		}
		for (const name of readdirSync(h.ctx.cwd).filter(name => name.startsWith("stream-"))) {
			assert.equal(realpathSync.native(JSON.parse(readFileSync(join(h.ctx.cwd, name), "utf8")).tmpdir), realpathSync.native(fixtureRoot));
		}
	} finally { process.env.SP_SOURCE_LAUNCHER = previous; }
});

for (const source of ["user", "project"] as const) {
	for (const readOnly of [false, true]) {
		test(`default worker from ${source} receives ${readOnly ? "read-only" : "writable"} tools without a shell`, async t => {
			const h = harness(t);
			if (source === "project") {
				const agentsDir = join(h.ctx.cwd, ".sp", "agents");
				mkdirSync(agentsDir, { recursive: true });
				writeFileSync(join(agentsDir, "worker.md"), defaultWorker);
				h.ctx.isProjectTrusted = () => true;
			}
			const result = await h.run({ agent: "worker", task: "scoped implementation", agentScope: source, confirmProjectAgents: false, readOnly });
			assert.equal(result.details.results[0].exitCode, 0);
			assert.equal(result.details.results[0].agentSource, source);
			const markers = readdirSync(h.ctx.cwd).filter(file => file.endsWith(".ready.json"));
			assert.equal(markers.length, 1);
			const started = JSON.parse(readFileSync(join(h.ctx.cwd, markers[0]), "utf8"));
			assert.equal(realpathSync.native(started.tmpdir), realpathSync.native(fixtureRoot));
			assert.equal(started.tools, readOnly ? "read,grep,find,ls,ast_search" : "read,grep,find,ls,ast_search,write,edit");
			assert.equal(started.allowBash, "0");
			assert.match(started.systemPrompt, /Give the parent any required verification commands and clearly mark them as not run/);
		});
	}
}

test("ordinary children have no turn/token quota or per-turn control writes, even with a stale budget file", async t => {
	const stale = join(process.env.SP_CODING_AGENT_DIR!, "config", "task-budgets.json");
	writeFileSync(stale, '{"childTurns":1,"sessionTurns":1,"sessionTokens":1}');
	t.after(() => rmSync(stale));
	const h = harness(t, { persistent: true });
	const result = await h.run({ tasks: [{ agent: "scout", task: "two-turn-one", readOnly: true }, { agent: "scout", task: "two-turn-two", readOnly: true }] });
	assert.equal(result.details.results.length, 2);
	for (const item of result.details.results) { assert.equal(item.exitCode, 0); assert.equal(item.usage.turns, 2); }
	assert.equal(h.entries.length, 0);
	assert.deepEqual(h.usageRecords.map(r => [r.kind, r.provider, r.model, r.usage.input, r.usage.output]),
		[["subagent", "test", "fixture", 2, 4], ["subagent", "test", "fixture", 2, 4]]);
	assert.equal(h.commands.has("task-budget"), false);
	assert.match(h.tools.get("subagent").description, /No token, turn or total execution time quotas/);
});

test("task steering targets the same live checkpoint child and refuses stale, unowned or cancelled work", { timeout: 15_000 }, async t => {
	const h = harness(t, { persistent: true });
	const submit = async (name: string, checkpoint = true) => {
		const result = await h.run({ agent: "scout", task: `guidance-gate-${name}`, checkpoint, background: true, readOnly: true });
		return { id: ids(result)[0], pid: await startedChild(h.ctx.cwd, `guidance-gate-${name}`) };
	};
	const steer = (id: string, text: string, name = "tasks", signal?: AbortSignal) => h.tools.get(name).execute("steer", { action: "steer", id, text }, signal, undefined, h.ctx);
	const first = await submit("first");
	await assert.rejects(steer("missing-id", "inspect"), /Unknown or expired/);
	await assert.rejects(steer(first.id, " "), /4096/);
	await assert.rejects(steer(first.id, "x".repeat(4097)), /4096/);
	await assert.rejects(steer(first.id, "cancelled caller", "tasks", AbortSignal.abort()), /aborted/i);
	h.ctx.mode = "json"; await assert.rejects(steer(first.id, "inspect"), /live TUI or RPC/); h.ctx.mode = "tui";
	await h.commands.get("tasks").handler(`steer ${first.id} report only\nthe verified path`, h.ctx);
	assert.match(h.notices.at(-1)!.text, /Correction queued.*1 accepted, 0 sent/);
	await assert.rejects(steer(first.id, "overwrite", "subagent_tasks"), /already pending/);
	assert.doesNotThrow(() => process.kill(first.pid, 0));
	writeFileSync(join(h.ctx.cwd, `child-${first.pid}.release`), "release");
	await h.notified();
	assert.match(await h.control("status", first.id), /completed.*fixture received:.*user_input=false.*report only/s);
	assert.throws(() => process.kill(first.pid, 0), /ESRCH/);
	await assert.rejects(steer(first.id, "restart"), /terminal/);
	for (const kind of ["ordinary", "cancel", "permission", "tree"]) {
		h.resetNotification();
		const current = await submit(kind, kind !== "ordinary");
		if (kind === "ordinary") await assert.rejects(steer(current.id, "inspect"), /no live checkpoint control/);
		else assert.equal((await steer(current.id, "inspect", "subagent_tasks")).details.accepted, true);
		if (kind === "permission") h.events.emit(SESSION_PERMISSION_EVENT, {});
		else if (kind === "tree") await h.hooks.get("session_before_tree")();
		else await h.control("cancel", current.id);
		await assert.rejects(steer(current.id, "late"), kind === "tree" || kind === "permission" ? /session is unavailable|cancelling|terminal/ : /cancelling|terminal/);
		await h.control("wait", current.id, 5000);
		if (kind === "permission") await h.hooks.get("session_before_tree")(); // Join the async permission listener's same pending owners.
		assert.throws(() => process.kill(current.pid, 0), /ESRCH/);
	}
	assert.match(await h.control("list"), /0\/2 running · 0\/8 active\/queued/);
});

test("responsibilities are required for every item before any child starts and reach its prompt", async t => {
	const h = harness(t); const tool = h.tools.get("subagent");
	assert.throws(() => tool.prepareArguments({ agent: "scout", task: "  ", ...responsibility }), /nonblank task objective/);
	assert.throws(() => tool.prepareArguments({ agent: "scout", task: "x".repeat(16384), ...responsibility }), /responsibility fields exceeds 16384/);
	for (const item of [tool.parameters.properties.tasks.items, tool.parameters.properties.chain.items]) {
		for (const key of ["scope", "deliverable", "stopCondition"]) assert.ok(item.required.includes(key), "models see required batch fields before calling");
		assert.equal(item.properties.timeoutMs, undefined);
	}
	assert.equal(tool.parameters.properties.timeoutMs, undefined);
	for (const key of ["scope", "deliverable", "stopCondition"]) {
		for (const value of [undefined, "  ", "x".repeat(1025)]) {
			const item = { agent: "scout", task: "inspect", ...responsibility, [key]: value };
			for (const params of [item, { tasks: [{ agent: "scout", task: "valid", ...responsibility }, item] }, { chain: [item] }]) {
				assert.throws(() => tool.prepareArguments(params), new RegExp(key));
				await assert.rejects(tool.execute("invalid", params, undefined, undefined, h.ctx), new RegExp(key));
			}
		}
	}
	assert.deepEqual(readdirSync(h.ctx.cwd), []);
	assert.match(await h.control("list"), /0\/8 active\/queued/);
	assert.match(tool.description, /1048576 bytes/);
	assert.doesNotMatch(tool.description, /128 messages|96 messages/);
	assert.match(tool.description, /State whether the child's effective tools can run verification commands/);
	assert.match(tool.description, /the default worker has no shell, so the parent owns command-based verification/);
	assert.match(tool.description, /execution ending does not prove the deliverable is accepted/);
	assert.match(tool.description, /reuse successful work and assign only unresolved work/);
	const result = await h.run({ agent: "scout", task: "inspect", readOnly: true, ...responsibility });
	assert.equal(result.details.results[0].exitCode, 0);
	const marker = readdirSync(h.ctx.cwd).find(file => file.endsWith(".ready.json"))!;
	const started = JSON.parse(readFileSync(join(h.ctx.cwd, marker), "utf8"));
	assert.equal(started.task, `Task: inspect\n\nScope: ${responsibility.scope}\nDeliverable: ${responsibility.deliverable}\nStop condition: ${responsibility.stopCondition}`);
	assert.match(started.systemPrompt, /Return immediately when done/);
	assert.match(started.systemPrompt, /no token, turn or total execution time quota/);
	assert.match(started.systemPrompt, /without rg\/fd version or availability probes/);
	assert.doesNotMatch(started.systemPrompt, /Runtime limit:|runtime deadline/);
});

test("large checkpoints leave foreground, background and dependent chain execution enabled", async t => {
	const h = harness(t, { persistent: true });
	initTheme("dark"); const ui = new TuiAltScreen(new FakeTerminal(140, 24), false, undefined, { mouse: false });
	const args = { checkpoint: true, chain: [
		{ agent: "scout", task: "full-snapshot", readOnly: true },
		{ agent: "scout", task: "follow-up", readOnly: true },
	] };
	const component = new ToolExecutionComponent("subagent", "call-1", args, {}, h.tools.get("subagent"), ui, h.ctx.cwd);
	t.after(async () => { releaseComponentRenderCaches(component); await ui.dispose(); });
	const chain = await h.run(args, update => { component.updateResult(update, true, false); component.render(140); });
	component.updateResult(chain, false, false);
	const rendered = stripVTControlCharacters(component.render(140).join("\n"));
	assert.match(rendered, /2\/2 completed/);
	assert.equal((component as any).resultRendererComponent.getLifecycleCounts().timers, 0);
	assert.equal(chain.details.results.length, 2);
	assert.match(chain.content[0].text, /step 1.*Checkpoint storage filled.*follow-up/is);
	assert.equal(chain.details.results[1].checkpointWarning, undefined);
	assert.equal(readdirSync(h.ctx.cwd).filter(file => file.endsWith(".ready.json")).length, 2);
	const parallel = await h.run({ checkpoint: true, tasks: [
		{ agent: "scout", task: "large-snapshot", readOnly: true },
		{ agent: "scout", task: "small-phase", readOnly: true },
	] });
	assert.match(parallel.content[0].text, /2\/2 succeeded/);
	assert.doesNotMatch(parallel.content[0].text, /Checkpoint storage filled/);
	const background = await h.run({ checkpoint: true, agent: "scout", task: "full-snapshot", readOnly: true, background: true });
	const id = ids(background)[0]; await h.notified();
	assert.match(await h.control("status", id), /completed/);
	assert.match(h.messages[0].content, /Checkpoint storage filled/);
	assert.ok(h.messages[0].content.includes(id));
});

test("real completed checkpoint continues under a fresh ID and current authorization; memory sessions refuse storage", async t => {
	const memory = harness(t);
	await assert.rejects(memory.run({ agent: "scout", task: "persist", checkpoint: true }), /persistent parent session/);
	const ordinary = await memory.run({ agent: "scout", task: "ordinary", background: true, readOnly: true });
	await memory.notified();
	const withoutCheckpoint = await memory.tools.get("tasks").execute("status", { action: "status", id: ids(ordinary)[0] });
	assert.equal(withoutCheckpoint.details.task.checkpointAvailable, false);
	assert.match(withoutCheckpoint.content[0].text, /No completed checkpoint.*fresh bounded subagent task/);
	assert.doesNotMatch(memory.messages[0].content, /Checkpoint available|resumeTaskId/);
	const h = harness(t, { persistent: true });
	const first = await h.run({ agent: "scout", task: "original", checkpoint: true, background: true, readOnly: true });
	const id = ids(first)[0]; await h.notified();
	assert.match(await h.control("status", id), /Checkpoint available/);
	assert.match(await h.control("list"), /checkpoint saved/);
	assert.match(h.messages[0].content, /Checkpoint available:.*resumeTaskId.*scope\/deliverable\/stopCondition/);
	for (const name of ["tasks", "subagent_tasks"]) {
		const status = await h.tools.get(name).execute("status", { action: "status", id });
		assert.equal(status.details.task.checkpointAvailable, true);
		assert.equal(status.details.task.agent, "scout");
		assert.equal(realpathSync.native(status.details.task.cwd), realpathSync.native(h.ctx.cwd));
		assert.match(status.content[0].text, /new task ID.*partial snapshot/);
	}
	await h.commands.get("tasks").handler(`status ${id}`, h.ctx);
	assert.match(h.notices.at(-1)!.text, /Checkpoint available/);
	const otherParent = harness(t, { persistent: true });
	await assert.rejects(otherParent.run({ agent: "scout", task: "resume", cwd: h.ctx.cwd, resumeTaskId: id, readOnly: true }), /Unknown or expired/);
	await assert.rejects(h.run({ agent: "worker", task: "resume", resumeTaskId: id, readOnly: true }), /role\/workspace identity/);
	const ungranted = { agent: "scout", task: "resume", resumeTaskId: id, ...responsibility };
	await assert.rejects(h.tools.get("subagent").execute("no-grant", ungranted, undefined, undefined, h.ctx), /delegat|authoriz|permission/i);
	h.resetNotification();
	const next = await h.run({ agent: "scout", task: "verify and continue", resumeTaskId: id, background: true, readOnly: true });
	const nextId = ids(next)[0]; assert.notEqual(nextId, id); await h.notified();
	assert.match(await h.control("status", nextId), /completed.*\nCheckpoint available/);
	assert.match(await h.control("status", id), /original/);
	assert.equal(h.entries.length, 0, "continuation does not keep a budget ledger");
	assert.deepEqual(h.usageRecords.map(record => record.usage.totalTokens), [3, 3], "status rereads and checkpoint seed are free");
});

function ids(result: any): string[] { return result.content[0].text.match(/[a-f0-9-]{36}-\d+/g) ?? []; }

test("foreground handoff retains the same child and slot, detaches parent abort and progress, and notifies once", { timeout: 10_000 }, async t => {
	const h = harness(t); const parent = new AbortController(); let updates = 0;
	const running = h.run({ agent: "scout", task: "slow-handoff", readOnly: true }, () => updates++, parent.signal);
	const pid = await startedChild(h.ctx.cwd, "slow-handoff");
	const listing = await h.control("list"); const id = listing.match(/[a-f0-9-]{36}-\d+/)![0];
	assert.match(listing, /1\/2 running · 1\/8 active\/queued/);
	await h.commands.get("tasks").handler(`background ${id}`, h.ctx);
	assert.equal(h.notices.at(-1)?.level, "info");
	const accepted = await running; assert.deepEqual(ids(accepted), [id]); assert.equal(accepted.details.backgroundCount, 1);
	parent.abort(); assert.equal(process.kill(pid, 0), true);
	assert.equal(updates, 1); assert.match(await h.control("list"), /1\/2 running · 1\/8 active\/queued/);
	await h.commands.get("tasks").handler(`background ${id}`, h.ctx); assert.equal(h.notices.at(-1)?.level, "error");
	await h.notified(); assert.equal(h.messages.length, 1); assert.equal(updates, 1);
	assert.ok(h.messages[0].content.includes(id)); assert.match(await h.control("status", id), /completed.*fixture result/s);
	assert.equal(h.messages[0].display, false, "foreground handoff reports are model-only");
	assert.deepEqual(h.usageRecords.map(record => record.usage.totalTokens), [3], "handoff and completion notification record once");
	assert.equal(readdirSync(h.ctx.cwd).filter(file => file.endsWith(".ready.json")).length, 1);
	assert.throws(() => process.kill(pid, 0), /ESRCH/);
	assert.match(await h.control("list"), /0\/2 running · 0\/8 active\/queued/);
	await assert.rejects(h.tools.get("tasks").execute("control", { action: "background", id }, undefined, undefined, h.ctx), /Only a waiting/);
});

test("foreground handoff validates current mode, controls, writer isolation and batch scope without cancelling work", { timeout: 10_000 }, async t => {
	const h = harness(t);
	const running = h.run({ agent: "scout", task: "hold-handoff-denials", readOnly: true });
	void running.catch(() => {});
	await startedChild(h.ctx.cwd, "hold-handoff-denials");
	const id = (await h.control("list")).match(/[a-f0-9-]{36}-\d+/)![0];
	const move = () => h.tools.get("tasks").execute("control", { action: "background", id }, undefined, undefined, h.ctx);
	h.ctx.mode = "json"; await assert.rejects(move(), /TUI or RPC/); h.ctx.mode = "tui";
	h.ctx.getActiveTools = () => ["subagent"]; await assert.rejects(move(), /management tool/);
	h.ctx.getActiveTools = () => ["subagent_tasks"];
	const controls = h.tools.get("subagent_tasks"); h.tools.set("subagent_tasks", { name: "subagent_tasks", parameters: {} });
	await assert.rejects(move(), /management tool/); h.tools.set("subagent_tasks", controls);
	assert.match(await h.control("status", id), /running/);
	await h.control("cancel", id); await assert.rejects(move(), /cancelling/); await assert.rejects(running, /aborted/);
	for (const params of [{ agent: "scout", task: "hold-writer" }, { tasks: [{ agent: "scout", task: "hold-batch", readOnly: true }] }]) {
		const call = h.run(params); void call.catch(() => {});
		await startedChild(h.ctx.cwd, params.task ?? "hold-batch");
		const nextId = (await h.control("list")).match(/[a-f0-9-]{36}-\d+/g)!.at(-1)!;
		await assert.rejects(h.tools.get("tasks").execute("control", { action: "background", id: nextId }, undefined, undefined, h.ctx), params.task ? /isolated workspace/ : /batches\/chains/);
		await h.control("cancel", nextId); await call.catch(() => {});
	}
	assert.equal(h.messages.length, 0);
});

test("foreground handoff supports queued work at full capacity and preserves session cancellation", { timeout: 10_000 }, async t => {
	const h = harness(t);
	await h.run({ background: true, tasks: Array.from({ length: 7 }, (_, i) => ({ agent: "scout", task: `hold-capacity-${i}`, readOnly: true })) });
	const running = h.run({ agent: "scout", task: "queued-handoff", readOnly: true });
	await tick();
	const listing = await h.control("list"); const id = listing.match(/[a-f0-9-]{36}-\d+/g)!.at(-1)!;
	assert.match(listing, /8\/8 active\/queued/);
	h.ctx.mode = "rpc";
	await h.tools.get("tasks").execute("control", { action: "background", id }, undefined, undefined, h.ctx);
	assert.deepEqual(ids(await running), [id]);
	assert.match(await h.control("list"), /8\/8 active\/queued/);
	h.events.emit(SESSION_PERMISSION_EVENT, {});
	await h.hooks.get("session_before_tree")();
	assert.match(await h.control("status", id), /cancelled/); assert.equal(h.messages.length, 0);
	assert.match(await h.control("list"), /0\/2 running · 0\/8 active\/queued/);
});

test("foreground owner resolves completion races once and removes its parent listener", async () => {
	for (const mode of ["complete", "failure", "abort", "detach"] as const) {
		const parent = new AbortController(); let updates = 0;
		const owner = new ForegroundTask<string>(parent.signal, () => updates++); const wait = owner.takeWait();
		if (mode === "failure") { const rejected = assert.rejects(wait, /fixture/); owner.fail(new Error("fixture")); await rejected; }
		else {
			if (mode === "abort") { parent.abort(); assert.equal(owner.signal.aborted, true); assert.throws(() => owner.detach("accepted")); }
			if (mode === "detach") owner.detach("accepted");
			owner.complete("done"); assert.equal(await wait, mode === "detach" ? "accepted" : "done");
		}
		assert.throws(() => owner.detach("again")); owner.publish("late"); assert.equal(updates, 0);
		parent.abort(); assert.equal(getEventListeners(parent.signal, "abort").length, 0);
		for (const key of ["parent", "update", "resolve", "reject", "waiting", "controller"]) assert.equal((owner as any)[key], undefined);
	}
});

test("transferred foreground children keep failure, cancellation, authority and disposal ownership", { timeout: 15_000 }, async t => {
	for (const mode of ["failure", "cancel", "permission", "tree", "shutdown"] as const) {
		const h = harness(t); const parent = new AbortController();
		const task = mode === "failure" ? "slow-fail-transferred" : `hold-transferred-${mode}`;
		const running = h.run({ agent: "scout", task, readOnly: true }, undefined, parent.signal);
		const pid = await startedChild(h.ctx.cwd, task);
		const id = (await h.control("list")).match(/[a-f0-9-]{36}-\d+/)![0];
		await h.tools.get("tasks").execute("control", { action: "background", id }, undefined, undefined, h.ctx);
		await running; parent.abort();
		if (mode === "cancel") await h.control("cancel", id);
		else if (mode === "permission") h.events.emit(SESSION_PERMISSION_EVENT, {});
		else if (mode === "tree") await h.hooks.get("session_before_tree")();
		else if (mode === "shutdown") await h.hooks.get("session_shutdown")();
		if (mode === "failure" || mode === "cancel") {
			await h.notified(); assert.equal(h.messages.length, 1);
			assert.match(await h.control("status", id), mode === "failure" ? /failed/ : /cancelled/);
			assert.deepEqual(h.usageRecords.map(record => record.usage.totalTokens), mode === "failure" ? [3] : []);
		} else {
			if (mode === "permission") await h.control("wait", id, 3000);
			assert.equal(h.messages.length, 0);
		}
		assert.throws(() => process.kill(pid, 0), /ESRCH/);
	}
});

async function startedChild(cwd: string, task: string, pause: (ms: number) => Promise<unknown> = delay): Promise<number> {
	for (let attempt = 0; attempt < 100; attempt++) {
		for (const file of readdirSync(cwd)) {
			if (!file.endsWith(".ready.json")) continue;
			let value;
			try { value = JSON.parse(readFileSync(join(cwd, file), "utf8")); } catch { continue; }
			if (value.task.startsWith(`Task: ${task}\n\nScope: `)) return value.pid;
		}
		await pause(20);
	}
	throw new Error("Offline child did not start");
}

test("effective limits are visible before first invocation and enforce preflight", async t => {
	const h = harness(t); const tool = h.tools.get("subagent");
	assert.match(tool.description, /2 running concurrently.*8 tasks across running and queued work/);
	assert.match(tool.description, /fewest agents/);
	assert.equal(tool.parameters.properties.tasks.maxItems, 8);
	assert.throws(() => tool.prepareArguments({ tasks: new Array(9) }), /requested 9, maximum 8/);
	await assert.rejects(h.run({ agent: "scout", task: "x", background: true }), /isolated workspace/);
	h.ctx.mode = "json";
	await assert.rejects(h.run({ agent: "scout", task: "x", readOnly: true, background: true }), /TUI or RPC.*No subagent was started.*background: false/);
	h.ctx.mode = "tui";
	h.ctx.getActiveTools = () => ["subagent"];
	await assert.rejects(tool.execute("undefined-role", { task: "inspect", ...responsibility, background: true }, undefined, undefined, h.ctx), /requires a registered agent role.*Define agent, task, scope, deliverable and stopCondition/);
	await assert.rejects(h.run({ agent: "scout", task: "x", readOnly: true, background: true }), /tasks or subagent_tasks management tool.*No subagent was started.*background: false/);
	h.ctx.getActiveTools = () => ["subagent", "tool_search"];
	await assert.rejects(h.run({ agent: "scout", task: "x", readOnly: true, background: true }), /tool_search\(\{query:"subagent_tasks",exact:true\}\).*No subagent was started/);
	assert.match(await h.control("list"), /0\/2 running/);
	assert.doesNotMatch(await h.control("list"), /[a-f0-9-]{36}-\d+/);
	assert.match(tool.parameters.properties.background.description, /omit for foreground/i);
	assert.match(tool.parameters.properties.background.description, /tasks or subagent_tasks/);
	const result = await h.run({ agent: "scout", task: "fast-foreground-recovery", readOnly: true, background: false });
	assert.match(result.content[0].text, /fixture result: Task: fast-foreground-recovery/);
});

test("foreground and background reject nested writers before launch while chains remain sequential", async t => {
	const h = harness(t);
	const workspace = realpathSync(mkdtempSync(join(fixtureRoot, "isolated-")));
	const nested = join(workspace, "nested"); mkdirSync(nested);
	const batch = [{ agent: "worker", task: "fast-parent", cwd: workspace }, { agent: "worker", task: "fast-child", cwd: nested }];
	for (const background of [false, true]) {
		await assert.rejects(h.run({ tasks: batch, background }), /tasks 1 and 2.*overlapping.*no task was started/);
		assert.doesNotMatch(await h.control("list"), /[a-f0-9-]{36}-\d+/, "rejected calls must not create task records");
		assert.match(await h.control("list"), /0\/8 active\/queued/);
		assert.deepEqual(readdirSync(workspace), ["nested"]);
		assert.deepEqual(readdirSync(nested), []);
	}
	const result = await h.run({ chain: batch });
	assert.match(result.content[0].text, /fixture result: Task: fast-child/);
	assert.ok(result.details.results[0].completedAt <= result.details.results[1].startedAt);
	assert.equal(readdirSync(workspace).filter(file => file.endsWith(".ready.json")).length, 1);
	assert.equal(readdirSync(nested).length, 1);
	assert.match(await h.control("list"), /0\/8 active\/queued/);
});

for (const background of [false, true]) test(`${background ? "background" : "foreground"} child survives former wall-clock deadlines and still cancels before the next task`, { timeout: 10_000 }, async t => {
	const realTimeout = globalThis.setTimeout;
	const pause = (ms: number) => new Promise<void>(resolve => realTimeout(resolve, ms));
	const h = harness(t);
	let settled = false;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const observed = h.run({ agent: "scout", task: "hold", readOnly: true, background }).then(
		(result: any) => { settled = true; return { result, error: undefined }; },
		(error: unknown) => { settled = true; return { result: undefined, error }; },
	);
	let pid: number, id: string;
	try {
		pid = await startedChild(h.ctx.cwd, "hold", pause);
		id = ids({ content: [{ text: await h.control("list") }] })[0];
		assert.ok(id);
		t.mock.timers.tick(2 * 60 * 60 * 1000 + 1);
		await tick();
		assert.match(await h.control("wait", id, 0), /running/);
		assert.equal(settled, background, "foreground remains attached; background admission already returned");
		assert.doesNotThrow(() => process.kill(pid, 0));
		assert.equal(readdirSync(h.ctx.cwd).filter(file => file.endsWith(".ready.json")).length, 1);
	} finally { t.mock.timers.reset(); }
	await h.control("cancel", id!);
	assert.match(await h.control("wait", id!, 5000), /cancelled/);
	assert.throws(() => process.kill(pid!, 0), /ESRCH/);
	await observed;
	const next = await h.run({ agent: "scout", task: "next-after-cancel", readOnly: true });
	assert.equal(next.details.results[0].exitCode, 0);
	assert.equal(readdirSync(h.ctx.cwd).filter(file => file.endsWith(".ready.json")).length, 2, "only explicitly assigned work starts");
	assert.match(await h.control("list"), /0\/2 running · 0\/8 active\/queued/);
});

test("background returns IDs, cancellation isolates one child, and notification arrives once", { timeout: 10_000 }, async t => {
	const h = harness(t);
	const result = await h.run({ background: true, tasks: [{ agent: "scout", task: "hold", readOnly: true }, { agent: "scout", task: "slow", readOnly: true }] });
	const taskIds = ids(result); assert.equal(taskIds.length, 2);
	assert.equal(result.details.backgroundCount, 2);
	const pid = await startedChild(h.ctx.cwd, "hold");
	assert.match(await h.control("cancel", taskIds[0]), /cancelling/);
	await h.notified();
	assert.match(await h.control("status", taskIds[0]), /cancelled/);
	assert.match(await h.control("status", taskIds[1]), /completed.*\n\nfixture result/s);
	assert.equal(h.messages.length, 1);
	const report = h.messages[0];
	assert.equal(report.display, false);
	assert.match(report.content, /source=host; user_input=false/);
	assert.match(report.content, /fixture result/);
	assert.deepEqual(h.ctx.getActiveTools(), ["subagent", "subagent_tasks"]);
	assert.match(report.content, /top-level tasks or subagent_tasks/);
	const reportText: string = report.content;
	const queries = Array.from(reportText.matchAll(/^Status arguments: (.+)$/gm), match => JSON.parse(match[1]!));
	assert.deepEqual(queries, taskIds.map(id => ({ action: "status", id })));
	const manager = SessionManager.create(h.ctx.cwd, join(h.ctx.cwd, "report-replay"));
	manager.appendMessage({ role: "user", content: "Start the authorized work.", timestamp: 1 });
	manager.appendCustomMessageEntry(report.customType, report.content, report.display);
	const replay = SessionManager.open(manager.getSessionFile()!).buildSessionContext().messages;
	const converted = convertToLlm(replay);
	assert.deepEqual(converted.at(-1)?.content, [{ type: "text", text: report.content }]);
	assert.throws(() => process.kill(pid, 0), /ESRCH/);
	assert.match(await h.control("list"), /0\/2 running · 0\/8 active\/queued/);
});

test("terminal reports bound serialized control/Unicode excerpts without reading every result", () => {
	for (const output of ["\u0000".repeat(12000), "结果😀".repeat(3000)]) {
		let resultReads = 0;
		const tasks = Array.from({ length: 256 }, (_, i) => ({ id: `task-${i}`, agent: "scout",
			state: "completed" as const, createdAt: 1, completedAt: 2, checkpointAvailable: true, branchId: "branch",
			get result() { resultReads++; return output; } }));
		const report = formatTaskCompletion("subagent", tasks, "call");
		assert.ok(report.length <= TASK_COMPLETION_CHARS);
		assert.ok(Buffer.byteLength(report) <= TASK_COMPLETION_CHARS * 3);
		assert.ok(resultReads <= 8, `only bounded excerpts are read: ${resultReads}`);
		assert.match(report, /256 completed/);
		assert.match(report, /additional task reports omitted/);
		assert.match(report, /list via tasks or subagent_tasks/);
		assert.match(report, /expire on history eviction/);
		for (const line of report.split("\n")) if (line.startsWith("Output excerpt: ")) {
			const excerpt = JSON.parse(line.slice("Output excerpt: ".length));
			assert.ok(excerpt.length <= 512); assert.equal(excerpt.isWellFormed(), true);
		}
	}
});

test("foreground publishes only isolated lifecycle snapshots and preserves final output", async t => {
	const h = harness(t); const updates: any[] = [];
	const result = await h.run({ agent: "scout", task: "fast", readOnly: true }, update => updates.push(update));
	assert.equal(updates.length, 2);
	assert.match(result.content[0].text, /fixture result/);
	assert.equal(updates[0].details.results[0].exitCode, -1);
	assert.equal(updates[0].details.results[0].usage.turns, 0);
	assert.equal(updates[1].details.results[0].usage.turns, 1);
	assert.equal(updates[1].details.results[0].messages.length, 0);
	assert.equal(updates[1].details.results[0].task, "");
	assert.equal(h.messages.length, 0);
});

for (const outcome of ["success", "fail", "cancel"] as const) test(`real child native TUI progress advances without protocol updates and releases on ${outcome}`, { timeout: 25000 }, async t => {
  initTheme("dark"); const h = harness(t), terminal = new FakeTerminal(140, 24), ui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
  const args = { agent: "worker", task: "native-progress-" + outcome, readOnly: true };
  const component = new ToolExecutionComponent("subagent", "call-1", args, {}, h.tools.get("subagent"), ui, h.ctx.cwd);
  ui.addChild(component); ui.start();
  const controller = new AbortController(); let updates = 0;
  t.after(async () => { controller.abort(); await ui.dispose(); });
  const operation = h.run(args, update => { updates++; component.updateResult(update, true, false); }, controller.signal);
  const observed = operation.then((value: any) => ({ value }), (error: unknown) => ({ error }));
  const pid = await startedChild(h.ctx.cwd, args.task);
  const screen = () => stripVTControlCharacters((ui as unknown as { previousScreen: string[] }).previousScreen.join("\n"));
  for (let i = 0; !screen().includes("1 turn ↑1 ↓2") && i < 280; i++) await delay(25);
  assert.match(screen(), /1 turn ↑1 ↓2.*\$0\.0100.*read/); assert.equal(updates, 1);
  const leaf = (component as any).resultRendererComponent;
  const refreshes = leaf.getLifecycleCounts().timerRefreshes;
  const firstScreen = screen(), writes = terminal.writes.length;
  // The interval and the integer elapsed-second display have independent phases.
  // Observe a real repaint rather than assuming a fixed sleep crosses both.
  for (let i = 0; screen() === firstScreen && i < 280; i++) await delay(25);
  assert.notEqual(screen(), firstScreen, "elapsed time advances while child is waiting and no protocol events arrive");
  assert.ok(leaf.getLifecycleCounts().timerRefreshes > refreshes, "the component timer invalidates without protocol events");
  assert.ok(terminal.writes.length > writes); assert.equal(updates, 1);
  const weak = new WeakRef((component as any).rendererState.live);
  assert.equal(leaf.getLifecycleCounts().timers, 1);
  if (outcome === "success") {
    releaseComponentRenderCaches(component);
    assert.equal(leaf.getLifecycleCounts().timers, 0); assert.equal(leaf.getLifecycleCounts().liveOwners, 0);
    assert.equal((component as any).rendererState.live, undefined);
    component.invalidate(); ui.renderNow();
    assert.equal(leaf.getLifecycleCounts().timers, 1, "resume rebinds live compact rows");
  }
  writeFileSync(join(h.ctx.cwd, `child-${pid}.progress-0.release`), "release");
  for (let i = 0; !screen().includes("2 turns ↑2 ↓4") && i < 280; i++) await delay(25);
  assert.match(screen(), /2 turns ↑2 ↓4.*\$0\.0200.*ls/); assert.equal(updates, 1);
  if (outcome === "cancel") controller.abort();
  else writeFileSync(join(h.ctx.cwd, `child-${pid}.progress-1.release`), "release");
  const finished = await observed;
  component.updateResult("value" in finished ? finished.value : { content: [{ type: "text", text: String(finished.error) }] }, false, outcome !== "success");
  ui.renderNow(); await ui.flushTerminalFrames();
  assert.equal(leaf.getLifecycleCounts().timers, 0); assert.equal(leaf.getLifecycleCounts().liveOwners, 0);
  assert.equal(leaf.getLifecycleCounts().invalidators, 0);
  assert.match(screen(), outcome === "success" ? /completed/ : /failed/);
  releaseComponentRenderCaches(component);
  assert.equal(leaf.getLifecycleCounts().rows, 0); assert.equal(leaf.getLifecycleCounts().textChars, 0);
  assert.equal((component as any).rendererState.live, undefined);
  if (global.gc) { for (let i = 0; i < 4; i++) { await tick(); global.gc(); } assert.equal(weak.deref(), undefined); }
  component.invalidate(); ui.renderNow(); await ui.flushTerminalFrames();
  assert.match(screen(), /2 turns ↑2 ↓4.*\$0\.0200.*ls/, "final summary survives cache eviction without a live progress owner");
  assert.match(screen(), outcome === "success" ? /completed/ : /failed/);
  assert.equal(leaf.getLifecycleCounts().timers, 0);
  releaseComponentRenderCaches(component);
  t.diagnostic(JSON.stringify({ outcome, childPid: pid, protocolUpdates: updates, timerRefreshes: leaf.getLifecycleCounts().timerRefreshes,
    terminalFrames: terminal.writes.length, remainingTimers: 0, retainedLiveOwners: 0, controlledGc: !!global.gc }));
});

test("real background calls share capacity and a cancelled queued child never launches", { timeout: 10_000 }, async t => {
	const h = harness(t);
	const make = (label: string) => ({ agent: "scout", task: `hold-${label}`, readOnly: true });
	const first = await h.run({ background: true, tasks: [make("a"), make("b"), make("c"), make("d")] });
	const second = await h.run({ background: true, tasks: [make("e"), make("f"), make("g"), make("h")] });
	const allIds = [...ids(first), ...ids(second)];
	await startedChild(h.ctx.cwd, "hold-a"); await startedChild(h.ctx.cwd, "hold-b");
	assert.match(await h.control("list"), /2\/2 running · 8\/8 active\/queued/);
	await assert.rejects(h.run({ background: true, ...make("overflow") }), /8 reserved by unfinished calls \+ 1 requested/);
	await h.control("cancel", allIds[7]);
	assert.match(await h.control("wait", allIds[7], 1000), /cancelled/);
	assert.equal(readdirSync(h.ctx.cwd).length, 2, "six queued children must not create a process");
	await h.hooks.get("session_shutdown")();
	assert.equal(h.messages.length, 0);
});

test("replacing a delegated directory during prompt preparation stops launch until fresh approval", { timeout: 10_000 }, async t => {
	const h = harness(t);
	const cwd = join(h.ctx.cwd, "selected");
	const prior = join(h.ctx.cwd, "prior");
	mkdirSync(cwd);
	const native = createRequire(import.meta.url)("node:fs"), write = native.promises.writeFile;
	let replaced = false;
	native.promises.writeFile = async (...args: unknown[]) => {
		const result = await write(...args);
		if (!replaced && String(args[0]).endsWith("prompt-scout.md")) {
			assert.equal(realpathSync(cwd), cwd);
			await native.promises.rename(cwd, prior);
			mkdirSync(cwd);
			replaced = true;
		}
		return result;
	};
	try {
		await assert.rejects(h.run({ agent: "scout", task: "old", cwd, readOnly: true }), /identity changed before subagent launch/);
	} finally { native.promises.writeFile = write; }
	assert.equal(replaced, true);
	assert.deepEqual(readdirSync(prior), []);
	assert.deepEqual(readdirSync(cwd), []);
	await h.run({ agent: "scout", task: "fresh", cwd, readOnly: true });
	assert.equal(readdirSync(cwd).filter(name => name.endsWith(".ready.json")).length, 1);
});

test("expired authority prevents queued and asynchronously prepared children from starting", { timeout: 10_000 }, async t => {
	let current = true;
	const assertCurrent = () => { if (!current) throw new Error("Permission authority changed after approval."); };
	const h = harness(t, { assertCurrent });
	const accepted = await h.run({ tasks: [
		{ agent: "scout", task: "hold-authority-one", readOnly: true },
		{ agent: "scout", task: "hold-authority-two", readOnly: true },
		{ agent: "scout", task: "expired-queued", readOnly: true },
	], background: true });
	const taskIds = ids(accepted);
	await startedChild(h.ctx.cwd, "hold-authority-one"); await startedChild(h.ctx.cwd, "hold-authority-two");
	current = false;
	await h.control("cancel", taskIds[0]); await h.control("wait", taskIds[0], 5000);
	const refused = await h.control("wait", taskIds[2], 5000);
	assert.match(refused, /failed/); assert.match(refused, /Permission authority changed/);
	assert.equal(readdirSync(h.ctx.cwd).filter(file => file.endsWith(".ready.json")).length, 2);
	await h.control("cancel", taskIds[1]); await h.control("wait", taskIds[1], 5000);
	assert.match(await h.control("list"), /0\/2 running/);

	current = true;
	const prepared = harness(t, { assertCurrent });
	const native = createRequire(import.meta.url)("node:fs"), write = native.promises.writeFile;
	native.promises.writeFile = async (...args: unknown[]) => { const result = await write(...args); current = false; return result; };
	try {
		await assert.rejects(prepared.run({ agent: "scout", task: "expired-after-preparation", readOnly: true }), /Permission authority changed/);
		assert.equal(readdirSync(prepared.ctx.cwd).some(file => file.endsWith(".ready.json")), false);
	} finally { native.promises.writeFile = write; }
});

test("permission changes cancel owned children and suppress stale notifications", { timeout: 10_000 }, async t => {
	for (const source of ["event", "grant"]) {
	const revocation = new AbortController();
	const h = harness(t, { revocationSignal: revocation.signal });
	const result = await h.run({ agent: "scout", task: "hold", readOnly: true, background: true });
	const [id] = ids(result);
	const pid = await startedChild(h.ctx.cwd, "hold");
	if (source === "event") {
		h.events.emit(SESSION_PERMISSION_EVENT, {});
		await assert.rejects(h.run({ agent: "scout", task: "must-not-start-during-drain", readOnly: true }), /session is changing/);
	}
	else revocation.abort(new Error("Permission authority changed after approval."));
	assert.match(await h.control("wait", id, 5000), /cancelled/);
	assert.equal(h.messages.length, 0);
	assert.throws(() => process.kill(pid, 0), /ESRCH/);
	assert.match(await h.control("list"), /0\/2 running/);
	}
});

test("tree navigation drains owned children before new branch work", async t => {
	const h = harness(t);
	const result = await h.run({ agent: "scout", task: "hold-tree", readOnly: true, background: true });
	const pid = await startedChild(h.ctx.cwd, "hold-tree");
	await h.hooks.get("session_before_tree")();
	assert.throws(() => process.kill(pid, 0), /ESRCH/);
	assert.match(await h.control("status", ids(result)[0]), /cancelled/); assert.equal(h.messages.length, 0);
	assert.match((await h.run({ agent: "scout", task: "fast-new-branch", readOnly: true })).content[0].text, /fixture result/);
});

test("native transition drains subagent startup preparation and the owned child before publication", { timeout: 10_000 }, async t => {
	const boundary = new SessionExecutionBoundary(), h = harness(t, { boundary });
	const inspector = new InspectorSession(); inspector.connect(); t.after(() => inspector.disconnect());
	const refs: WeakRef<object>[] = [];
	const run = (params: any) => { refs.push(new WeakRef(params)); return h.run(params); };
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	const accepted = await run({ agent: "scout", task: "hold-boundary", readOnly: true, background: true });
	const pid = await startedChild(h.ctx.cwd, "hold-boundary");
	let resume!: () => void, entered!: () => void;
	const ready = new Promise<void>(resolve => { entered = resolve; });
	h.ctx.model = { provider: "fixture", id: "fixture" };
	h.ctx.modelRegistry.getProviderAuth = async () => { entered(); await new Promise<void>(resolve => { resume = resolve; }); return undefined; };
	const preparing = run({ agent: "scout", task: "must-not-start-boundary", readOnly: true });
	const rejected = assert.rejects(preparing, /boundary changed|branch changed/);
	await ready;
	let published = false;
	const transition = boundary.transition(() => {
		assert.throws(() => process.kill(pid, 0), /ESRCH/);
		published = true;
	});
	await tick();
	assert.equal(published, false, "startup preparation still owns its reservation");
	await assert.rejects(run({ agent: "scout", task: "blocked-boundary", readOnly: true }), /session is changing/);
	resume(); await Promise.all([transition, rejected]);
	assert.equal(published, true); assert.match(await h.control("status", ids(accepted)[0]), /cancelled/);
	assert.equal(readdirSync(h.ctx.cwd).some(file => file.includes("must-not-start-boundary") || file.includes("blocked-boundary")), false);
	assert.equal(h.messages.length, 0);
	h.ctx.model = undefined;
	assert.match((await run({ agent: "scout", task: "fast-current-boundary", readOnly: true })).content[0].text, /fixture result/);
	await h.hooks.get("session_shutdown")(); await boundary.dispose(); assert.equal(boundary.participantCount, 0);
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	let sampled = 0; const nodes = [profile.head];
	while (nodes.length) { const node = nodes.pop()!; sampled += node.selfSize; for (const child of node.children) nodes.push(child); }
	assert.ok(sampled <= 16 * 1024 * 1024);
	for (let index = 0; index < 3; index++) { await tick(); await inspector.post("HeapProfiler.collectGarbage"); }
	assert.equal(refs.filter(ref => ref.deref()).length, 0);
	t.diagnostic(JSON.stringify({ calls: 4, preparationDeferreds: 3, childrenStarted: 2, transitions: 1, inputReferences: refs.length, liveInputs: 0, executionOwners: 0, sampledMainThreadBytes: sampled }));
});

test("shutdown waits for real child exit and suppresses late delivery", { timeout: 10_000 }, async t => {
	const h = harness(t);
	await h.run({ agent: "scout", task: "hold", readOnly: true, background: true });
	const pid = await startedChild(h.ctx.cwd, "hold");
	await h.hooks.get("session_shutdown")();
	assert.throws(() => process.kill(pid, 0), /ESRCH/);
	assert.equal(h.messages.length, 0);
	await assert.rejects(h.control("list"), /session is closed/);
});

test("failed Windows tree cleanup blocks queued children and successful quit acknowledgement", { skip: process.platform !== "win32", timeout: 10_000 }, async t => {
	const boundary = new SessionExecutionBoundary(), h = harness(t, { shutdownError: /process-tree cleanup failed/, boundary });
	const accepted = await h.run({ tasks: [
		{ agent: "scout", task: "hold-cleanup-one", readOnly: true },
		{ agent: "scout", task: "hold-cleanup-two", readOnly: true },
		{ agent: "scout", task: "must-not-launch", readOnly: true },
	], background: true });
	const one = await startedChild(h.ctx.cwd, "hold-cleanup-one"), two = await startedChild(h.ctx.cwd, "hold-cleanup-two");
	const native = createRequire(import.meta.url)("node:child_process"), spawnSync = native.spawnSync;
	// Force an inspection failure; production fallback still stops these exact owned roots.
	native.spawnSync = () => ({ error: new Error("fixture tree cleanup denied") }); syncBuiltinESMExports();
	t.after(() => { native.spawnSync = spawnSync; syncBuiltinESMExports(); });
	await h.control("cancel", ids(accepted)[0]); await h.notified();
	assert.throws(() => process.kill(one, 0), /ESRCH/); assert.throws(() => process.kill(two, 0), /ESRCH/);
	assert.equal(readdirSync(h.ctx.cwd).some(file => readFileSync(join(h.ctx.cwd, file), "utf8").includes("must-not-launch")), false);
	await assert.rejects(h.run({ agent: "scout", task: "later" }), /process-tree cleanup failed/);
	let published = false;
	await assert.rejects(boundary.transition(() => { published = true; }), /process-tree cleanup failed/);
	assert.equal(published, false); assert.throws(() => boundary.assertCurrent(), /EXECUTION_BOUNDARY_CHANGED/);
	await assert.rejects(h.hooks.get("session_shutdown")(), /process-tree cleanup failed/);
});

test("partial parallel failure keeps successful output; a chain cancels unstarted steps", async t => {
	const h = harness(t);
	const result = await h.run({ tasks: [{ agent: "scout", task: "fail", readOnly: true }, { agent: "scout", task: "fast", readOnly: true }] });
	assert.match(result.content[0].text, /1\/2 succeeded; 1 failed/);
	assert.match(result.content[0].text, /fixture result: Task: fast/);
	await assert.rejects(h.run({ chain: [{ agent: "scout", task: "fail", readOnly: true }, { agent: "scout", task: "must-not-run", readOnly: true }] }), /Chain stopped at step 1/);
	const listing = await h.control("list");
	assert.match(listing, /cancelled/);
	assert.match(listing, /0\/8 active\/queued/);
	assert.equal(readdirSync(h.ctx.cwd).some(file => readFileSync(join(h.ctx.cwd, file), "utf8").includes("must-not-run")), false);
});

test("large UTF-8 completion retains bounded head/tail and no large tool arguments", () => {
	const message: any = { role: "assistant", content: [{ type: "text", text: "开头" + "😀中文".repeat(30_000) + "结尾" }, { type: "toolCall", name: "read", arguments: { huge: "x".repeat(100_000) } }], usage: { input: 1, output: 2, cost: { total: 3, ignored: "x".repeat(100_000) } } };
	const bounded: any = boundedMessage(message, 600_000);
	assert.ok(Buffer.byteLength(JSON.stringify(bounded)) < 32 * 1024);
	assert.ok(bounded.content[0].text.startsWith("开头"));
	assert.ok(bounded.content[0].text.endsWith("结尾"));
	assert.equal(bounded.content[0].text.includes("�"), false);
	assert.equal(bounded.content[1].arguments.truncated, true);
	assert.equal(bounded.usage.cost.total, 3);
});

test("snapshot ownership does not retain or alias task text, messages or mutable usage", () => {
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 2, turns: 1 };
	const source: any = { agent: "scout", agentSource: "user", task: "private", stderr: "private", messages: [{ role: "user", content: "private" }], exitCode: -1, usage };
	const snapshot = snapshotSubagentDetails("single", "user", null, [source]);
	usage.turns++;
	assert.equal(snapshot.results[0].usage.turns, 1);
	assert.equal(JSON.stringify(snapshot).includes("private"), false);
});
