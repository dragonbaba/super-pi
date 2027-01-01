import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { rgPath } from "@vscode/ripgrep";
import { SwarmWorkspace } from "../packages/coding-agent/src/core/swarm/workspace.ts";
import test from "node:test";
import { setImmediate as nextTask } from "node:timers/promises";
import { Type } from "typebox";
import { MAX_NESTED_READ_CONCURRENCY, type AgentTool } from "@super-pi/agent-core";
import { Text } from "@super-pi/tui";
import { FILE_RESULT_INLINE_ITEMS } from "../packages/coding-agent/src/core/files/file-operation-limits.mjs";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { InMemoryCredentialStore } from "../packages/ai/src/auth/credential-store.ts";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import { prepareWorkerAuth } from "../packages/coding-agent/src/core/swarm/request-auth.ts";
import type { ExtensionAPI } from "../packages/coding-agent/src/core/extensions/types.ts";
import type { SwarmBatch, SwarmHost, SwarmScheduler, WorkerGrant } from "../packages/coding-agent/src/core/swarm/host.ts";
import { BOARD_RECORDS, Pending, type Result } from "../packages/coding-agent/src/core/swarm/protocol.ts";
import { HARD_MAX_TASKS } from "../packages/coding-agent/src/core/tasks/assignment-limits.ts";
import { SwarmTeam } from "../packages/coding-agent/src/core/swarm/team.ts";
import { modelSelection } from "../packages/coding-agent/src/core/swarm/models.ts";
import { createBashTool, type BashOperations } from "../packages/coding-agent/src/core/tools/bash.ts";
import { registerLocalShellBackend } from "../packages/coding-agent/src/core/tools/shell-cwd.ts";
import { attachBackgroundShellLaunch } from "../packages/coding-agent/src/core/tools/shell-background.ts";
import { windowsShellJobDiagnostics } from "../packages/coding-agent/src/utils/windows-shell-job.ts";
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

function nativeControl(host: SwarmHost) {
	const signal = new AbortController().signal;
	function check() {}
	function unexpected(): never { throw Error("unexpected delegation"); }
	let invocation = 0;
	async function call(args: Record<string, unknown>) {
		const id = "call-" + ++invocation;
		const key = await host.authorize(id, args, signal, check, unexpected);
		try {
			const result = await host.definition.execute(id, key, signal, undefined, undefined!);
			const part = result.content[0];
			assert.ok(!result.isError && part.type === "text");
			return JSON.parse(part.text);
		} finally { host.endTurn(); }
	}
	return { call, signal, check, unexpected };
}

test("continuous RSS observation wakes once on coverage and survives an identical retry without restarting", { timeout: 10000 }, async t => {
	let requests = 0;
	const delivered = new Pending<void>();
	const runtime = alphaModelRuntime((_model, context) => {
		requests++;
		assert.match(JSON.stringify(context.messages.at(-1)), /observation/);
		delivered.resolve();
		return finalStream(alphaMessage([{ type: "text", text: "done" }]));
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const team = await f.session.enableInteractiveSwarm();
	team.selectTask("sample this coordinator");
	const { call } = nativeControl((f.session as unknown as { _swarm: { host: SwarmHost } })._swarm.host);
	const status = () => call({ action: "status" });
	const initial = await status();
	assert.equal(initial.completion.acceptance, "not_assessed");
	const observationId = initial.nextObservationId, sourceId = initial.rootSourceId;
	const criterion = { sourceId, name: "memory", kind: "rss_growth" };
	const track = (args: object) => call({ action: "track", criterion: { ...criterion, ...args } });
	await assert.rejects(track({ state: "covered" }), /track/);
	assert.equal((await track({})).state, "missing");
	assert.ok(observationId);
	const sampling = { source: "coordinator_rss", durationMs: 60, intervalMs: 10, maxGapMs: 3000, warmupMs: 20 };
	const start = { action: "observe", observationId, sampling, sourceId };
	await assert.rejects(call({ ...start, sampling: { ...sampling, samples: 1000 } }), /observe/);
	await assert.rejects(call({ ...start, sampling: { ...sampling, maxGapMs: 5 } }), /gap/i);
	const accepted = await call(start);
	assert.equal(accepted.state, "warming");
	assert.equal(accepted.samples, 0);
	const link = { evidenceId: observationId, version: 1 };
	assert.equal((await track(link)).version, 2);
	await assert.rejects(track({ kind: "exit_zero" }), /change/);
	assert.equal(team.unfinished, true);
	assert.equal(team.requestWait(), "waiting");
	assert.equal(requests, 0);
	await delivered.promise;
	await f.session.waitForIdle();
	assert.equal(requests, 1);
	const report = (await status()).observation;
	assert.equal(report.state, "collected");
	assert.equal(report.processId, process.pid);
	assert.ok(report.samples >= 2 && report.elapsedMs >= sampling.durationMs && report.peakBytes >= report.firstBytes);
	assert.equal(report.assessment, "review_required");
	assert.equal((await track(link)).state, "review_required");
	const page = await call({ action: "read", criteriaOffset: 0 });
	assert.deepEqual((await status()).completion.firstGap, page.items[0]);
	assert.equal(page.items[0].state, "review_required");
	assert.deepEqual(await call(start), report);
	await assert.rejects(call({ ...start, sampling: { ...sampling, durationMs: 65 } }), /conflict/i);
	assert.equal(team.requestWait(), "no_active_work");
	const next = (await status()).nextObservationId;
	await call({ ...start, observationId: next, sampling: { ...sampling, durationMs: 7200001 } });
	assert.equal((await call({ action: "stop_observation", observationId: next })).state, "cancelled");
	await assert.rejects(track({ evidenceId: next, version: 1 }), /changed/);
	await assert.rejects(track({ evidenceId: next, version: 2 }), /method/);
	assert.deepEqual(await call({ action: "read", observationId }), report);
	assert.equal(team.wake.hasPending, false);
	assert.equal(requests, 1);
	await f.session.stopSwarm();
});

test("native review coverage binds a cancelled check to a later independent report on this task", async t => {
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const team = new SwarmTeam({ maxConcurrent: 2, maxTasks: 2 }, undefined, (_grant, info) => ({
		async start() {}, async close() {}, cancel() {},
		async submit() { return info.name === "author" ? { status: "failed" } : { status: "done", text: "T🧪I findings" }; },
	}));
	await f.session.startSwarm(team);
	team.selectTask("build a change");
	const { call } = nativeControl((f.session as unknown as { _swarm: { host: SwarmHost } })._swarm.host);
	const verifier = { ...member, name: "review", visibility: "shared", capability: "verifier", blindGroup: undefined };
	const author = { ...verifier, name: "author", capability: "implementer" };
	await call({ action: "spawn", members: [author, verifier] });
	await team.waitForIdle();
	const gap = (await call({ action: "status" })).roster[1].review;
	assert.equal(gap.state, "pending");
	await call({ action: "recover", name: "author", text: "Integrated locally" });
	await call({ action: "spawn", members: [{ ...verifier, name: "audit" }] });
	await team.waitForIdle();
	const read = { action: "read", name: "audit" };
	const report = await call({ ...read, limit: 2 });
	assert.equal(report.text, "T");
	assert.equal(report.nextOffset, 1);
	const second = await call({ ...read, offset: report.nextOffset, limit: 1 });
	assert.equal(second.text, "🧪");
	assert.equal(second.nextOffset, 3);
	const tail = await call({ ...read, offset: second.nextOffset });
	assert.equal(tail.nextOffset, undefined);
	assert.equal(report.text + second.text + tail.text, (await call(read)).text);
	await assert.rejects(call({ ...read, offset: 2, limit: 2 }), /offset/);
	await assert.rejects(call({ action: "read", limit: 1 }), /limit/);
	await assert.rejects(call({ action: "read", cursor: "x", limit: 1 }), /limit/);
	await assert.rejects(call({ action: "read", sourceId: 1, limit: 2 }), /limit/);
	const record = { action: "record_review", reviewId: gap.reviewId, reviewerId: report.workerId, evidence: "TUI checked. No findings." };
	await assert.rejects(call({ ...record, epoch: report.epoch }), /record_review/);
	assert.equal((await call(record)).state, "reviewed");
	assert.equal((await call({ action: "status" })).roster[1].review.proof.reviewerId, report.workerId);
	team.coordination.user("revise requirement #1 Check repaint too");
	assert.equal((await call(record)).state, "stale");
	team.selectTask("another build");
	await assert.rejects(call(record), /current task/);
	await f.session.stopSwarm();
});

test("member turnover preserves the original spawn receipt until eviction and never routes to a reused address", async t => {
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	let starts = 0;
	const team = new SwarmTeam({ maxConcurrent: 4, maxTasks: HARD_MAX_TASKS }, undefined, (_grant, info) => ({
		async start() { starts++; }, async close() {}, cancel() {},
		async submit() { return { status: "done", text: info.name }; },
	}));
	team.selectTask("investigate");
	await f.session.startSwarm(team);
	const host = (f.session as unknown as { _swarm: { host: SwarmHost } })._swarm.host;
	const { call, signal, check, unexpected } = nativeControl(host);
	const shared = { name: "reader", capability: "observer", visibility: "shared", route: "primary", brief: "inspect", scope: "file" };
	const first = { action: "spawn", requestId: "first", members: [shared] };
	const pair = await Promise.all([call(first), call(first)]);
	const [original, duplicate] = pair[0].reason === "already_accepted" ? [pair[1], pair[0]] : pair;
	assert.equal(duplicate.reason, "already_accepted");
	assert.deepEqual(duplicate.accepted, original.accepted);
	await team.waitForIdle();
	const address = original.accepted[0];
	assert.equal((await call({ action: "read", name: address.name })).workerId, address.workerId);
	team.wake.acknowledge(team.wake.snapshot());
	const blind = { ...shared, visibility: "blind", name: "m1", blindGroup: "batch" };
	let nextSpawnId: string | undefined;
	for (let i = 1; i < BOARD_RECORDS; i += HARD_MAX_TASKS) {
		const members = [];
		for (let j = i; j < i + HARD_MAX_TASKS && j < BOARD_RECORDS; j++) members.push(j === 1 ? blind : { ...shared, name: "m" + j });
		const batch = await call({ action: "spawn", members, requestId: "fill" + i });
		await team.waitForIdle();
		for (const item of batch.accepted) {
			if (item.name === blind.name) assert.equal((await call({ action: "reveal", blindGroup: item.blindGroup }))[0].text, item.name);
			else assert.equal(JSON.parse(team.readReport(item.name)).text, item.name);
		}
		team.wake.acknowledge(team.wake.snapshot());
		nextSpawnId = batch.nextSpawnId;
	}
	assert.equal(starts, BOARD_RECORDS);
	assert.equal(typeof nextSpawnId, "string");
	assert.equal((await call({ action: "status" })).nextSpawnId, nextSpawnId);
	assert.deepEqual((await call(first)).accepted, original.accepted);
	await assert.rejects(call({ ...first, members: [{ ...shared, brief: "conflict" }] }), /Conflicting/);
	await assert.rejects(call({ ...first, requestId: "unissued", members: [blind] }), /expired spawn/);
	await assert.rejects(call({ ...first, requestId: nextSpawnId, members: [{ ...shared, replaces: "unknown" }] }));
	assert.deepEqual((await call(first)).accepted, original.accepted);
	const late = await host.authorize("later", first, signal, check, unexpected);
	const next = { ...first, requestId: nextSpawnId };
	const shifted = await call(next);
	await team.waitForIdle();
	assert.equal(shifted.accepted[0].name, "reader-2");
	assert.deepEqual((await call(next)).accepted, shifted.accepted);
	await assert.rejects(host.definition.execute("later", late, signal, undefined, undefined!), /expired spawn/);
	await assert.rejects(call(first), /expired spawn/);
	assert.equal(starts, BOARD_RECORDS + 1);
	assert.equal(team.summary().archived, 1);
	assert.equal(team.summary().done, starts);
	assert.equal(team.size, 0);
	team.selectTask("follow-up");
	const another = await call({ ...first, requestId: shifted.nextSpawnId });
	const rotated = another.accepted[0];
	assert.match(rotated.name, /^reader~/);
	assert.equal(rotated.requestedName, "reader");
	assert.notEqual(rotated.workerId, address.workerId);
	await team.waitForIdle();
	await assert.rejects(call({ action: "read", name: "reader", offset: 1 }), /expired Swarm address/);
	await assert.rejects(call({ action: "post", name: "reader", kind: "note", text: "stale" }), /expired Swarm address/);
	assert.equal((await call({ action: "read", name: rotated.name })).workerId, rotated.workerId);
	assert.equal(team.names().length, BOARD_RECORDS);
	assert.equal(team.summary().archived, 2);
	assert.equal(starts, BOARD_RECORDS + 2);
	const again = { action: "spawn", members: [blind, { ...blind, name: "peer" }], requestId: another.nextSpawnId };
	const { accepted } = await call(again);
	await team.waitForIdle();
	assert.match(accepted[0].blindGroup, /^batch~/);
	assert.equal(accepted[1].blindGroup, accepted[0].blindGroup);
	assert.deepEqual((await call(again)).accepted, accepted);
	await assert.rejects(call({ action: "reveal", blindGroup: "batch", offset: 1 }), /expired Swarm blind group/);
	const revealed = await call({ action: "reveal", blindGroup: accepted[0].blindGroup });
	assert.equal(revealed.length, accepted.length);
	for (let i = 0; i < accepted.length; i++) assert.equal(revealed[i].workerId, accepted[i].workerId);
	assert.equal(starts, BOARD_RECORDS + 4);
	assert.equal(team.active() + team.resident, 0);
	await f.session.stopSwarm();
});

test("coordinator post receipts rotate only after successful delivery and preserve active inboxes", async t => {
	let calls: Record<string, unknown>[] = [], replying = false, worker = "", turns = 0;
	const results: { error: boolean; body: string }[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		if (replying) {
			replying = false;
			for (const item of context.messages.slice(-calls.length)) {
				assert.ok(item.role === "toolResult" && item.content[0]?.type === "text");
				results.push({ error: item.isError, body: item.content[0].text });
			}
			return finalStream(alphaMessage([{ type: "text", text: "finished" }]));
		}
		replying = true;
		// Tool IDs are unique within one assistant turn, but can recur on the next.
		const message = alphaMessage(calls.map((args, i) => ({ type: "toolCall", id: "call-" + i, name: "swarm", arguments: args })));
		message.stopReason = "toolUse";
		return finalStream(message);
	});
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	await f.mode.init();
	let pending = new Pending<Result>();
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, undefined, (_grant, info) => {
		worker = info.workerId;
		return { async start() {}, async close() {}, cancel() { pending.resolve({ status: "done", text: "stop" }); },
			submit() { turns++; return pending.promise; } };
	});
	await f.session.startSwarm(team);
	async function send(...inputs: Record<string, unknown>[]) {
		calls = inputs;
		results.length = 0;
		await f.session.prompt("dispatch");
		await nextTask();
		assert.equal(results.length, inputs.length);
		return results[0];
	}
	function consume() {
		let page = JSON.parse(team.board(worker, { op: "read" }));
		let count = 0;
		while (page.cursor) {
			count += page.messages.length;
			page = JSON.parse(team.board(worker, { op: "read", cursor: page.cursor }));
		}
		return count;
	}
	const note = { action: "post", kind: "note", name: "reader", text: "note" };
	const first = { ...note, requestId: "id-0" };
	assert.equal((await send({ action: "spawn", continueTurn: true, members: [
		{ name: "reader", capability: "observer", visibility: "shared", route: "primary", scope: "fixture", brief: "Review" },
	] })).error, false);
	let original = "";
	for (let start = 0; start < HARD_MAX_TASKS; start += 16) {
		const n = Math.min(16, HARD_MAX_TASKS - start);
		await send(...Array.from({ length: n }, (_, i) => ({ ...note, requestId: "id-" + (start + i) })));
		for (const result of results) assert.equal(result.error, false, result.body);
		if (!start) original = results[0].body;
		assert.equal(consume(), n);
	}
	team.selectTask("another task");
	assert.equal((await send(first)).body, original);
	assert.match((await send({ ...first, text: "changed" })).body, /Conflicting/);
	assert.equal(consume(), 0);
	assert.equal((await send(note)).error, false);
	assert.equal((await send(note)).error, false);
	const unread = JSON.parse(team.board(worker, { op: "read" }));
	assert.equal(unread.messages.length, 2);
	const postScope = JSON.parse((await send({ action: "status" })).body).postScope;
	assert.equal(typeof postScope, "string");
	const next = { ...note, requestId: "next", postScope };
	assert.equal((await send({ ...next, name: "missing" })).error, true);
	assert.equal((await send(first)).body, original);
	assert.equal((await send({ ...note, postScope })).error, true);
	assert.equal((await send({ ...next, postScope: "0".repeat(36) })).error, true);
	assert.equal((await send({ ...note, requestId: "next" })).error, true);
	const receipt = await send(next);
	assert.equal(receipt.error, false, receipt.body);
	assert.deepEqual(await send(next), receipt);
	assert.match((await send({ ...next, text: "changed" })).body, /Conflicting/);
	assert.match((await send(first)).body, /expired/);
	const redelivery = JSON.parse(team.board(worker, { op: "read" }));
	assert.equal(redelivery.cursor, unread.cursor);
	assert.deepEqual(redelivery.messages, unread.messages);
	assert.equal(consume(), 3);
	assert.equal(turns, 1);
	assert.equal((await send({ action: "status", postScope })).error, true);
	pending.resolve({ status: "waiting", text: "ready" });
	await team.waitForIdle();
	pending = new Pending<Result>();
	const batch = { action: "post", requestId: "batch", postScope, kind: "work", assignments: [{ name: "reader", text: "review" }] };
	const work = await send(batch);
	assert.equal(work.error, false, work.body);
	assert.deepEqual(await send(batch), work);
	assert.equal(consume(), 1);
	assert.equal(turns, 2);
	pending.resolve({ status: "done", text: "finished" });
	await team.waitForIdle();
	assert.deepEqual(await send(batch), work);
	assert.equal((await send({ ...next, requestId: "closed" })).error, true);
	assert.equal(turns, 2);
	await f.session.stopSwarm();
});

test("native admission reuses a released slot while keeping the previous address and result", async t => {
	let turn = 0;
	const runtime = alphaModelRuntime(() => {
		const name = turn < 2 ? "one" : "two";
		if (turn++ % 2) return finalStream(alphaMessage([{ type: "text", text: "done" }]));
		const message = alphaMessage([{ type: "toolCall", id: "spawn-" + name, name: "swarm",
			arguments: { action: "spawn", continueTurn: true, members: [{ ...member, name, blindGroup: name }] } }]);
		message.stopReason = "toolUse";
		return finalStream(message);
	});
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	await f.mode.init();
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, undefined, (_grant, info) => ({
		async start() {}, async submit() { return { status: "done", text: "result " + info.name }; },
		cancel() {}, async close() {},
	}));
	await f.session.startSwarm(team);
	for (const name of ["one", "two"]) {
		await f.session.prompt("check " + name);
		await team.waitForIdle();
		assert.equal(team.summary().remaining, 1);
		assert.equal(team.reveal(name)[0].text, "result " + name);
	}
	assert.equal(team.summary().done, 2);
	assert.equal(team.outcome("one")?.text, "result one");
	await f.session.stopSwarm();
});

test("a persisted Build retry keeps both original addresses across a new task, epoch and dispatch mode", async t => {
	const root = mkdtempSync(join(tmpdir(), "swarm-retry-"));
	const sessions = join(root, "sessions");
	const manager = SessionManager.create(root, sessions);
	const verifier = { ...member, name: "perfverify", visibility: "shared", capability: "verifier", blindGroup: undefined };
	const first = { action: "spawn", members: [verifier], continueTurn: true };
	const second = { ...first, requestId: "second", members: [{ ...verifier, brief: "check the second revision" },
		{ ...verifier, name: "author", capability: "implementer", brief: "make the change" }] };
	const inputs = [first, second, second, { ...second, members: [...second.members].reverse() }, { ...second, requestId: "fresh" }];
	let turn = 0;
	const runtime = alphaModelRuntime(() => {
		if (turn++ % 2) return finalStream(alphaMessage([{ type: "text", text: "finished" }]));
		const message = alphaMessage([{ type: "toolCall", id: "spawn-" + turn, name: "swarm", arguments: inputs[(turn - 1) / 2] }]);
		message.stopReason = "toolUse";
		return finalStream(message);
	});
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime, fixtureRoot: root, sessionManager: manager });
	t.after(async () => { await f.release(); rmSync(root, { recursive: true, force: true }); });
	await f.mode.init();
	let starts = 0;
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 2 }, undefined, (_grant, info) => ({
		async start() { starts++; }, async submit() { return { status: "done", text: info.brief }; }, cancel() {}, async close() {},
	}));
	await f.session.startSwarm(team);
	team.selectTask("build a change");
	for (const task of ["first", "second", "retry", "conflict", "fresh"]) {
		if (task === "retry") {
			team.invalidate();
			team.selectTask("explore findings");
		}
		await f.session.prompt(task);
		await team.waitForIdle();
	}
	assert.equal(team.outcome("perfverify")?.text, verifier.brief);
	assert.equal(team.outcome("perfverify-2")?.text, second.members[0].brief);
	assert.equal(team.summary().done, 3);
	await f.session.stopSwarm();
	const history = SessionManager.open(manager.getSessionFile()!, sessions).getBranch();
	const replies = [];
	for (const entry of history) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "swarm") continue;
		const part = entry.message.content[0];
		assert.ok(part.type === "text");
		assert.equal(!!entry.swarmCallEntryId, !entry.message.isError);
		replies.push(part.text);
	}
	assert.equal(replies.length, inputs.length);
	const original = JSON.parse(replies[1]);
	assert.equal(original.accepted[1].requestedName, "perfverify");
	assert.equal(original.accepted[1].name, "perfverify-2");
	assert.match(replies[2], /already_accepted/);
	const retry = JSON.parse(replies[2]);
	assert.deepEqual(retry.accepted, original.accepted);
	assert.equal(retry.waiting, false);
	assert.match(replies[3], /Conflicting spawn requestId/);
	assert.match(replies[4], /exclusive implementer/);
	assert.equal(starts, 3);
});

test("native stop_request targets one current shared model call and cannot control a blind member", async t => {
	const worker = { ...member, name: "reader", visibility: "shared", blindGroup: undefined };
	const inputs = [
		{ action: "spawn", members: [worker], continueTurn: true },
		{ action: "status" },
		{ action: "stop_request", name: "reader", requestId: "stale" },
		{ action: "stop_request", name: "reader", requestId: "slow", text: "extra" },
		{ action: "stop_request", name: "reader", requestId: "slow" },
		{ action: "spawn", members: [member], continueTurn: true },
		{ action: "stop_request", name: member.name, requestId: "slow" },
	];
	const results: string[] = [];
	let turn = 0, stops = 0;
	const runtime = alphaModelRuntime((_model, context) => {
		if (turn++ % 2) {
			results.push(JSON.stringify(context.messages.at(-1)));
			return finalStream(alphaMessage([{ type: "text", text: "done" }]));
		}
		const message = alphaMessage([{ type: "toolCall", id: "stop-" + turn, name: "swarm",
			arguments: inputs[(turn - 1) / 2] }]);
		message.stopReason = "toolUse";
		return finalStream(message);
	});
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	await f.mode.init();
	const team = new SwarmTeam({ maxConcurrent: 2, maxTasks: 2 }, undefined, (_grant, info, events) => {
		const job = new Pending<{ status: "done"; text: string }>();
		return {
			response: { phase: "stalled", requestId: "slow" },
			async start() {}, submit() { events.slow?.(info.workerId); return job.promise; },
			stopRequest(id: string) {
				if (id !== "slow") return false;
				stops++;
				job.resolve({ status: "done", text: "completed concurrently" });
				return true;
			},
			cancel() { job.resolve({ status: "done", text: "stop" }); }, async close() {},
		};
	});
	await f.session.startSwarm(team);
	for (const [i] of inputs.entries()) {
		await f.session.prompt("control " + i);
		await nextTask();
		if (i === 4) await team.waitForIdle();
	}
	assert.match(results[1], /stalled.*requestId/);
	assert.match(results[2], /No matching slow/);
	assert.match(results[3], /Use stop_request/);
	assert.match(results[4], /stoppingRequest/);
	assert.match(results[6], /No matching slow/);
	assert.equal(team.status(member.name).response, undefined);
	for (const row of team.activity.rows.values()) if (row.slow) assert.equal(row.issue, undefined);
	assert.equal(stops, 1);
	await f.session.stopSwarm();
});

for (const blind of [false, true]) test("native controls link a replacement exactly once and clear the failure alert for " +
	(blind ? "a revealed member" : "a shared member"), async t => {
	const shared = { ...member, visibility: "shared", blindGroup: undefined };
	const original = { ...(blind ? member : shared), name: "old" };
	const retry = { action: "spawn", requestId: "retry-1", continueTurn: true,
		members: [{ ...shared, name: "new", replaces: "old" }] };
	const inputs = [
		{ action: "spawn", members: [original], continueTurn: true },
		...(blind ? [{ action: "reveal", blindGroup: member.blindGroup }] : []),
		retry, retry,
		{ action: "recover", name: "old", text: "audit passed" },
	];
	let turn = 0, runs = 0;
	const runtime = alphaModelRuntime(() => {
		if (turn++ % 2) return finalStream(alphaMessage([{ type: "text", text: "done" }]));
		const message = alphaMessage([{ type: "toolCall", id: "recovery-" + turn, name: "swarm",
			arguments: inputs[(turn - 1) / 2] }]);
		message.stopReason = "toolUse";
		return finalStream(message);
	});
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	await f.mode.init();
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, undefined, (_grant, info) => ({
		async start() {}, async submit() {
			runs++;
			return info.name === "old" ? { status: "failed", failure: "transient" } : { status: "waiting", text: "ready" };
		},
		cancel() {}, async close() {},
	}));
	await f.session.startSwarm(team);
	const dock = f.internal.workerDock;
	dock.bind(team.activity, true);
	for (const expected of ["failed", ...(blind ? ["failed" as const] : []), "reassigned", "reassigned", "recovered"] as const) {
		await f.session.prompt("control " + turn);
		await team.waitForIdle();
		assert.equal(team.activity.counts[expected], 1);
		if (expected === "recovered") assert.deepEqual(dock.render(120), []);
		else assert.match(dock.render(120)[0], expected === "failed" ? /! 团队 · 失败 1/ : /团队 · 已接管 1/);
	}
	assert.equal(team.status("old").recoveryEvidence, "audit passed");
	assert.equal(runs, 2);
	await f.session.stopSwarm();
});

test("idle team wake keeps the effective user prompt across coordinator tool turns only until the next user prompt", async t => {
	const prompts: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		prompts.push(context.systemPrompt ?? "");
		if (prompts.length === 2 || prompts.length === 3) {
			const message = alphaMessage([{ type: "toolCall", id: "wake-" + prompts.length, name: "swarm", arguments: { action: "status" } }]);
			message.stopReason = "toolUse";
			return finalStream(message);
		}
		return finalStream(alphaMessage([{ type: "text", text: "done" }]));
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true, extensions: [
		(pi: any) => pi.on("before_agent_start", (event: any) => event.prompt === "task"
			? { systemPrompt: event.systemPrompt + "\nTASK_MARKER" } : undefined),
	] });
	t.after(() => f.release());
	await f.mode.init();
	const team = await f.session.enableInteractiveSwarm();
	await f.session.prompt("task");
	await f.session.waitForIdle();
	team.wake.raise("quiet", "batch");
	await nextTask();
	await team.wake.drain();
	await f.session.waitForIdle();
	assert.equal(team.wake.hasPending, false);
	assert.equal(prompts.length, 4);
	assert.match(prompts[0], /Swarm coordinator/);
	assert.ok(!f.session.state.messages.some(m => m.role === "custom" && m.customType === "swarm-strategy"));
	assert.match(prompts[0], /TASK_MARKER/);
	for (const prompt of prompts) assert.equal(prompt, f.session.systemPrompt);
	await f.session.prompt("other");
	assert.equal(prompts.length, 5);
	assert.doesNotMatch(prompts[4], /TASK_MARKER/);
	await f.session.stopSwarm();
});

test("Swarm grants inherit the native roots and external reads still use the parent policy", async t => {
	const added = mkdtempSync(join(tmpdir(), "swarm-added-"));
	const outside = mkdtempSync(join(tmpdir(), "swarm-other-"));
	t.after(() => { rmSync(added, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
	const path = join(outside, "SKILL.md");
	writeFileSync(path, "external reference");
	for (const deny of [false, true]) {
		const f = await alphaSession({ settings: { executionPermissions: { approval: "never",
			rules: deny ? [{ tool: "read", decision: "deny" }] : [] } }, permissionMode: "host-write", directories: [added],
			mediaReader: true, runtime: provider({ action: "spawn", members: [member] }) });
		t.after(() => f.release());
		await f.mode.init();
		const scheduler = new Scheduler();
		await f.session.startSwarm(scheduler);
		await f.session.prompt("inspect");
		const grant = scheduler.grants![0];
		const worker = new SwarmWorkspace(await grant.open(), grant);
		try {
			assert.deepEqual(worker.profile.directories, [added]);
			assert.equal(worker.profile.mode, "host-write");
			const direct = await worker.execute("read", { path });
			const script = await worker.execute("codemode", { code: `text((await tools.read({path:${JSON.stringify(path)}})).content)` });
			for (const result of [direct, script]) {
				assert.equal(result.isError, deny);
				assert.match(JSON.stringify(result.content), deny ? /POLICY_BLOCKED/ : /external reference/);
			}
		} finally { await worker.dispose(); await f.session.stopSwarm(); }
	}
});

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

test("an implementer pages only its own omitted file outcomes, even after another grant reuses the address", async t => {
	const writer = { ...member, name: "renderer", capability: "implementer", visibility: "shared", blindGroup: undefined };
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true,
		runtime: provider({ action: "spawn", members: [writer] }) });
	t.after(() => f.release());
	await f.mode.init();
	const scheduler = new Scheduler();
	const session = f.session;
	if (!session.getActiveToolNames().includes("file_result"))
		session.setActiveToolsByName([...session.getActiveToolNames(), "file_result"]);
	await session.startSwarm(scheduler);
	await session.prompt("write");
	const grant = scheduler.grants![0];
	const owner = await grant.open();
	let ref: string;
	try {
		assert.equal(owner.descriptors.filter(d => d.name === "file_result").length, 1);
		const operations = [];
		for (let i = 0; i <= FILE_RESULT_INLINE_ITEMS; i++)
			operations.push({ operation: "write", path: "output/" + i, mode: "create", content: "ok" });
		const batch = await owner.execute("file_batch", { operations });
		assert.equal(batch.isError, false, JSON.stringify(batch.content).slice(0, 280));
		const details = batch.details as { itemsOmitted: boolean; resultRef: string };
		assert.ok(details.itemsOmitted);
		ref = details.resultRef;
		let cursor: string | undefined;
		const indices = new Set<number>(), seen = new Set<string>();
		do {
			const page = await owner.execute("file_result", { ref, cursor, limit: FILE_RESULT_INLINE_ITEMS });
			assert.equal(page.isError, false);
			const data = page.details as { records: { record: { phase: string; status: string; index: number } }[]; nextCursor?: string };
			for (const { record } of data.records) {
				if (record.phase !== "result") continue;
				assert.equal(record.status, "succeeded");
				assert.ok(!indices.has(record.index));
				indices.add(record.index);
			}
			cursor = data.nextCursor;
			if (cursor) {
				assert.ok(!seen.has(cursor));
				seen.add(cursor);
			}
		} while (cursor);
		assert.ok(seen.size > 0);
		assert.equal(indices.size, operations.length);
		session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "file_result"));
		assert.throws(() => owner.execute("file_result", { ref }), /no longer available/);
	} finally { await owner.dispose(); }
	await session.stopSwarm();
	session.setActiveToolsByName([...session.getActiveToolNames(), "file_result"]);
	const next = new Scheduler();
	await session.startSwarm(next);
	await session.prompt("another owner");
	const replacement = next.grants![0];
	assert.notEqual(replacement.workerId, grant.workerId);
	const other = await replacement.open();
	try {
		assert.throws(() => other.execute("file_result", { ref }), /FILE_RESULT_BRANCH/);
	} finally { await other.dispose(); }
});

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

test("a same-name extension cannot use error details to redact its arguments", async t => {
	const impostor = { ...tool("swarm"), renderCall: (args: { action: string }) => new Text(args.action, 0, 0), async execute() {
		return { isError: true, content: [{ type: "text" as const, text: "extension failed" }],
			details: { swarmRedaction: { toolName: "swarm", callIds: ["control-1"] } } };
	} };
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true,
		customTools: [impostor], runtime: provider({ action: "externalArgument" }) });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.prompt("inspect");
	const history = f.sessionManager.getBranch();
	assert.ok(!history.some(e => e.type === "message" && e.swarmRedaction));
	for (const live of [true, false]) {
		if (!live) { f.internal.chatContainer.clear(); f.internal.renderSessionEntries(history); }
		assert.match(f.internal.chatContainer.render(160).join("\n"), /externalArgument/);
	}
});

test("only the matching failed control loses arguments across expansion, reload and branch changes", async t => {
	const root = mkdtempSync(join(tmpdir(), "swarm-error-"));
	const manager = SessionManager.create(root, join(root, "sessions"));
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, fixtureRoot: root, sessionManager: manager,
		runtime: provider({ action: "spawn", members: [{ ...member, name: "privateAssignment", brief: "privateBrief\0" }] }) });
	t.after(async () => { await f.release(); rmSync(root, { recursive: true, force: true }); });
	await f.mode.init();
	await f.session.startSwarm(new Scheduler());
	await f.session.prompt("inspect");
	const ui = f.internal;
	function check() {
		for (const width of [65, 120]) {
			const rows = ui.chatContainer.render(width).join("\n");
			assert.match(rows, /Invalid member brief/);
			assert.doesNotMatch(rows, /privateAssignment|privateBrief|blindGroup|\{\}/);
		}
	}
	check();
	ui.setToolsExpanded(true);
	check();
	await f.session.stopSwarm();
	const history = SessionManager.open(manager.getSessionFile()!, join(root, "sessions")).getBranch();
	const rebuild = () => { ui.chatContainer.clear(); ui.renderSessionEntries(history); };
	rebuild();
	check();
	ui.setToolsExpanded(false);
	check();
	const entry = history.find(e => e.type === "message" && e.swarmRedaction);
	assert.ok(entry?.type === "message" && entry.message.role === "toolResult" && entry.message.isError);
	assert.ok(!entry.swarmCallEntryId && entry.swarmRedaction);
	assert.doesNotMatch(JSON.stringify(entry.message), /swarmRedaction/);
	const original = entry.swarmRedaction;
	for (const bad of [{ assistantId: "another-branch" }, { callIds: ["another-call"] }, { toolName: "other" }]) {
		entry.swarmRedaction = { ...original, ...bad };
		rebuild();
		assert.match(ui.chatContainer.render(160).join("\n"), /privateAssignment/);
	}
});

test("aborted assistant-only native calls keep their undispatched error without exposing arguments", async t => {
	const runtime = alphaModelRuntime(() => {
		const msg = alphaMessage([{ type: "toolCall", id: "aborted", name: "swarm", arguments: { action: "privateAction" } }]);
		msg.stopReason = "aborted";
		return finalStream(msg);
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(new Scheduler());
	await f.session.prompt("abort");
	await f.session.stopSwarm();
	const history = f.sessionManager.getBranch();
	assert.ok(!history.some(e => e.type === "message" && e.message.role === "toolResult"));
	f.internal.chatContainer.clear();
	f.internal.renderSessionEntries(history);
	const rows = f.internal.chatContainer.render(160).join("\n");
	assert.match(rows, /not executed/);
	assert.doesNotMatch(rows, /privateAction/);
	assert.deepEqual(f.internal.chatContainer.children.find((item: any) => item.toolName === "swarm")?.args, {});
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

test("a cold grant keeps the worker identity and refuses retired or stale authority", async t => {
	let generation = 1;
	const runtime = provider({ action: "spawn", members: [{ ...member, visibility: "shared", blindGroup: undefined }] });
	const model = { ...ALPHA_MODEL, provider: "opencode" };
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	runtime.getCredentialGeneration = () => generation;
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.setModel(model);
	const scheduler = new Scheduler();
	await f.session.startSwarm(scheduler);
	await f.session.prompt("inspect");
	const old = scheduler.grants![0];
	const signal = new AbortController().signal;
	assert.equal((await old.requestAuth(signal)).headers?.["x-opencode-session"], old.workerId);
	assert.throws(() => old.renew(), /Unused/);
	await (await old.open()).dispose();
	const next = old.renew();
	assert.equal(next.workerId, old.workerId);
	assert.equal(next.model, old.model);
	runtime.getAuth = async () => ({ auth: { apiKey: "offline-fixture", headers: { "X-OpenCode-Client": "configured" } } });
	assert.deepEqual((await next.requestAuth(signal)).headers,
		{ "x-opencode-session": old.workerId, "X-OpenCode-Client": "configured" });
	assert.throws(() => old.renew(), /Retired/);
	assert.throws(() => old.recordUsage(1, alphaMessage().usage), /Retired/);
	await assert.rejects(old.requestAuth(signal), /Retired/);
	await (await next.open()).dispose();
	generation++;
	assert.throws(() => next.renew(), /configuration changed/);
});

test("Swarm accepts Copilot OAuth endpoints only for the configured account and original catalog route", async t => {
	const credentials = new InMemoryCredentialStore();
	const provider = "github-copilot";
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
	t.after(() => runtime.dispose());
	const f = await alphaSession();
	t.after(() => f.release());
	const host = { runtime, settings: f.session.settingsManager, extensions: () => f.session.extensionRunner };
	const signal = new AbortController().signal;
	const model = runtime.getModels(provider)[0];
	const request = (target = model) => prepareWorkerAuth(host, target, "member", signal, () => {});
	async function account(proxy: string, enterpriseUrl?: string) {
		await credentials.modify(provider, async () => ({ type: "oauth", refresh: "fixture", expires: Date.now() + 3600_000,
			access: proxy ? "fixture;proxy-ep=" + proxy + ";" : "fixture", enterpriseUrl }));
	}
	await account("proxy.individual.githubcopilot.com");
	assert.equal((await request()).baseUrl, undefined);
	await account("proxy.business.githubcopilot.com");
	assert.equal((await request()).baseUrl, "https://api.business.githubcopilot.com");
	assert.equal(await runtime.matchesCopilotEndpoint(model, "https://api.enterprise.githubcopilot.com",
		"fixture;proxy-ep=proxy.business.githubcopilot.com;", signal), false);
	await assert.rejects(request({ ...model, baseUrl: "https://custom.invalid" }), /authorized endpoint/);
	await account("proxy.enterprise.githubcopilot.com");
	assert.equal((await request()).baseUrl, "https://api.enterprise.githubcopilot.com");
	await account("", "https://org.example");
	assert.equal((await request()).baseUrl, "https://copilot-api.org.example");
	for (const proxy of ["proxy.business.githubcopilot.com.invalid", "proxy.enterprise.githubcopilot.com/path",
		"copilot-api.other.example"]) {
		await account(proxy, "https://org.example");
		await assert.rejects(request(), /authorized endpoint/);
	}
});

test("Swarm provider headers respect telemetry, explicit overrides and revocation inside a hook", async t => {
	const old = process.env.SP_TELEMETRY;
	t.after(() => { if (old === undefined) delete process.env.SP_TELEMETRY; else process.env.SP_TELEMETRY = old; });
	process.env.SP_TELEMETRY = "1";
	const runtime = alphaModelRuntime();
	let stale = false, revoke = false, later = 0;
	const f = await alphaSession({ runtime, extensions: [(pi: ExtensionAPI) => {
		pi.on("before_provider_headers", async (event, ctx) => {
			assert.equal(event.purpose, "swarm");
			event.headers["x-member"] = ctx.model!.provider;
			await nextTask();
			if (revoke) stale = true;
		});
		pi.on("before_provider_headers", () => { later++; });
	}] });
	t.after(() => f.release());
	await f.mode.init();
	const host = { runtime, settings: f.session.settingsManager, extensions: () => f.session.extensionRunner };
	const signal = new AbortController().signal;
	const request = (provider: string) => prepareWorkerAuth(host, { ...ALPHA_MODEL, provider }, "member", signal,
		() => { if (stale) throw Error("revoked"); });
	assert.equal((await request("openrouter")).headers?.["HTTP-Referer"], "https://pi.dev");
	assert.equal((await request("nvidia")).headers?.["X-BILLING-INVOKE-ORIGIN"], "Pi");
	assert.equal((await request("cloudflare-workers-ai")).headers?.["User-Agent"], "pi-coding-agent");
	const headers = Object.freeze({ "http-referer": null, "X-OpenRouter-Title": "configured" });
	runtime.getAuth = async () => ({ auth: { apiKey: "fixture", headers } });
	assert.deepEqual((await request("openrouter")).headers, { ...headers,
		"X-OpenRouter-Categories": "cli-agent", "x-member": "openrouter" });
	process.env.SP_TELEMETRY = "0";
	assert.deepEqual((await request("openrouter")).headers, { ...headers, "x-member": "openrouter" });
	revoke = true;
	await assert.rejects(request("openrouter"), /revoked/);
	assert.equal(later, 5);
});

test("Swarm endpoint projection keeps other provider env private and rejects unresolved or unrelated routes", async t => {
	const runtime = alphaModelRuntime();
	const f = await alphaSession({ runtime });
	t.after(() => f.release());
	const host = { runtime, settings: f.session.settingsManager, extensions: () => f.session.extensionRunner };
	const model = { ...ALPHA_MODEL, provider: "cloudflare-ai-gateway",
		baseUrl: "https://gateway.ai.cloudflare.com/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/openai" };
	const signal = new AbortController().signal;
	const request = () => prepareWorkerAuth(host, model, "member", signal, () => {});
	await assert.rejects(request(), /resolved Cloudflare/);
	const env = { CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_GATEWAY_ID: "edge", PRIVATE_FIXTURE: "never-forward" };
	runtime.getAuth = async () => ({ auth: { apiKey: "fixture" }, env });
	const grant = await request();
	assert.equal(grant.baseUrl, "https://gateway.ai.cloudflare.com/v1/account/edge/openai");
	assert.doesNotMatch(JSON.stringify(grant), /PRIVATE_FIXTURE|never-forward/);
	const azure = { ...ALPHA_MODEL, api: "openai-completions" as const, provider: "azure-openai-responses", baseUrl: "" };
	runtime.getAuth = async () => ({ auth: { apiKey: "fixture" }, env: { ...env,
		AZURE_OPENAI_BASE_URL: "https://example.openai.azure.com", AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "alpha-fixture=slot,other=unused" } });
	const prepareAzure = (baseUrl: string) => prepareWorkerAuth(host, { ...azure, baseUrl }, "member", signal, () => {});
	const resolved = await prepareAzure("");
	assert.equal(resolved.baseUrl, "https://example.openai.azure.com/openai/v1");
	assert.equal(resolved.azureDeploymentName, "slot");
	assert.doesNotMatch(JSON.stringify(resolved), /unused|never-forward/);
	await assert.rejects(prepareAzure("https://pinned.invalid"), /authorized endpoint/);
	runtime.getAuth = async () => ({ auth: { apiKey: "fixture", baseUrl: "https://other.invalid" }, env });
	await assert.rejects(request(), /authorized endpoint/);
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
		const scheduler = await f.session.startSwarm();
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

test("selector-created routes follow session concurrency and preserve explicit custom settings", t => {
	const root = mkdtempSync(join(tmpdir(), "swarm-selector-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const runtime = alphaModelRuntime(() => { throw Error("no model call"); });
	const select = () => modelSelection(root, ALPHA_MODEL, runtime, () => {});
	select().save(null);
	const saved = loadSwarmPool(root)!;
	for (const limit of [2, 8, 16]) assert.equal(bindPool(ALPHA_MODEL, [ALPHA_MODEL], saved, limit)[0].maxConcurrent, limit);
	saveSwarmPool(root, [{ ...saved[0], maxConcurrent: 1 }]);
	select().save(null);
	assert.equal(bindPool(ALPHA_MODEL, [ALPHA_MODEL], loadSwarmPool(root), 16)[0].maxConcurrent, 1);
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

test("Swarm coordinator accepts a CodeMode background shell and tracks the terminal result", { timeout: 25_000 }, async t => {
	const shell = process.platform === "win32" ? "powershell" : "bash";
	const input = { command: 'node -e "console.log(74321)"', cwd: ".", background: true, timeout: 360 };
	let step = 0;
	let receipt = "";
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.toolName === "codemode") receipt = JSON.stringify(last.content);
		if (step++) return finalStream(alphaMessage([{ type: "text", text: "done" }]));
		const code = `const r = await tools.${shell}(${JSON.stringify(input)}, {review:true}); text(r.content[0].text)`;
		const message = alphaMessage([{ type: "toolCall", id: "bg-code", name: "codemode", arguments: { code } }]);
		message.stopReason = "toolUse";
		return finalStream(message);
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	if (!f.session.getActiveToolNames().includes(shell)) f.session.setActiveToolsByName([...f.session.getActiveToolNames(), shell]);
	const team = await f.session.enableInteractiveSwarm();
	const release = await team.acquireTool("read", {}, false, "investigation");
	try {
		await f.session.prompt("start background shell");
		assert.match(receipt, /Background command accepted:/);
		assert.equal(team.epoch, 0);
		assert.equal(team.requestWait(), "waiting");
		assert.equal(team.unfinished, true);
		team.wake.pause();
		team.wake.raise("quiet", "1");
	} finally { release(); }
	const id = /Background command accepted: ([\w-]+)/.exec(receipt)![1];
	const tasks = f.session.resourceLoader.getExtensions().runtime.nativeTasks!.shell.tasks;
	await tasks.wait(id, 10000);
	await nextTask();
	await f.session.waitForIdle();
	assert.equal(step, 2, "a paused team must not start a model request on shell exit");
	const result = await f.session.agent.dispatchHostTool({ type: "toolCall", name: "tasks", id: "bg-wait",
		arguments: { action: "wait", id, timeoutMs: 10000 } });
	assert.match(JSON.stringify(result.content), /74321/);
	assert.equal((result.details as any).result.shellExecution.exitCode, 0);
	const reasons = team.wake.snapshot();
	assert.deepEqual(reasons.map(item => item.kind), ["quiet", "shell"]);
	const reason = reasons[1];
	assert.ok(reason.kind === "shell");
	assert.equal(reason.id, id);
	assert.equal(reason.taskId, team.summary().taskId);
	assert.equal(reason.branchId, tasks.get(id).branchId);
	assert.equal(reason.epoch, 0);
	assert.equal(reason.exitCode, 0);
	assert.equal(team.wake.hasActiveShells, false);
	team.wake.resume();
	await nextTask();
	await team.wake.drain();
	await f.session.waitForIdle();
	assert.equal(step, 3, "one request for the handoff and completion");
	assert.equal(team.wake.hasPending, false);
	const notes = f.sessionManager.getBranch().filter(e => e.type === "custom_message" &&
		(e.customType === "swarm-coordinator" || e.customType === "shell-task-completion"));
	assert.equal(notes.length, 1);
	assert.equal(notes[0].type === "custom_message" && notes[0].customType, "swarm-coordinator");
	assert.ok(JSON.stringify(notes[0]).includes(id));
	assert.equal(team.epoch, 1);
	team.enterParent("read", {})();
	await f.session.stopSwarm();
});

for (const changed of [false, true]) test("CodeMode edit waits for the coordinator background shell with no active workers, changed=" + changed, { timeout: 25000 }, async t => {
	const shell = process.platform === "win32" ? "powershell" : "bash";
	const update = changed ? "fs.writeFileSync('README.md','before with new changes');" : "";
	const command = `node -e "const fs=require('node:fs');const t=setInterval(()=>{if(fs.existsSync('release.flag')){clearInterval(t);${update}}},25)"`;
	const scripts = [
		'text((await tools.read({path:"README.md"})).content)',
		`text((await tools.${shell}(${JSON.stringify({ command, cwd: ".", background: true, timeout: 15 })})).content)`,
		'text((await tools.edit({path:"README.md",edits:[{oldText:"before",newText:"after"}]})).content)',
	];
	let step = 0;
	const replies: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		// A shell completion notification can follow the CodeMode result.
		for (let i = context.messages.length - 1; i >= 0; i--) {
			const message = context.messages[i];
			if (message.role === "toolResult" && message.toolName === "codemode") {
				replies.push(JSON.stringify(message.content));
				break;
			}
		}
		const code = scripts[step++];
		if (!code) return finalStream(alphaMessage([{ type: "text", text: "done" }]));
		const message = alphaMessage([{ type: "toolCall", id: "edit-step-" + step, name: "codemode", arguments: { code } }]);
		message.stopReason = "toolUse";
		return finalStream(message);
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	if (!f.session.getActiveToolNames().includes(shell)) f.session.setActiveToolsByName([...f.session.getActiveToolNames(), shell]);
	const path = join(f.root, "README.md");
	writeFileSync(path, "before");
	const team = await f.session.enableInteractiveSwarm();
	const waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait === "command") waiting.resolve(); };
	const attempt = f.session.prompt("Read README, start a background check and edit README.");
	try {
		await Promise.race([attempt, waiting.promise]);
		assert.match(replies[1], /Background command accepted:/);
		assert.equal(team.active(), 0);
		assert.equal(team.activity.toolWaitName, "edit", replies[2]);
		team.wake.raise("quiet", "1");
		assert.equal(readFileSync(path, "utf8"), "before");
	} finally {
		writeFileSync(join(f.root, "release.flag"), "go");
		await attempt;
	}
	assert.doesNotMatch(replies[2], /workspace is busy/);
	if (changed) assert.match(replies[2], /STALE|changed since|TARGET_CHANGED/);
	else assert.match(replies[2], /CODEMODE_OK/);
	assert.equal(readFileSync(path, "utf8"), changed ? "before with new changes" : "after");
	assert.equal(team.activity.toolWaitCount, 0);
	assert.equal(team.epoch, 2);
	assert.equal(step, 4, "completion joins the next request after the edit result");
	assert.equal(team.wake.hasPending, false);
	const branch = f.sessionManager.getBranch();
	// A separate coordination reminder can accompany a handoff in the same request.
	const notices = branch.filter(e => e.type === "custom_message" && (e.customType === "shell-task-completion" ||
		e.customType === "swarm-coordinator" && typeof e.content === "string" && e.content.includes('"reasons":')));
	assert.equal(notices.length, 1);
	const index = branch.indexOf(notices[0]);
	const prior = branch[index - 1];
	assert.ok(prior.type === "message" && prior.message.role === "toolResult" && prior.message.toolCallId === "edit-step-3");
	const note = notices[0];
	assert.ok(note.type === "custom_message" && note.customType === "swarm-coordinator" && typeof note.content === "string");
	assert.match(note.content, /"kind":"quiet"/);
	assert.match(note.content, /"kind":"shell"/);
});

test("Swarm background shell owns its lease past admission, cancels waiters and drains before stop", { timeout: 20000 }, async t => {
	const runtime = alphaModelRuntime(() => finalStream(alphaMessage([{ type: "text", text: "done" }])));
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const team = await f.session.startSwarm();
	const owner = f.session.resourceLoader.getExtensions().runtime.nativeTasks!.shell;
	const launch = async (id: string, command: string) => {
		const receipt = await f.session.agent.dispatchHostTool({ type: "toolCall", id, name: "bash",
			arguments: { command, cwd: ".", background: true, timeout: 15 } });
		assert.equal(receipt.isError, false, JSON.stringify(receipt.content));
		return (receipt.details as any).backgroundTask.id as string;
	};
	const hold = await launch("hold", 'node -e "setInterval(()=>{}, 1000)"');
	assert.equal(owner.tasks.get(hold).state, "running");
	assert.throws(() => team.enterParent("read", {}), /busy/);
	assert.equal(team.evidence(0), "stale");
	const queued = await launch("queued", "echo should-not-run");
	assert.equal(owner.tasks.get(queued).state, "queued");
	owner.tasks.cancel(queued);
	assert.equal((await owner.tasks.wait(queued, 3000)).state, "cancelled");
	assert.equal(owner.tasks.get(queued).startedAt, undefined);
	assert.throws(() => team.enterParent("read", {}), /busy/);
	await f.session.waitForIdle();
	const next = await launch("cancel-on-stop", "echo not-started");
	await f.session.stopSwarm();
	for (const id of [hold, next]) assert.equal((await owner.tasks.wait(id, 5000)).state, "cancelled");
	assert.equal(owner.tasks.get(next).startedAt, undefined);
	assert.equal(owner.scheduler.outstanding, 0);
	assert.equal(team.epoch, 1);
	const fresh = await f.session.startSwarm();
	const failed = await launch("failed", "exit 7");
	const terminal = await owner.tasks.wait(failed, 5000);
	await f.session.waitForIdle();
	assert.equal(terminal.shellExecution?.exitCode, 7);
	assert.equal(fresh.epoch, 1);
	fresh.enterParent("read", {})();
	await f.session.stopSwarm();
});

for (const diagnostic of [undefined, "Owned process group still exists after cleanup deadline."]) test(
	`unconfirmed background shell cleanup retires the team and pauses later tasks (${diagnostic ? "POSIX" : "no diagnostic"})`, async t => {
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true });
	t.after(async () => {
		// Release the simulated fault only for fixture disposal, after checking the drain error.
		(f.session as any)._unconfirmedSwarmShell = false;
		const shell = f.session.resourceLoader.getExtensions().runtime.nativeTasks!.shell;
		(shell as any).processCleanupFailure = undefined;
		(shell as any).cleanupBlocked = false;
		await f.release();
	});
	await f.mode.init();
	const team = await f.session.startSwarm();
	const owner = f.session.resourceLoader.getExtensions().runtime.nativeTasks!.shell;
	const finish = new Pending<void>(), started = new Pending<void>();
	const operations = registerLocalShellBackend<BashOperations>({ async exec(_command, _cwd, options) {
		assert.ok(options.managedBackground);
		started.resolve();
		await finish.promise;
		return { exitCode: 0, processCleanup: "unconfirmed", observationError: diagnostic };
	} });
	const tool = createBashTool(f.root, { operations });
	(f.session as any)._wrapSwarmWorkspace(tool);
	const input = { command: "node fixture.js", cwd: ".", background: true };
	attachBackgroundShellLaunch(input, owner.createLaunch("bash", "unsafe", input.command, f.root, f.session.extensionRunner.createContext(), () => {}));
	const receipt = await tool.execute("unsafe", input);
	const id = receipt.details!.backgroundTask!.id;
	await started.promise;
	const after = team.acquireTool("read", {}, false, "investigation");
	assert.ok(after instanceof Promise);
	finish.resolve();
	await assert.rejects(after, /closed/);
	const terminal = await owner.tasks.wait(id, 3000);
	assert.match(terminal.result!, diagnostic ? /Owned process group/ : /CLEANUP_UNCONFIRMED/);
	assert.equal(terminal.state, "failed");
	assert.equal(owner.scheduler.outstanding, 0);
	await f.session.stopSwarm();
	await assert.rejects(f.session.startSwarm(), /idle|cleanup/i);
	const next = await f.session.agent.dispatchHostTool({ type: "toolCall", id: "after-stop", name: "bash",
		arguments: { command: "echo must-not-start", cwd: ".", background: true } });
	assert.equal(next.isError, true, JSON.stringify(next.content));
	assert.match(JSON.stringify(next.content), /cleanup failed/);
	assert.equal(owner.scheduler.outstanding, 0);
	await assert.rejects(owner.drainExecution(), /CLEANUP_UNCONFIRMED/);
});

test("Swarm foreground tools own the process family without requiring a timeout or allowing transfer", async t => {
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true });
	t.after(async () => {
		(f.session as any)._unconfirmedSwarmShell = false;
		await f.release();
	});
	await f.mode.init();
	const team = await f.session.startSwarm();
	let unconfirmed = false;
	const managed: boolean[] = [];
	const operations = registerLocalShellBackend<BashOperations>({ async exec(_cmd, _cwd, options) {
		managed.push(!!options.managedBackground);
		assert.equal(options.foreground, undefined);
		assert.throws(() => team.enterParent("read", {})(), /busy/);
		return { exitCode: 0, processCleanup: unconfirmed ? "unconfirmed" : "complete" };
	} });
	const shell = createBashTool(f.root, { operations });
	(f.session as any)._wrapSwarmWorkspace(shell);
	await shell.execute("first", { command: "npm test" });
	assert.deepEqual(managed, [true]);
	team.enterParent("read", {})();
	unconfirmed = true;
	await assert.rejects(shell.execute("second", { command: "npm test", timeout: 1 }), /CLEANUP_UNCONFIRMED/);
	assert.deepEqual(managed, [true, true]);
	assert.throws(() => team.enterParent("read", {})(), /team closed.*Stop dispatching/);
	await f.session.stopSwarm();
	await assert.rejects(f.session.startSwarm(), /idle|cleanup/i);
});

test("a direct command admitted before Swarm must settle before the team can start", async t => {
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const started = new Pending<void>(), finish = new Pending<void>();
	const command = f.session.executeBash("echo fixture", undefined, { operations: { async exec() {
		started.resolve();
		await finish.promise;
		return { exitCode: 0, processCleanup: "complete" };
	} } });
	try {
		await Promise.race([started.promise, command]);
		await assert.rejects(f.session.startSwarm(), /idle/);
	} finally { finish.resolve(); await command; }
	await f.session.startSwarm();
	await f.session.stopSwarm();
});

for (const permissionMode of ["host-write", "sandbox-write"] as const) {
	test("interactive shell observes Swarm readers and invalidates evidence in " + permissionMode, async t => {
		const f = await alphaSession({ settings, permissionMode, mediaReader: true });
		t.after(() => f.release());
		await f.mode.init();
		const team = await f.session.startSwarm();
		let calls = 0;
		const command = "npm test";
		const options = permissionMode === "host-write" ? { operations: { async exec() {
			calls++;
			assert.equal(team.evidence(0), "stale");
			return { exitCode: 0, processCleanup: "complete" as const };
		} } } : undefined;
		if (!options) t.mock.method((f.session as any)._workspaceSandbox.backend, "invoke", async () => {
			calls++;
			assert.equal(team.evidence(0), "stale");
			return { ok: true, text: "fixture", execution: { exitCode: 0, stdout: "fixture", stderr: "", closed: true, timedOut: false } };
		});
		const release = team.enterParent("read", {});
		try {
			await assert.rejects(f.session.executeShellCommand(command, undefined, options), /workspace is busy/);
			assert.equal(calls, 0);
			assert.equal(team.epoch, 0);
		} finally { release(); }
		await f.session.executeShellCommand(command, undefined, options);
		assert.equal(calls, 1);
		assert.equal(team.epoch, 1);
		assert.equal(team.evidence(0), "stale");
		await f.session.stopSwarm();
	});
}

test("unconfirmed sandbox cleanup retires the team before releasing a direct command and prevents restart", async t => {
	const f = await alphaSession({ settings, permissionMode: "sandbox-write", mediaReader: true });
	const sandbox = (f.session as any)._workspaceSandbox, runner = sandbox.backend.runner;
	t.after(async () => { runner.cleanupFailure = undefined; await f.release(); });
	await f.mode.init();
	const team = await f.session.startSwarm();
	let failed = false;
	t.mock.method(sandbox.backend, "invoke", async () => {
		if (!failed) {
			failed = true;
			throw Error("ordinary command failure");
		}
		runner.cleanupFailure = "fixture cleanup failure";
		throw Error(runner.cleanupFailure);
	});
	await assert.rejects(f.session.executeShellCommand("Write-Output first"), /ordinary command failure/);
	team.enterParent("read", {})();
	await assert.rejects(f.session.executeShellCommand("Write-Output second"), /fixture cleanup failure/);
	assert.throws(() => team.enterParent("read", {})(), /team closed.*Stop dispatching/);
	await f.session.stopSwarm();
	await assert.rejects(f.session.startSwarm(), /cleanup|idle/i);
	await assert.rejects(sandbox.drain(), /fixture cleanup failure/);
});

test("credential changes during authorization retire the worker before dispatch", { timeout: 30_000 }, async t => {
	const rotation = new AbortController();
	const model = { ...ALPHA_MODEL, api: "openai-completions" as const, id: "worker", provider: "openai",
		baseUrl: "http://127.0.0.1:1/v1" };
	const runtime = provider({ action: "spawn", members: [{ ...member, route: "second" }] });
	const parentAuth = runtime.getAuth.bind(runtime);
	let authorizations = 0, cancelled = false;
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	runtime.credentialSignal = () => rotation.signal;
	runtime.getAuth = async (value: any, options: any) => {
		if (value !== model) return parentAuth(value, options);
		authorizations++;
		await nextTask();
		rotation.abort();
		cancelled = options.signal.aborted;
		return { source: "api_key", auth: { apiKey: "stale-fixture" } };
	};
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "second", identity: modelIdentity(model), allowedUses: ["observer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const team = await f.session.startSwarm();
	await f.session.prompt("inspect");
	await team.waitForIdle();
	assert.equal(authorizations, 1);
	assert.ok(cancelled);
	assert.equal(team.reveal("first")[0].exit, "failed");
	assert.equal(team.resident + team.active(), 0);
	assert.equal(f.sessionManager.getBranch().filter(e => e.type === "usage").length, 0);
	assert.doesNotMatch(JSON.stringify(f.sessionManager.getBranch()), /stale-fixture/);
	await f.session.stopSwarm();
});

test("investigation-only routes cannot invoke host shells directly or through CodeMode", async t => {
	const f = await alphaSession({ settings, permissionMode: "host-restricted", mediaReader: true,
		runtime: provider({ action: "spawn", members: [member] }) });
	t.after(() => f.release());
	writeFileSync(join(f.root, "proof.txt"), "visible evidence");
	saveSwarmPool(join(f.root, "agent"), [{ id: "primary", identity: modelIdentity(ALPHA_MODEL), allowedUses: ["observer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const scheduler = new Scheduler();
	await f.session.startSwarm(scheduler);
	await f.session.prompt("inspect");
	const grant = scheduler.grants![0];
	const channel = await grant.open();
	const worker = new SwarmWorkspace(channel, grant);
	t.after(() => worker.dispose());
	assert.equal(channel.profile.writable, false);
	for (const name of ["bash", "powershell", "write"]) {
		assert.ok(!worker.descriptors.some(tool => tool.name === name), name);
		assert.throws(() => worker.execute(name, {}), /outside the delegated profile/);
	}
	const result = await worker.execute("codemode", { code:
		'text(["bash" in tools, "powershell" in tools, "write" in tools]); text((await tools.read({ path: "proof.txt" })).content[0].text)' });
	assert.equal(result.isError, false);
	assert.match(JSON.stringify(result.content), /false,\s*false,\s*false[\s\S]*visible evidence/);
	await f.session.stopSwarm();
});

test("full host implementers inherit shell access for compound CodeMode writes and cleanup", { timeout: 20_000 }, async t => {
	const writer = { ...member, name: "writer", capability: "implementer", visibility: "shared", blindGroup: undefined };
	const f = await alphaSession({ settings: { ...settings, executionPermissions: { approval: "never" } }, permissionMode: "host-write",
		mediaReader: true, runtime: provider({ action: "spawn", members: [writer] }) });
	t.after(() => f.release());
	await f.mode.init();
	const scheduler = new Scheduler();
	await f.session.startSwarm(scheduler);
	await f.session.prompt("write");
	const grant = scheduler.grants![0];
	const worker = new SwarmWorkspace(await grant.open(), grant);
	t.after(() => worker.dispose());
	const setup = "mkdir -p output; cd output; cat > check.txt <<'EOF'\nfixture\nEOF";
	const cleanup = "cd output; rm -f check.txt; cat > README.md <<'EOF'\n# Example\nEOF";
	const created = await worker.execute("bash", { command: setup });
	assert.equal(created.isError, false, JSON.stringify(created.content));
	assert.equal(readFileSync(join(f.root, "output", "check.txt"), "utf8"), "fixture\n");
	const written = await worker.execute("codemode", { code: `text(await tools.bash({command:${JSON.stringify(cleanup)}}))` });
	assert.equal(written.isError, false, JSON.stringify(written.content));
	assert.equal(readFileSync(join(f.root, "output", "README.md"), "utf8"), "# Example\n");
	assert.throws(() => readFileSync(join(f.root, "output", "check.txt")), { code: "ENOENT" });
	await f.session.stopSwarm();
});

test("Swarm batch overlaps only host reads, fences writes and cancels every remaining sibling", { timeout: 20000 }, async t => {
	const writer = { ...member, name: "writer", capability: "implementer", visibility: "shared", blindGroup: undefined };
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true,
		runtime: provider({ action: "spawn", members: [writer] }) });
	t.after(() => f.release());
	for (let i = 0; i < 5; i++) writeFileSync(join(f.root, i + ".txt"), "input" + i);
	await f.mode.init();
	const scheduler = new Scheduler();
	await f.session.startSwarm(scheduler);
	await f.session.prompt("inspect");
	const grant = scheduler.grants![0], owner = await grant.open(), worker = new SwarmWorkspace(owner, grant);
	t.after(() => worker.dispose());
	const tools = (f.session as any)._toolRegistry;
	const read: AgentTool = tools.get("read"), write: AgentTool = tools.get("write");
	const originalRead = read.execute, originalWrite = write.execute;
	let active = 0, peak = 0, starts = 0, aborted = 0, cancel = false;
	const order: string[] = [];
	const full = new Pending<void>(), replaced = new Pending<void>();
	t.mock.method(read, "execute", async (...args: Parameters<AgentTool["execute"]>) => {
		const index = ++starts;
		peak = Math.max(peak, ++active);
		try {
			if (active === MAX_NESTED_READ_CONCURRENCY) full.resolve();
			await full.promise;
			if (cancel && index > 1) {
				if (index === 5) replaced.resolve();
				await once(args[2]!, "abort");
				aborted++;
			}
			return await originalRead(...args);
		} finally { order.push("read"); active--; }
	});
	t.mock.method(write, "execute", async (...args: Parameters<AgentTool["execute"]>) => {
		assert.equal(active, 0);
		const result = await originalWrite(...args);
		order.push("write");
		return result;
	});
	const reads = 'Array.from({length:5}, (_,i) => ({tool:"read",args:{path:i+".txt"}}))';
	const result = await worker.execute("codemode", { code:
		'const b = await batch([...' + reads + ',{tool:"write",args:{path:"out.txt",content:"output"}},{tool:"read",args:{path:"0.txt"}}]);text(b.summary)' });
	assert.equal(result.isError, false, JSON.stringify(result.content));
	assert.equal(readFileSync(join(f.root, "out.txt"), "utf8"), "output");
	assert.equal(peak, MAX_NESTED_READ_CONCURRENCY);
	assert.deepEqual(order, ["read", "read", "read", "read", "read", "write", "read"]);
	cancel = true;
	starts = 0;
	const pending = worker.execute("codemode", { code: "await batch(" + reads + ")" });
	await replaced.promise;
	assert.equal(active, MAX_NESTED_READ_CONCURRENCY);
	assert.throws(() => owner.execute("read", { path: "0.txt" }), /busy/);
	assert.throws(() => worker.execute("bash", { command: "echo refused" }), /busy/);
	worker.cancelRequest();
	assert.equal((await pending).isError, true);
	assert.equal(aborted, MAX_NESTED_READ_CONCURRENCY);
	assert.equal(active, 0);
	assert.equal((owner as any).requests.size, 0);
	assert.equal((worker as any).childSignal, undefined);
	cancel = false;
	assert.equal((await worker.execute("read", { path: "0.txt" })).isError, false);
	await f.session.stopSwarm();
});

test("investigation scripts honor deny rules, private stores, cancellation and revocation", async t => {
	const f = await alphaSession({ settings: { ...settings, executionPermissions: { rules: [
		{ tool: "bash", decision: "deny" }, { tool: "*", decision: "allow" },
	] } }, permissionMode: "host-write", mediaReader: true,
		runtime: provider({ action: "spawn", members: [member, { ...member, name: "other" }] }) });
	t.after(() => f.release());
	await f.mode.init();
	const scheduler = new Scheduler();
	await f.session.startSwarm(scheduler);
	await f.session.prompt("inspect");
	const [a, b] = scheduler.grants!;
	const first = new SwarmWorkspace(await a.open(), a), second = new SwarmWorkspace(await b.open(), b);
	t.after(async () => { await first.dispose(); await second.dispose(); });
	const command = "echo forbidden";
	const denied = await first.execute("bash", { command });
	assert.equal(denied.isError, true);
	const nested = await first.execute("codemode", { code: 'text(await tools.bash({command:"echo forbidden"}))' });
	assert.equal(nested.isError, true);
	assert.match(JSON.stringify(nested.content), /POLICY_BLOCKED/);
	const success = await first.execute("codemode", { code: 'store("id", "private-first"); text("ok")' });
	assert.equal(success.isError, false);
	const other = await second.execute("codemode", { code: 'text(load("id") ?? "isolated")' });
	assert.match(JSON.stringify(other.content), /isolated/);
	const cancelled = first.execute("codemode", { code: "while(true){}" });
	first.cancelRequest();
	assert.equal((await cancelled).isError, true);
	const resumed = await first.execute("codemode", { code: 'text(load("id"))' });
	assert.match(JSON.stringify(resumed.content), /private-first/);
	await f.session.stopSwarm();
	assert.throws(() => first.execute("codemode", { code: "text(1)" }));
});

test("compiled observer uses the parent search scope, foreground shell and isolated CodeMode on a single long line", { timeout: 30_000 }, async t => {
	const requests: any[] = [];
	const oldPath = process.env.PATH;
	process.env.PATH = dirname(rgPath) + delimiter + (oldPath ?? "");
	t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
	const command = "node -p \"require('./story.json').entry.value\"";
	const script = `const [a,b] = await Promise.all([tools.grep({pattern:"anchor",path:"story.json"}),tools.ls({})]);
		text([a.content[0].text.includes("final-anchor"),b.content[0].text.includes("story.json")]);
		const shell = await tools.bash({command:${JSON.stringify(command)}});
		store("private",shell.content[0].text.trim()); text("via-script:"+load("private"));`;
	const steps = [
		["grep", { pattern: "anchor", path: "story.json" }],
		["bash", { command }],
		["codemode", { code: script }],
		["codemode", { code: 'text([load("private"), "write" in tools, "swarm" in tools, "board_post" in tools])' }],
	];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const index = requests.push(JSON.parse(body)) - 1;
		const step = steps[index];
		const delta = step ? { tool_calls: [{ index: 0, id: "i" + index, type: "function",
			function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { content: "inspection complete" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "turn-" + index, choices: [{ index: 0, delta,
			finish_reason: step ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, api: "openai-completions" as const, id: "worker", provider: "openai",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const runtime = provider({ action: "spawn", members: [{ ...member, route: "inspector", visibility: "shared", blindGroup: undefined }] });
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	const source = JSON.stringify({ index: "first-anchor", pad: "語😀".repeat(68000), entry: { name: "final-anchor", value: 7182 } });
	writeFileSync(join(f.root, "story.json"), source);
	saveSwarmPool(join(f.root, "agent"), [{ id: "inspector", identity: modelIdentity(model), allowedUses: ["observer", "implementer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const team = await f.session.startSwarm();
	await f.session.prompt("inspect");
	await team.waitForIdle();
	assert.equal(requests.length, 5, JSON.stringify(team.status(member.name)));
	const names = new Set(requests[0].tools.map((item: any) => item.function.name));
	for (const name of ["read", "grep", "find", "ast_search", "ls", "bash", "codemode"]) assert.ok(names.has(name), name);
	assert.ok(!names.has("write") && !names.has("subagent"));
	assert.match(JSON.stringify(requests[0].messages), /Investigate read-only/);
	assert.match(JSON.stringify(requests[0].messages), /Session mode: host-write.*outside the project.*skipped read/);
	assert.match(requests[1].messages.at(-1).content, /first-anchor.*final-anchor/);
	assert.match(requests[2].messages.at(-1).content, /7182/);
	assert.match(requests[3].messages.at(-1).content, /true,\s*true[\s\S]*via-script:7182/);
	assert.match(requests[4].messages.at(-1).content, /7182[\s\S]*false,\s*false,\s*false/);
	assert.equal(team.outcome(member.name)?.text, "inspection complete");
	assert.equal(team.resident, 0);
	assert.equal(readFileSync(join(f.root, "story.json"), "utf8"), source);
	assert.doesNotMatch(JSON.stringify(f.sessionManager.getBranch()), /via-script:7182/);
	await f.session.stopSwarm();
});

test("native team reauthorizes every model request, executes in the parent and reuses a sleeping member", { timeout: 30_000 }, async t => {
	const requests: any[] = [], auth: string[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		auth.push(req.headers.authorization ?? "");
		requests.push(JSON.parse(body));
		const index = requests.length;
		const tool = index === 1 ? ["read", { path: "proof.txt" }] :
			index === 2 ? ["board_post", { kind: "note", text: "proof seen", to: "coordinator", wait: true }] :
			index === 4 ? ["board_read", {}] :
			index === 5 ? ["write", { path: "result.txt", content: "recorded" }] :
			index === 6 ? ["bash", { command: "echo owned-family" }] : undefined;
		const delta = tool ? { tool_calls: [{ index: 0, id: "call-" + index, type: "function",
			function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : { content: "worker evidence" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "turn-" + index, choices: [{ index: 0, delta,
			finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 17, completion_tokens: 5, total_tokens: 22 } }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, api: "openai-completions" as const, id: "worker", provider: "openai",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const runtime = provider({ action: "spawn", members: [{ ...member, capability: "implementer", route: "second",
		visibility: "shared", blindGroup: undefined }] });
	const parentAuth = runtime.getAuth.bind(runtime);
	const rotation = new AbortController();
	let count = 0;
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	runtime.credentialSignal = () => rotation.signal;
	runtime.getAuth = async (value: any, options: any) => value === model
		? { source: "api_key", auth: { apiKey: "offline-request-" + ++count } }
		: parentAuth(value, options);
	const f = await alphaSession({ settings, permissionMode: "host-write", mediaReader: true, runtime });
	t.after(() => f.release());
	writeFileSync(join(f.root, "proof.txt"), "verified in parent");
	saveSwarmPool(join(f.root, "agent"), [{ id: "second", identity: modelIdentity(model), allowedUses: ["implementer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const team = await f.session.startSwarm();
	await f.session.prompt("inspect");
	await team.waitForIdle();
	assert.equal(team.size, 0);
	assert.equal(team.summary().waiting, 1);
	assert.equal(team.status(member.name).reason, "normal");
	assert.equal(team.resident, 1);
	assert.equal(team.active(), 0);
	assert.match(JSON.stringify(requests[1].messages.at(-1)), /verified in parent/);
	assert.match(team.read(), /proof seen/);
	const before = windowsShellJobDiagnostics();
	team.post({ kind: "work", to: member.name, text: "follow up" });
	await team.waitForIdle();
	assert.equal(team.resident, 0);
	assert.equal(team.outcome(member.name)?.text, "worker evidence");
	assert.match(JSON.stringify(requests[4].messages.at(-1)), /follow up/);
	assert.match(JSON.stringify(requests[4].messages), /verified in parent/);
	assert.equal(count, 7);
	assert.match(requests[6].messages.at(-1).content, /owned-family/);
	if (process.platform === "win32") {
		const after = windowsShellJobDiagnostics();
		assert.ok(after.created > before.created && after.cleanupChecks > before.cleanupChecks);
		assert.equal(after.handles, before.handles);
		assert.equal(after.processHandles, before.processHandles);
	}
	assert.match(JSON.stringify(requests[5].messages.at(-1)), /write: 1 succeeded/);
	assert.equal(readFileSync(join(f.root, "result.txt"), "utf8"), "recorded");
	assert.equal(team.epoch, 2);
	assert.deepEqual(auth, Array.from({ length: count }, (_, i) => "Bearer offline-request-" + (i + 1)));
	const entries = f.sessionManager.getBranch();
	const usage = entries.filter(e => e.type === "usage");
	assert.equal(usage.length, count);
	assert.ok(usage.every(e => e.workerId === team.outcome(member.name)?.workerId && e.usage.totalTokens === 22));
	assert.doesNotMatch(JSON.stringify(entries), /offline-request-|worker evidence|proof seen/);
	assert.doesNotMatch(f.internal.chatContainer.render(120).join("\n"), /worker evidence|proof seen|render-audit/);
	await f.session.stopSwarm();
	assert.equal(team.size, 0);
});
