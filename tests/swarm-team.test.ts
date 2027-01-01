import assert from "node:assert/strict";
import test from "node:test";
import { linkSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";
import { setImmediate as tick } from "node:timers/promises";
import type { WorkerGrant } from "../packages/coding-agent/src/core/swarm/host.ts";
import type { Member } from "../packages/coding-agent/src/core/swarm/backend.ts";
import { SwarmTeam } from "../packages/coding-agent/src/core/swarm/team.ts";
import { Board, PAGE_CONTENT_BYTES } from "../packages/coding-agent/src/core/swarm/board.ts";
import { conclusion, excerpt, reportPage, revealPage } from "../packages/coding-agent/src/core/swarm/reports.ts";
import { REPORT_BYTES } from "../packages/coding-agent/src/core/swarm/protocol.ts";
import { WakeGate, type Deliver, type Wake } from "../packages/coding-agent/src/core/swarm/wake.ts";
import { HARD_MAX_TASKS } from "../packages/coding-agent/src/core/tasks/assignment-limits.ts";
import { SubagentTasks } from "../packages/coding-agent/src/core/tasks/tasks.ts";
import { sendShellCompletion } from "../packages/coding-agent/src/core/tasks/managed-tasks.ts";
import { RssWindow } from "../packages/coding-agent/src/core/swarm/observations.ts";
import { observation, requestFor, type VerificationChannel } from "../packages/coding-agent/src/core/swarm/verification.ts";
import { BOARD_BYTES, BOARD_RECORDS, IDLE_WORKER_MS, PAGE_BYTES, Pending, POST_BYTES, REPAIR_PAUSED, STALLED_WORK, VERIFICATION_RECEIPTS,
	BoardRejection, boardRejectionCode, boardRejectionMessage, type Result } from "../packages/coding-agent/src/core/swarm/protocol.ts";

function member(name: string, blindGroup?: string, write = false): Member {
	return { name, workerId: ("id-" + name) as Member["workerId"], visibility: blindGroup ? "blind" : "shared", blindGroup,
		capability: write ? "implementer" : "observer", brief: "read", charter: "review", scope: "file",
		route: "route", thinkingLevel: "off", tools: [], commands: "none", deliverable: "report", stopCondition: "done" };
}
const FIXTURE_CONCURRENCY = 4;
function fixture(maxConcurrent = FIXTURE_CONCURRENCY, route = 16, deliver?: Deliver, workers?: WeakRef<object>[]) {
	const starts: Member[] = [];
	const events: string[] = [], prompts: string[] = [], jobs = new Map<string, Pending<Result>>(), drains = new Map<string, Pending<void>>();
	const team = new SwarmTeam({ maxConcurrent, maxTasks: 16 }, deliver, (_grant, info) => {
		const name = info.name;
		starts.push(info);
		const backend = {
			async start() { events.push("start " + name); },
			submit(prompt: string) {
				prompts.push(prompt);
				events.push("turn " + name);
				const job = new Pending<Result>();
				jobs.set(name, job);
				return job.promise;
			},
			cancel() { events.push("cancel " + name); jobs.get(name)?.reject(Error("cancelled")); },
			async close() { events.push("close " + name); await drains.get(name)?.promise; },
		};
		workers?.push(new WeakRef(backend));
		return backend;
	});
	const signal = new AbortController().signal;
	function accept(...members: Member[]) {
		const grants = members.map(m => ({ workerId: m.workerId, model: { api: "openai-completions", provider: "fixture", id: "worker" }, signal,
			renew() { events.push("renew " + m.name); return this; },
			maxConcurrent: route, assertCurrent: () => team.assertLease(m.workerId) })) as unknown as WorkerGrant[];
		team.accept({ members, signal, teamId: "one", generation: 1, bindings: [],
			root: { canonical: "fixture", device: 1n, inode: 1n } }, grants);
	}
	function finish(name: string, result: Result = { status: "done", text: name }) { jobs.get(name)!.resolve(result); }
	return { events, team, accept, finish, drains, prompts, starts };
}

const exhausted = { status: "blocked", text: "unfinished observation", cold: true, contextLimit: true } as const;

test("parallel follow-ups admit all or none, renew sleeping authors together and fence review", async t => {
	const { team, accept, finish, events } = fixture();
	t.after(() => team.drain());
	team.selectTask("build release");
	const authors = ["weather", "street", "night"];
	accept(...authors.map(name => member(name, undefined, true)), { ...member("review"), capability: "verifier" });
	await tick();
	const ready = { status: "waiting", text: "ready", cold: true } as const;
	for (const name of authors) finish(name, ready);
	await tick();
	finish("review", ready);
	await team.waitForIdle();
	const assignments = ["review", ...authors].map(name => ({ name, text: "check " + name }));
	assert.equal(team.status("weather").state, "hibernated");
	for (const invalid of [{ name: "unknown", text: "test" }, { name: "night", text: " " },
		{ name: "street", text: "different" }, { name: "night", text: "雨".repeat(POST_BYTES) }]) {
		assert.throws(() => team.postBatch([...assignments.slice(0, -1), invalid]));
		assert.equal(team.queued, 0);
	}
	for (let wave = 2; wave <= 4; wave++) {
		team.postBatch(assignments);
		assert.throws(() => team.postBatch(assignments), /available/);
		await tick();
		assert.equal(team.active(), 3);
		assert.equal(team.status("review").queueReason, "dependency");
		for (const name of authors) {
			const id = "id-" + name;
			const page = JSON.parse(team.board(id, { op: "read" }));
			assert.deepEqual(page.messages.map((m: { text: string }) => m.text), ["check " + name]);
			team.board(id, { op: "read", cursor: page.cursor });
			finish(name, ready);
		}
		await tick();
		assert.equal(team.status("review").state, "working");
		finish("review", ready);
		await team.waitForIdle();
		assert.equal(events.filter(e => e.startsWith("renew ")).length, 4 * (wave - 1));
	}
	assert.equal(team.summary().failed, 0);

	team.selectTask("build the next release");
	team.postBatch([assignments[0], assignments[1]]);
	await tick();
	finish("weather", { status: "blocked", interrupted: true, text: "Interrupted release" });
	await team.waitForIdle();
	assert.equal(team.status("review").state, "killed");
	assert.equal(team.status("review").review?.state, "pending");
	assert.deepEqual(JSON.parse(team.coordinationContext()).skippedReviews, [{ name: "review", author: "weather", state: "pending" }]);
	accept({ ...member("early"), capability: "verifier" });
	await tick();
	finish("early");
	await team.waitForIdle();
	team.readReport("early");
	team.kill("weather");
	await team.waitForIdle();
	assert.throws(() => team.recordReview("id-review", "id-early", "Before stop"), /after handoff/);
	accept({ ...member("fresh"), capability: "verifier" });
	await tick();
	finish("fresh");
	await team.waitForIdle();
	const report = JSON.parse(team.readReport("fresh"));
	assert.equal(team.recordReview("id-review", report.workerId, "Checked release after stop").state, "reviewed");

	accept(member("old", undefined, true), { ...member("late"), capability: "verifier" });
	await tick();
	team.selectTask("build a third release");
	team.post({ kind: "work", to: "late", text: "also inspect the third release" });
	finish("old", { status: "failed" });
	await team.waitForIdle();
	assert.equal(team.status("late").skippedFor, "old");
	assert.equal(team.status("late").review, undefined);
	assert.equal(JSON.parse(team.coordinationContext()).skippedReviews, undefined);
});

test("batch rejection identifies unavailable shared members without disclosing private targets or delivering partial work", async t => {
	const { team, accept, finish, events } = fixture(6);
	t.after(() => team.drain());
	accept(member("done1"), member("done2"), member("idle"), member("cold"), member("hidden", "sealed"), member("live"));
	await tick();
	finish("done1"); finish("done2"); finish("hidden", { status: "failed" });
	finish("idle", { status: "waiting", text: "ready" });
	finish("cold", { status: "waiting", text: "ready", cold: true });
	await tick();
	const assignments = ["DONE1", "idle", "done2", "cold", "live", "hidden", "missing\nprivate"].map(name => ({ name, text: "private task" }));
	const before = team.revision;
	assert.throws(() => team.postBatch(assignments), (error: Error) => {
		assert.match(error.message, /done1.*completed.*done2.*completed.*live.*working/);
		assert.match(error.message, /#6 unavailable.*#7 unavailable/);
		assert.doesNotMatch(error.message, /hidden|sealed|failed|missing|private|idle|cold/);
		return true;
	});
	assert.throws(() => team.postBatch([assignments[1], { name: "IDLE", text: "test" }]), /duplicate.*idle/i);
	assert.throws(() => team.postBatch(Array(256).fill(assignments[0])), (error: Error) => {
		assert.ok(error.message.length < 1300);
		assert.match(error.message, /more/);
		return true;
	});
	assert.equal(team.revision, before);
	assert.equal(team.queued, 0);
	assert.equal(team.status("cold").state, "hibernated");
	assert.equal(events.includes("renew cold"), false);
	finish("live");
	await team.waitForIdle();
	team.postBatch([{ name: "idle", text: "corrected" }, { name: "cold", text: "corrected" }]);
	await tick();
	for (const name of ["idle", "cold"]) {
		const page = JSON.parse(team.board("id-" + name, { op: "read" }));
		assert.equal(page.messages.length, 1);
		assert.equal(page.messages[0].text, "corrected");
		finish(name);
	}
	await team.waitForIdle();
});

test("coordination keeps the goal through compaction and isolates fresh tasks, previews and failed writes", async t => {
	const { team } = fixture();
	t.after(() => team.drain());
	const plan = team.coordination;
	team.selectTask("deliver package");
	plan.assigned("one");
	plan.assigned("two");
	const results: import("@super-pi/ai").ToolResultMessage[] = [
		{ role: "toolResult", toolCallId: "id", toolName: "codemode", isError: false, timestamp: 0,
			content: [{ type: "text", text: "evidence" }] },
	];
	assert.equal(plan.checkpoint(results, true), undefined);
	const file = (name: string, preview = false, status = "succeeded") => ({ mutationReceiptVersion: 3, preview,
		items: [{ target: join(process.cwd(), name), operation: "edit", stateChanged: true, status }] });
	plan.mutation("one", file("a"));
	plan.mutation("two", file("b", true));
	plan.mutation("two", file("c", false, "failed_no_change"));
	plan.handoff();
	plan.user("also check daylight");
	assert.match(plan.checkpoint(results, false)!, /goal/);
	for (const path of ["a", "b", "c"]) plan.visit(join(process.cwd(), path));
	assert.equal(plan.checkpoint(results, false), undefined);
	assert.match(plan.checkpoint(results, true)!, /compaction/);
	plan.mutation("two", file("b"));
	plan.mutation(undefined, file("b"));
	assert.match(plan.checkpoint(results, false)!, /different members/);
	assert.equal(plan.checkpoint(results, false), undefined);
	results[0]!.content = [{ type: "image", data: "ignored", mimeType: "image/png" }];
	assert.match(plan.checkpoint(results, false)!, /visual/);
	assert.equal(plan.checkpoint(results, false), undefined);
	plan.mutation(undefined, file("b"));
	assert.match(plan.checkpoint(results, false)!, /visual/);
	const abandoned = {}, accepted = {};
	assert.match(team.coordinationContext(abandoned), /deliver package.*also check daylight/);
	assert.match(team.coordinationContext(accepted), /deliver package.*also check daylight/);
	plan.user("Keep the old filenames");
	plan.published(accepted);
	assert.match(team.coordinationContext(), /Keep the old filenames/);
	assert.doesNotMatch(team.coordinationContext(), /deliver package|also check daylight/);
	plan.compacted();
	plan.published(abandoned);
	assert.match(team.coordinationContext(), /deliver package.*also check daylight.*Keep the old filenames/);
	plan.user("withdraw requirement #2");
	plan.user("Check the final report");
	assert.doesNotMatch(team.coordinationContext(), /also check daylight/);
	plan.user("撤回要求 #1");
	assert.equal(JSON.parse(team.coordinationContext()).goalExcerpt, undefined);
	const oldSource = team.summary().latestSourceId!;
	team.selectTask("different request");
	assert.throws(() => plan.revisions.read(oldSource), /expired/);
	assert.doesNotMatch(team.coordinationContext(), /package|daylight/);
	assert.equal(plan.checkpoint(results, true), undefined);
	team.revoke();
	assert.doesNotMatch(team.coordinationContext(), /different/);
});

test("ordinary prompts preserve running and sealed blind work until reveal", async t => {
	const { team, accept, finish } = fixture(4, 16, async () => true);
	t.after(() => team.drain());
	team.selectTask("boost explain a failure");
	accept(member("investigator", "sealed"));
	await tick();
	team.acceptPlainPrompt();
	assert.equal(team.boost, true);
	finish("investigator");
	await team.waitForIdle();
	await tick();
	await team.wake.drain();
	assert.equal(team.unfinished, false);
	team.acceptPlainPrompt();
	assert.equal(team.ordered, false);
	const result = team.reveal("sealed");
	team.acceptPlainPrompt();
	assert.equal(team.ordered, true);
	assert.equal(team.boost, false);
	assert.equal(team.reveal("sealed"), result);
});

test("a cold reader returns responsibility only after drain and coordinator delivery, without a fabricated result", async t => {
	const { team, accept, finish, drains, events, prompts } = fixture();
	t.after(() => team.drain());
	team.wake.setBusy(true);
	const close = new Pending<void>();
	drains.set("reader", close);
	accept(member("author", undefined, true), member("review"), member("other"), { ...member("reader"), capability: "observer-shell" });
	await tick();
	finish("author", { status: "waiting", text: "ready", cold: true });
	await tick();
	finish("review"); finish("other");
	finish("reader", exhausted);
	await tick();
	assert.equal(team.resident, 1);
	assert.equal(team.wake.hasPending, false);
	assert.equal(team.status("reader").blocker, "context_limit");
	close.resolve();
	await team.waitForIdle();
	assert.equal(team.resident, 0);
	const { counts } = team.activity;
	assert.deepEqual([counts.blocked, counts.sleeping, counts.done], [1, 1, 2]);
	assert.match(JSON.stringify(team.readMember("reader")), /context_limit/);
	const items = team.wake.snapshot();
	assert.equal(items.length, 1);
	assert.equal(items[0].kind, "context_limit");
	assert.equal(items[0].id, "reader");
	assert.ok(team.unfinished);
	team.wake.acknowledge(items);
	assert.equal(team.unfinished, false);
	assert.deepEqual([counts.blocked, counts.sleeping, counts.done], [0, 2, 2]);
	assert.equal(team.status("reader").reason, "handed_off");
	assert.equal(team.outcome("reader"), undefined);
	assert.match(JSON.stringify(team.readMember("reader")), /No conclusion/);
	team.post({ to: "reader", kind: "note", text: "inform only" });
	await tick();
	assert.equal(prompts.length, 4);
	team.post({ to: "reader", kind: "work", text: "new question" });
	await tick();
	assert.equal(team.status("reader").reason, undefined);
	assert.equal(team.status("reader").blocker, undefined);
	assert.equal(events.filter(e => e === "renew reader").length, 1);
	assert.match(prompts.at(-1)!, /unfinished observation/);
	finish("reader");
	await team.waitForIdle();
	assert.equal(team.outcome("reader")?.exit, "completed");
});

test("peer work cannot disappear into a context handoff and stopping retracts an undelivered return", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.wake.setBusy(true);
	accept(member("reader"), member("peer"));
	await tick();
	finish("reader", exhausted);
	await tick();
	const post = { op: "post", post: { to: "reader", kind: "work", text: "another review" } } as const;
	assert.throws(() => team.board("id-peer", post), /unavailable/);
	finish("peer");
	await team.waitForIdle();
	const items = team.wake.snapshot();
	assert.equal(items[0].kind, "context_limit");
	team.kill("reader");
	team.wake.acknowledge(items);
	await team.waitForIdle();
	assert.equal(team.status("reader").state, "killed");
	assert.equal(team.wake.hasPending, false);
});

test("failed delivery preserves a context handoff and old acknowledgments cannot clear a replacement", async t => {
	let accepted = false;
	const { team, accept, finish } = fixture(2, 2, async () => accepted);
	t.after(() => team.drain());
	accept(member("reader"));
	await tick();
	finish("reader", exhausted);
	await team.waitForIdle();
	await tick();
	const old = team.wake.snapshot();
	assert.equal(old.length, 1);
	assert.equal(team.activity.counts.blocked, 1);
	team.wake.setBusy(true);
	team.post({ to: "reader", kind: "work", text: "recheck" });
	assert.equal(team.wake.hasPending, false);
	await tick();
	finish("reader", exhausted);
	await team.waitForIdle();
	team.wake.acknowledge(old);
	assert.equal(team.activity.counts.blocked, 1);
	assert.ok(team.wake.hasPending);
	accepted = true;
	team.wake.setBusy(false);
	await tick();
	assert.equal(team.status("reader").reason, "handed_off");
	assert.equal(team.unfinished, false);
});

test("real escalations and incomplete writes never retire on a context handoff", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.wake.setBusy(true);
	accept(member("author", undefined, true), member("ask"), member("reader"), member("peer"));
	await tick();
	finish("author", exhausted);
	await tick();
	team.board("id-ask", { op: "post", post: { to: "coordinator", kind: "approval", text: "private question" } });
	finish("ask", exhausted);
	finish("reader", exhausted);
	finish("peer", { status: "blocked", cold: true, text: "unresolved" });
	await team.waitForIdle();
	const items = team.wake.snapshot();
	assert.deepEqual(items.filter(item => item.kind === "context_limit").map(item => item.id), ["reader"]);
	team.wake.acknowledge(items);
	assert.equal(team.status("reader").reason, "handed_off");
	assert.equal(team.status("author").blocker, "context_limit");
	assert.equal(team.status("ask").blocker, "approval");
	assert.equal(team.status("peer").blocker, "worker");
	assert.doesNotMatch(JSON.stringify(team.readMember("ask")), /private question/);
	assert.equal(team.activity.counts.blocked, 3);
	assert.ok(team.unfinished);
	for (const name of ["author", "ask", "peer"]) team.kill(name);
	await team.waitForIdle();
	assert.equal(team.unfinished, false);
	assert.equal(team.activity.counts.stopped, 3);
});

test("round counts exclude old members and worker clocks exclude queue and waiting across reactivation", async t => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("build two");
	accept(member("a", undefined, true), { ...member("b", undefined, true), after: "a" }, { ...member("review"), capability: "verifier" });
	await tick();
	assert.equal(team.activity.running, 1);
	assert.equal(team.activity.counts.queued, 2);
	now = 40000;
	finish("a", { status: "waiting", text: "ready" });
	await tick();
	assert.equal(team.inspect("b").workMs, 0);
	now = 50000;
	finish("b", { status: "waiting", text: "ready" });
	await tick();
	assert.equal(team.activity.counts.review, 1);
	finish("review");
	await team.waitForIdle();
	now = 120000;
	team.post({ to: "b", kind: "work", text: "more" });
	await tick();
	now = 125000;
	finish("b");
	await team.waitForIdle();
	assert.equal(team.inspect("b").workMs, 15000);
	assert.equal(team.activity.rows.get("id-b")?.clock.elapsed(now), 15000);
	team.selectTask("new investigation");
	accept(member("d"));
	await tick();
	assert.equal(team.size, 1);
	assert.equal(team.names().length, 4);
	assert.equal(team.activity.rows.size, 1);
	assert.equal(team.activity.counts.done, 0);
	assert.equal(team.activity.running, 1);
	finish("d");
	await team.waitForIdle();
});

for (const action of ["wake", "race", "kill", "revoke", "fail"]) test("idle resident drain: " + action, async t => {
	let now = 100;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(performance, "now", () => now);
	const { team, events, accept, finish, drains, prompts } = fixture();
	const drain = new Pending<void>();
	drains.set("a", drain);
	accept({ ...member("a", undefined, true), brief: "run initial write once" }, member("b"));
	await tick();
	finish("a", { status: "waiting", text: "file:4 saved" });
	await tick();
	finish("b", { status: "blocked", text: "needs approval" });
	await team.waitForIdle();
	assert.equal(team.resident, 2);
	const version = team.revision;
	now += IDLE_WORKER_MS - 1;
	t.mock.timers.tick(IDLE_WORKER_MS - 1);
	assert.equal(team.revision, version);
	now++;
	t.mock.timers.tick(1);
	assert.deepEqual(events.slice(-2), ["close a", "close b"]);
	assert.equal(team.resident, 2);
	const work = { to: "a", kind: "work", text: "fix file:4" } as const;
	if (action === "race" || action === "kill") team.post(work);
	if (action === "kill") team.kill("a");
	if (action === "revoke") team.revoke();
	await tick();
	assert.equal(prompts.length, 2);
	if (action === "fail") {
		drain.reject(Error("stuck"));
		await tick();
		await assert.rejects(team.drain(), /cleanup unconfirmed/);
		assert.equal(team.resident, 1);
		return;
	}
	drain.resolve();
	await tick();
	if (action === "wake") {
		assert.equal(team.resident, 0);
		assert.equal(team.status("b").state, "hibernated");
		assert.equal(team.status("a").state, "hibernated");
		assert.equal(team.status("b").reason, "blocked");
		team.post({ ...work, kind: "note" });
		await tick();
		assert.equal(prompts.length, 2);
		team.post(work);
		await tick();
	}
	if (action === "wake" || action === "race") {
		assert.equal(team.active(), 1);
		assert.equal(prompts.length, 3);
		assert.match(prompts[2], /file:4 saved/);
		assert.doesNotMatch(prompts[2], /run initial write once/);
		assert.equal(events.filter(e => e === "renew a").length, 1);
		assert.equal(JSON.parse(team.board("id-a", { op: "read" })).messages.at(-1).text, work.text);
		finish("a");
	} else {
		assert.equal(team.status("a").state, "killed");
		assert.equal(events.filter(e => e === "close a").length, 1);
	}
	await team.drain();
	assert.equal(team.resident, 0);
});

test("staggered idle deadlines release old backends while a reactivated member stays hot", async t => {
	let now = 0;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(performance, "now", () => now);
	const workers: WeakRef<object>[] = [];
	const { team, events, accept, finish } = fixture(3, 3, undefined, workers);
	accept(member("a"), member("b"), member("c"));
	await tick();
	function advance(ms: number) {
		now += ms;
		t.mock.timers.tick(ms);
	}
	finish("a", { status: "waiting", text: "ready" });
	await tick();
	advance(50);
	finish("b", { status: "waiting", text: "ready" });
	finish("c", { status: "waiting", text: "ready" });
	await team.waitForIdle();
	team.post({ kind: "work", to: "c", text: "recheck" });
	await tick();
	advance(IDLE_WORKER_MS - 50);
	await tick();
	assert.equal(team.resident, 2);
	assert.equal(team.status("a").state, "hibernated");
	assert.equal(team.status("b").state, "waiting");
	advance(50);
	await tick();
	assert.equal(team.resident, 1);
	assert.equal(team.summary().waiting, 2);
	assert.equal(team.status("c").state, "working");
	assert.deepEqual(events.filter(e => e.startsWith("close")), ["close a", "close b"]);
	if (globalThis.gc) {
		for (let i = 0; i < 4; i++) { await tick(); globalThis.gc(); }
		assert.deepEqual(workers.map(ref => !!ref.deref()), [false, false, true]);
	}
	await team.drain();
	assert.equal(team.resident, 0);
});

test("handoff requires future work and a usable wake, including through worker teardown", async () => {
	const { team, accept, finish, drains } = fixture(1, 1, async () => true);
	team.wake.setBusy(true);
	assert.equal(team.requestWait(), "no_active_work");
	accept(member("one"));
	assert.equal(team.queued, 1);
	assert.equal(team.requestWait(), "waiting");
	await tick();
	team.wake.pause();
	assert.equal(team.requestWait(), "wake_unavailable");
	team.wake.resume();
	team.wake.raise("route", "two");
	assert.equal(team.requestWait(), "wake_ready");
	team.wake.acknowledge(team.wake.snapshot());
	const drain = new Pending<void>();
	drains.set("one", drain);
	finish("one");
	await tick();
	assert.equal(team.active(), 0);
	assert.equal(team.requestWait(), "waiting");
	drain.resolve();
	await team.waitForIdle();
	assert.equal(team.requestWait(), "wake_ready");
	assert.deepEqual(team.wake.snapshot().map(item => item.kind), ["quiet"]);
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(team.requestWait(), "no_active_work");
	await team.drain();
});

test("a yielded turn wakes once when all residents wait, then yields again after a slot is reclaimed", async () => {
	const { team, accept, finish } = fixture(FIXTURE_CONCURRENCY, 16, async () => true);
	team.wake.setBusy(true);
	accept(...Array.from({ length: FIXTURE_CONCURRENCY }, (_, i) => member("a" + i)));
	await tick();
	assert.equal(team.requestWait(), "waiting");
	for (let i = 0; i < FIXTURE_CONCURRENCY; i++) finish("a" + i, { status: "waiting", text: "need work" });
	await team.waitForIdle();
	assert.deepEqual(team.wake.snapshot().map(item => item.kind), ["quiet"]);
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(team.requestWait(), "no_active_work");
	accept(member("queued"));
	await tick();
	assert.equal(team.status("a0").state, "hibernated");
	assert.equal(team.status("queued").state, "working");
	assert.equal(team.requestWait(), "waiting");
	finish("queued");
	await team.waitForIdle();
	assert.deepEqual(team.wake.snapshot().map(item => item.kind), ["quiet"]);
	await team.drain();
});

test("four resident processes, route slots and team size are independent, slots last through actual drain", async () => {
	const { team, accept, finish, drains } = fixture();
	accept(...Array.from({ length: 6 }, (_, i) => member("m" + i)));
	await tick();
	assert.equal(team.size, 6);
	assert.equal(team.active(), FIXTURE_CONCURRENCY);
	assert.equal(team.requestWait(), "wake_unavailable");
	assert.equal(team.queued, 2);
	const drain = new Pending<void>();
	drains.set("m0", drain);
	finish("m0");
	finish("m1", { status: "waiting", text: "waiting for peer" });
	await tick();
	assert.equal(team.active("route"), 2);
	assert.equal(team.resident, 4);
	assert.equal(team.queued, 2);
	drain.resolve();
	await tick();
	assert.equal(team.active(), 4);
	assert.equal(team.resident, 4);
	assert.equal(team.status("m1").state, "hibernated");
	assert.equal(team.queued, 0);
	team.kill("m1");
	await tick();
	assert.equal(team.queued, 0);
	assert.equal(team.active(), 4);
	assert.equal(team.status("m1").state, "killed");
	await team.drain();
	assert.equal(team.size + team.resident + team.active(), 0);
});

test("status uses disjoint counters and never publishes on pure reads", async () => {
	const { team, accept, finish } = fixture();
	const { activity } = team;
	const c = activity.counts;
	accept(member("a"), { ...member("v"), capability: "verifier" });
	await tick();
	assert.deepEqual([c.working, c.review], [1, 1]);
	const revision = activity.revision;
	for (let i = 0; i < 1000; i++) team.enterParent("read", {})();
	await tick();
	assert.equal(activity.revision, revision);
	finish("a", { status: "waiting", text: "wait" });
	finish("v");
	await team.waitForIdle();
	assert.deepEqual([c.waiting, c.done], [1, 1]);
	team.post({ to: "a", kind: "work", text: "resume" });
	await tick();
	assert.deepEqual([c.working, c.done], [1, 1]);
	finish("a");
	await team.waitForIdle();
	assert.equal(c.done, 2);
	await team.drain();
	assert.equal(activity.rows.size, 0);
});

test("two independent authors and an observer start together, review waits for both drains", async t => {
	const { team, accept, finish, events, drains } = fixture();
	t.after(() => team.drain());
	team.selectTask("implement two independent modules");
	accept(member("melon", undefined, true), { ...member("service", undefined, true), route: "second" },
		{ ...member("rosa"), capability: "observer-shell" }, reviewer);
	await tick();
	assert.deepEqual(events.filter(e => e.startsWith("turn")), ["turn melon", "turn service", "turn rosa"]);
	assert.deepEqual([team.active(), team.resident, team.queued], [3, 3, 1]);
	assert.equal(team.status("review").queueReason, "dependency");
	assert.equal(team.evidence(0), "stale");
	finish("service", { status: "waiting", text: "service ready" });
	await tick();
	assert.equal(team.epoch, 1);
	assert.equal(team.evidence(1), "stale");
	assert.equal(team.status("review").state, "created");
	const drain = new Pending<void>();
	drains.set("melon", drain);
	finish("melon");
	await tick();
	assert.equal(team.status("review").state, "created");
	drain.resolve();
	await tick();
	assert.equal(team.status("review").state, "working");
	assert.equal(team.status("review").epoch, 2);
	assert.equal(team.evidence(2), "unverified");
	assert.equal(team.status("rosa").state, "working");
	finish("rosa"); finish("review");
	await team.waitForIdle();
	assert.equal(team.queued, 0);
});

test("failed prerequisites stop only their dependents and review, independent work can still finish", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("build two");
	accept(member("one", undefined, true), member("other", undefined, true), { ...member("dependent"), after: "one" }, reviewer);
	await tick();
	finish("one", { status: "failed" });
	await tick();
	assert.equal(team.status("other").state, "working");
	assert.equal(team.status("dependent").state, "killed");
	assert.equal(team.status("review").state, "killed");
	finish("other");
	await team.waitForIdle();
	assert.equal(team.epoch, 2);
	assert.equal(team.evidence(2), "unverified");
});

test("route pressure does not stop an independent observer on another route", async t => {
	const { team, accept, finish } = fixture(3, 1);
	t.after(() => team.drain());
	team.selectTask("build two");
	accept(member("one", undefined, true), member("two", undefined, true), { ...member("third"), route: "second" }, reviewer);
	await tick();
	assert.equal(team.status("two").queueReason, "route");
	assert.equal(team.status("review").queueReason, "dependency");
	assert.equal(team.active(), 2);
	finish("one");
	await tick();
	assert.equal(team.status("two").state, "working");
	assert.equal(team.status("two").queueReason, undefined);
	finish("two");
	await tick();
	finish("review"); finish("third");
	await team.waitForIdle();
});

test("ordinary work can join a running researcher but cannot start during a stable review", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("implement independent files");
	accept(member("search"));
	await tick();
	accept(member("writer", undefined, true));
	await tick();
	assert.equal(team.active(), 2);
	const release = await team.acquireTool("read", {}, false, "coordinator");
	release();
	accept(reviewer);
	await tick();
	assert.equal(team.status("review").queueReason, "workspace");
	finish("writer");
	await tick();
	assert.equal(team.status("review").state, "working");
	accept(member("later", undefined, true));
	await tick();
	assert.equal(team.status("later").queueReason, "workspace");
	finish("review");
	await tick();
	assert.equal(team.status("later").state, "working");
	finish("later"); finish("search");
	await team.waitForIdle();
	assert.equal(team.epoch, 2);
});

test("a queue with only read, edit and find identifies the real blocker and next member", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("implement");
	accept(member("one", undefined, true), member("reader"));
	await tick();
	const first = await team.acquireTool("read", {}, false, "investigation", undefined, "id-reader");
	const edit = team.acquireTool("edit", {}, false, "author", undefined, "id-one");
	const next = team.acquireTool("find", {}, false, "coordinator");
	assert.equal(team.activity.toolWait, "read");
	assert.equal(team.activity.toolWaitWorker, "id-one");
	assert.equal(team.activity.toolWaitName, "edit");
	assert.equal(team.activity.toolWaitCount, 2);
	first();
	const release = await edit;
	assert.equal(team.activity.toolWait, "write");
	assert.equal(team.activity.toolWaitName, "find");
	assert.equal(team.activity.toolWaitWorker, undefined);
	assert.equal(team.activity.toolWaitCount, 1);
	release();
	(await next)();
	assert.equal(team.activity.toolWaitCount, 0);
	assert.equal(team.activity.toolWaitName, undefined);
	assert.equal(team.activity.toolWaitSince, 0);
	finish("one"); finish("reader");
	await team.waitForIdle();
});

test("coordinator edits respect live file leases and hand off a fresh epoch to review", { timeout: 5000 }, async t => {
	const { team, accept, events } = fixture();
	const files = createOwnedTaskFixture("coordinator-files-");
	t.after(async () => { files.cleanup(); await team.drain(); });
	accept(member("left"), member("right"));
	await tick();
	const a = join(files.root, "a"), b = join(files.root, "b");
	writeFileSync(a, "one"); writeFileSync(b, "two");
	const epoch = team.epoch;
	const left = await team.acquireTool("read", {}, false, "investigation", undefined, "id-left", a);
	const right = await team.acquireTool("read", {}, false, "investigation", undefined, "id-right", a);
	assert.throws(() => team.acquireTool("edit", { path: b }, false, "coordinator"), /busy/);
	assert.throws(() => team.acquireTool("write", {}, true, "coordinator", undefined, undefined, b), /busy/);
	assert.throws(() => team.acquireTool("file_batch", {}, false, "coordinator", undefined, undefined, b), /busy/);
	const edit = (target: string, signal?: AbortSignal) => team.acquireTool("edit", {}, false, "coordinator", signal, undefined, target);
	const other = await edit(b);
	assert.equal(team.evidence(epoch), "stale");
	other();
	assert.equal(team.epoch, epoch + 1);
	let waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait) waiting.resolve(); };
	const controller = new AbortController();
	const first = edit(a, controller.signal);
	await waiting.promise;
	controller.abort();
	await assert.rejects(Promise.resolve(first), /aborted/);
	assert.equal(team.activity.toolWaitCount, 0);
	assert.equal(team.evidence(epoch + 1), "unverified");
	waiting = new Pending<void>();
	const pending = edit(a);
	await waiting.promise;
	accept({ ...member("review"), capability: "verifier" });
	await tick();
	assert.ok(!events.includes("turn review"));
	left();
	assert.equal(team.activity.toolWait, "read");
	right();
	const release = await pending;
	await tick();
	assert.ok(!events.includes("turn review"));
	release();
	await tick();
	assert.ok(events.includes("turn review"));
	assert.equal(team.epoch, epoch + 2);
	assert.throws(() => edit(b), /stable snapshot/);
});

test("a fully occupied coordinator batch queues all targets as one ticket until the last reader releases", { timeout: 5000 }, async t => {
	const { team, accept, events } = fixture();
	const files = createOwnedTaskFixture("coordinator-batch-");
	t.after(async () => { files.cleanup(); await team.drain(); });
	accept(member("left"), member("right"));
	await tick();
	const a = join(files.root, "a"), b = join(files.root, "b"), c = join(files.root, "c");
	for (const path of [a, b, c]) writeFileSync(path, "unchanged");
	const read = (path: string, worker = "id-left") => team.acquireTool("read", {}, false, "investigation", undefined, worker, path);
	const scope = { operation: "file_batch", paths: [a, b] } as const;
	const batch = (signal?: AbortSignal) => team.acquireTool("file_batch", {}, false, "coordinator", signal, undefined, scope);
	const epoch = team.epoch;
	const left = await read(a), first = await read(b), second = await read(b, "id-right");
	let waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait) waiting.resolve(); };
	const controller = new AbortController();
	const cancelled = batch(controller.signal);
	await waiting.promise;
	assert.equal(team.activity.toolWaitCount, 1);
	controller.abort();
	await assert.rejects(Promise.resolve(cancelled), /aborted/);
	assert.equal(team.activity.toolWaitCount, 0);
	assert.equal(team.epoch, epoch);
	(await read(a))();

	waiting = new Pending<void>();
	const pending = batch();
	await waiting.promise;
	assert.equal(team.activity.toolWait, "read");
	left();
	(await read(c))();
	first();
	assert.equal(team.activity.toolWait, "read");
	second();
	const release = await pending;
	assert.equal(team.evidence(epoch), "stale");
	waiting = new Pending<void>();
	const conflicting = read(a);
	await waiting.promise;
	assert.equal(team.activity.toolWait, "file");
	(await read(c))();
	accept({ ...member("review"), capability: "verifier" });
	await tick();
	assert.ok(!events.includes("turn review"));
	release();
	(await conflicting)();
	await tick();
	assert.equal(team.epoch, epoch + 1);
	assert.ok(events.includes("turn review"));
	assert.throws(() => batch(), /stable snapshot/);
});

// Release simulated in-flight tools even when admission unexpectedly throws before the handoff.
function trackedTools() {
	const active = new Set<() => void>();
	return {
		hold(release: () => void) {
			active.add(release);
			return () => { if (active.delete(release)) release(); };
		},
		clear() { for (const release of active) release(); active.clear(); },
	};
}

test("a coordinator preview and commit coexist with shared authors but fence queued review", { timeout: 5000 }, async t => {
	const { team, accept, finish } = fixture(9);
	const files = createOwnedTaskFixture("author-batch-");
	const tools = trackedTools();
	t.after(async () => { tools.clear(); await team.drain(); files.cleanup(); });
	team.selectTask("implement changes");
	const authors = Array.from({ length: 8 }, (_, i) => member("author" + i, undefined, true));
	accept(...authors, member("watch"), reviewer);
	await tick();
	assert.equal(team.active(), 9);
	assert.deepEqual(JSON.parse(team.authorContext()!).map((s: { name: string }) => s.name), authors.map(a => a.name));
	finish("watch");
	await tick();
	assert.equal(team.status("review").queueReason, "dependency");
	const a = join(files.root, "a"), b = join(files.root, "b"), c = join(files.root, "c");
	for (const path of [a, b, c]) writeFileSync(path, "before");
	const batch = { operation: "file_batch", paths: [b, c] } as const;
	const preview = { ...batch, preview: true } as const;
	const epoch = team.epoch;
	const write = tools.hold(await team.acquireTool("edit", { path: a }, false, "author", undefined, authors[0].workerId));
	assert.throws(() => team.acquireTool("file_batch", { dryRun: true }, false, "coordinator"), /Authors/);
	assert.throws(() => team.acquireTool("file_batch", {}, true, "coordinator", undefined, undefined, batch), /Authors/);
	assert.throws(() => team.acquireTool("file_batch", {}, false, "coordinator", undefined, undefined, { operation: "file_batch" }), /Authors/);
	assert.throws(() => team.enterParent("edit", {}), /Authors/);
	(await team.acquireTool("file_batch", {}, false, "coordinator", undefined, undefined, preview))();
	assert.equal(team.epoch, epoch);
	const commit = tools.hold(await team.acquireTool("file_batch", { dryRun: true }, false, "coordinator", undefined, undefined, batch));
	assert.equal(team.activity.toolWaitCount, 0);
	write();
	for (const author of authors) finish(author.name);
	await tick();
	assert.equal(team.authorContext(), undefined);
	assert.equal(team.status("review").state, "created");
	assert.equal(team.epoch, epoch + authors.length);
	commit();
	await tick();
	assert.equal(team.epoch, epoch + authors.length + 1, "raw dryRun is not a trusted preview");
	assert.equal(team.status("review").epoch, team.epoch);
	assert.equal(team.status("review").state, "working");
	assert.throws(() => team.acquireTool("file_batch", {}, false, "coordinator", undefined, undefined, preview), /stable snapshot/);
});

test("a mixed coordinator batch identifies held and queued paths before executing any item", { timeout: 5000 }, async t => {
	const { team, accept } = fixture();
	const files = createOwnedTaskFixture("batch-split-");
	const tools = trackedTools();
	t.after(async () => { tools.clear(); await team.drain(); files.cleanup(); });
	team.selectTask("implement changes");
	accept(member("one", undefined, true), member("two", undefined, true), member("watch"), reviewer);
	await tick();
	const free = join(files.root, "free.ts"), busy = join(files.root, "busy.ts"), other = join(files.root, "other.ts");
	for (const path of [free, busy, other]) writeFileSync(path, "before");
	const epoch = team.epoch;
	const held = tools.hold(await team.acquireTool("edit", { path: busy }, false, "author", undefined, "id-one"));
	const read = tools.hold(await team.acquireTool("read", {}, false, "investigation", undefined, "id-watch", other));
	const check = async (paths: string[], message: RegExp, preview?: true) => {
		const controller = new AbortController();
		// A partial conflict must return immediately, even if an earlier ticket already waits.
		const before = team.activity.toolWaitCount;
		team.activity.changed = () => { if (team.activity.toolWaitCount > before) controller.abort(); };
		const result = team.acquireTool("file_batch", {}, false, "coordinator", controller.signal, undefined,
			{ operation: "file_batch", paths, preview });
		await assert.rejects(Promise.resolve(result), message);
		assert.equal(team.activity.toolWaitCount, before);
		assert.equal(team.epoch, epoch);
	};
	await check([free, busy], /SWARM_BATCH_CONFLICT.*#2 .*busy\.ts.*write.*Nothing ran/, true);
	await check([other, free, busy], /#1 .*other\.ts.*read.*#3 .*busy\.ts.*write.*Nothing ran/);
	read();
	held();
	// Different missing leaves share their first missing ancestor. Keep the diagnostic bounded.
	const parent = join(files.root, "new");
	const building = tools.hold(await team.acquireTool("write", { path: join(parent, "private.ts") }, false, "author", undefined, "id-one"));
	const many = Array.from({ length: 100 }, (_, i) => join(parent, "item-" + i + ".ts"));
	await check([...many, free], /^Error: \[SWARM_BATCH_CONFLICT\] #1 .*item-0\.ts.{1,1100}more conflicts.*Nothing ran/);
	building();
	// A queued target remains identifiable behind a broad operation.
	const broad = tools.hold(await team.acquireTool("file_batch", {}, false, "author", undefined, "id-one"));
	const waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait) waiting.resolve(); };
	const queued = team.acquireTool("edit", { path: other }, false, "author", undefined, "id-two");
	await waiting.promise;
	try { await check([free, other], /#2 .*other\.ts.*queued write/); }
	finally { broad(); (await queued)(); }
	assert.equal(team.activity.toolWaitCount, 0);
});

test("shared author collisions on a standalone target queue and cancellation releases the review fence", { timeout: 5000 }, async t => {
	const { team, accept, finish } = fixture();
	const files = createOwnedTaskFixture("author-collision-");
	const tools = trackedTools();
	t.after(async () => { tools.clear(); await team.drain(); files.cleanup(); });
	team.selectTask("author collisions");
	accept(member("one", undefined, true), reviewer);
	await tick();
	const a = join(files.root, "a"), last = join(files.root, "last");
	for (const path of [a, last]) writeFileSync(path, "before");
	const epoch = team.epoch;
	const write = (path: string) => team.acquireTool("edit", { path }, false, "author", undefined, "id-one");
	const batch = (signal?: AbortSignal) => team.acquireTool("file_batch", {}, false, "coordinator", signal, undefined,
		{ operation: "file_batch", paths: [last] });
	let waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait) waiting.resolve(); };
	const held = tools.hold(await write(last));
	const controller = new AbortController();
	const cancelled = batch(controller.signal);
	await waiting.promise;
	assert.equal(team.activity.toolWaitCount, 1);
	controller.abort();
	await assert.rejects(Promise.resolve(cancelled), /aborted/);
	assert.equal(team.activity.toolWaitCount, 0);
	assert.equal(team.epoch, epoch);
	(await team.acquireTool("write", {}, false, "coordinator", undefined, undefined, a))();
	waiting = new Pending<void>();
	const queued = batch();
	await waiting.promise;
	assert.equal(team.activity.toolWait, "file");
	held();
	const release = tools.hold(await queued);
	waiting = new Pending<void>();
	const conflict = write(last);
	await waiting.promise;
	assert.equal(team.activity.toolWait, "file");
	release();
	(await conflict)();
	finish("one");
	await tick();
	assert.equal(team.epoch, epoch + 3);
	assert.equal(team.status("review").state, "working");
});

test("idle members with a coordinator shell still queue native writes and batches and release cancelled edits", { timeout: 5000 }, async t => {
	const { team, accept, finish } = fixture();
	const files = createOwnedTaskFixture("coordinator-shell-");
	t.after(async () => { await team.drain(); files.cleanup(); });
	accept(member("watch"));
	await tick();
	finish("watch");
	await team.waitForIdle();
	const path = join(files.root, "README.md");
	writeFileSync(path, "before");
	const shell = () => team.acquireTool("bash", { command: "node check.js", background: true }, false, "coordinator");
	const controller = new AbortController();
	const cancel = await shell();
	let waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait === "command") waiting.resolve(); };
	try {
		const edit = team.acquireTool("edit", {}, false, "coordinator", controller.signal, undefined, path);
		await waiting.promise;
		controller.abort();
		await assert.rejects(Promise.resolve(edit), /aborted/);
		assert.equal(team.activity.toolWaitCount, 0);
		assert.equal(team.epoch, 0);
		assert.throws(() => team.enterParent("edit", {}), /command.*tasks/);
		assert.throws(() => team.acquireTool("edit", { path }, false, "coordinator"), /command.*tasks/);
	} finally { cancel(); }
	for (const name of ["write", "file_batch"] as const) {
		waiting = new Pending<void>();
		const release = await shell();
		const epoch: number = team.epoch;
		const target = name === "write" ? path : { operation: name, paths: [path] };
		const ticket = team.acquireTool(name, {}, false, "coordinator", undefined, undefined, target);
		try {
			await waiting.promise;
			assert.equal(team.activity.toolWaitCount, 1);
			assert.equal(team.epoch, epoch);
		} finally { release(); }
		const commit = await ticket;
		assert.equal(team.epoch, epoch + 1);
		commit();
		assert.equal(team.epoch, epoch + 2);
		assert.equal(team.activity.toolWaitCount, 0);
	}
});

test("native previews preserve the epoch with an idle team or an ordinary observer", async t => {
	const { team, accept } = fixture();
	t.after(() => team.drain());
	const epoch = team.epoch;
	const scope = { operation: "file_batch", preview: true } as const;
	(await team.acquireTool("file_batch", {}, false, "coordinator", undefined, undefined, scope))();
	assert.equal(team.epoch, epoch);
	accept(member("watch"));
	await tick();
	(await team.acquireTool("file_batch", {}, false, "coordinator", undefined, undefined, scope))();
	assert.equal(team.epoch, epoch);
});

test("broad coordinator operations serialize with live tools and keep stable or unauthorized turns fenced", { timeout: 5000 }, async t => {
	const { team, accept } = fixture();
	const files = createOwnedTaskFixture("coordinator-broad-");
	t.after(async () => { files.cleanup(); await team.drain(); });
	accept(member("left"), member("right"));
	await tick();
	const a = join(files.root, "a"), b = join(files.root, "b");
	writeFileSync(a, "one"); writeFileSync(b, "two");
	linkSync(b, join(files.root, "alias"));
	const scope = { operation: "file_batch", paths: [b] } as const;
	assert.throws(() => team.acquireTool("file_batch", scope, false, "coordinator"), /busy/);
	assert.throws(() => team.acquireTool("file_batch", {}, true, "coordinator", undefined, undefined, scope), /busy/);
	assert.throws(() => team.acquireTool("file_batch", {}, false, "investigation", undefined, "id-left", scope), /author lease/);
	assert.throws(() => team.acquireTool("move", {}, false, "coordinator", undefined, undefined, scope), /busy/);
	for (const target of [scope, { operation: "file_batch" }, { operation: "move" }, { operation: "delete" }, { operation: "copy" }] as const) {
		const reader = await team.acquireTool("read", {}, false, "investigation", undefined, "id-left", a);
		const waiting = new Pending<void>();
		team.activity.changed = () => { if (team.activity.toolWait) waiting.resolve(); };
		const pending = team.acquireTool(target.operation, {}, false, "coordinator", undefined, undefined, target);
		await waiting.promise;
		assert.equal(team.activity.toolWait, "read");
		reader();
		const release = await pending;
		assert.throws(() => team.enterParent("read", {}), /busy/);
		release();
		assert.equal(team.activity.toolWaitCount, 0);
	}
	accept(member("blind", "group"));
	await tick();
	assert.throws(() => team.acquireTool("file_batch", {}, false, "coordinator", undefined, undefined, scope), /stable snapshot/);
});

test("bound native reads overlap unrelated writes and retain every conflicting lease", { timeout: 5000 }, async t => {
	const { team, accept, finish } = fixture();
	const files = createOwnedTaskFixture("read-write-");
	t.after(async () => { files.cleanup(); await team.drain(); });
	team.selectTask("implement");
	accept(member("one", undefined, true), member("reader"));
	await tick();
	const a = join(files.root, "a"), b = join(files.root, "b"), c = join(files.root, "c");
	writeFileSync(a, "one"); writeFileSync(b, "two"); writeFileSync(c, "three");
	const read = (target: string) => team.acquireTool("read", { path: target }, false, "investigation", undefined, "id-reader", target);
	const write = (path: string) => team.acquireTool("edit", { path }, false, "author", undefined, "id-one");
	const first = await read(a), second = await read(a);
	const releaseB = await write(b);
	(await read(c))();
	releaseB();
	let waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait) waiting.resolve(); };
	const pending = write(a);
	await waiting.promise;
	assert.equal(team.activity.toolWait, "read");
	first();
	assert.equal(team.activity.toolWait, "read");
	(await read(b))();
	second();
	const releaseA = await pending;
	waiting = new Pending<void>();
	const conflict = read(a);
	await waiting.promise;
	assert.equal(team.activity.toolWait, "file");
	releaseA();
	(await conflict)();
	linkSync(c, join(files.root, "link"));
	for (const blocked of [() => read(c), () => team.acquireTool("read", { path: b }, false, "investigation")]) {
		const hold = await blocked();
		waiting = new Pending<void>();
		const broad = write(a);
		await waiting.promise;
		assert.equal(team.activity.toolWait, "read");
		hold();
		(await broad)();
	}
	team.activity.changed = undefined;
	finish("one"); finish("reader");
	await team.waitForIdle();
	assert.equal(team.activity.toolWaitCount, 0);
});

test("concurrent authors reserve the first missing ancestor until creation finishes", { timeout: 5000 }, async t => {
	const { team, accept, finish } = fixture();
	const files = createOwnedTaskFixture("swarm-create-");
	t.after(async () => { files.cleanup(); await team.drain(); });
	team.selectTask("implement independent files");
	accept(member("one", undefined, true), member("two", undefined, true), member("three", undefined, true));
	await tick();
	const write = (path: string) => team.acquireTool("write", { path }, false, "author");
	const first = await write(join(files.root, "module", "a", "one"));
	const queued = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait) queued.resolve(); };
	const second = write(join(files.root, "module", "b", "two"));
	const early = await Promise.race([queued.promise, second]);
	team.activity.changed = undefined;
	// Another missing subtree can still progress while the sibling waits.
	(await write(join(files.root, "other", "three")))();
	mkdirSync(join(files.root, "module"));
	first();
	(await second)();
	assert.equal(team.activity.toolWait, undefined);
	// Once the parent exists, siblings no longer contend for it.
	const left = await write(join(files.root, "module", "one"));
	(await write(join(files.root, "module", "two")))();
	left();
	for (const name of ["one", "two", "three"]) finish(name);
	await team.waitForIdle();
	assert.equal(early, undefined, "sibling creation was admitted before the shared parent existed");
});

test("concurrent authors share distinct writes, serialize aliases and drain on cancellation", { timeout: 5000 }, async t => {
	const { team, accept, finish } = fixture();
	const files = createOwnedTaskFixture("swarm-writes-");
	team.selectTask("build parallel files");
	accept(member("one", undefined, true), member("two", undefined, true), member("three", undefined, true), member("reader"));
	await tick();
	const dir = join(files.root, "src"), link = join(files.root, "alias");
	mkdirSync(dir);
	symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
	t.after(async () => {
		unlinkSync(link);
		files.cleanup();
		await team.drain();
	});
	const write = (path: string, signal?: AbortSignal) => team.acquireTool("write", { path }, false, "author", signal);
	const first = await write(join(dir, "a"));
	const abort = new AbortController();
	let waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait) waiting.resolve(); };
	const cancelled = write(join(link, "a"), abort.signal);
	assert.ok(cancelled instanceof Promise);
	await waiting.promise;
	assert.equal(team.activity.toolWait, "file");
	const second = await write(join(dir, "b"));
	abort.abort();
	await assert.rejects(cancelled, /aborted/);
	assert.equal(team.activity.toolWait, undefined);
	waiting = new Pending<void>();
	const alias = write(join(link, "a"));
	await waiting.promise;
	team.activity.changed = undefined;
	assert.equal(team.activity.toolWait, "file");
	first();
	const held = await alias;
	second();
	assert.equal(team.activity.toolWait, undefined);
	const read = team.acquireTool("grep", {}, false, "investigation");
	assert.equal(team.activity.toolWait, "file");
	held();
	const releaseRead = await read;
	const cmd = team.acquireTool("bash", { command: "node -p 42" }, false, "author");
	assert.equal(team.activity.toolWait, "read");
	releaseRead();
	const releaseCommand = await cmd;
	const batch = team.acquireTool("file_batch", {}, false, "author");
	assert.ok(batch instanceof Promise);
	assert.equal(team.activity.toolWait, "command");
	releaseCommand();
	(await batch)();
	assert.equal(team.activity.toolWait, undefined);
	for (const name of ["one", "two", "three", "reader"]) finish(name);
	await team.waitForIdle();
	assert.equal(team.epoch, 3);
	assert.equal(team.evidence(3), "unverified");
});

for (const task of ["build two modules", "implement two modules"]) for (const reason of ["blocked", "failed", "killed", "quota"] as const)
	test(task + " skips dependent authors and review on " + reason, async () => {
		const { team, accept, finish, events } = fixture();
		team.selectTask(task);
		assert.equal(team.ordered, true);
		accept(member("a", undefined, true), { ...member("b", undefined, true), after: "a" }, reviewer);
		await tick();
		team.selectTask("verify");
		assert.equal(team.ordered, false);
		if (reason === "killed") team.kill("a");
		else if (reason === "blocked") finish("a", { status: reason, text: "missing source" });
		else finish("a", { status: reason });
		await team.waitForIdle();
		assert.equal(team.status("b").state, "killed");
		assert.equal(team.status("review").state, "killed");
		assert.deepEqual(events.filter(e => e.startsWith("turn")), ["turn a"]);
		assert.equal(team.epoch, 1);
		if (reason === "blocked") {
			team.post({ to: "a", kind: "work", text: "resume only the blocked author" });
			await tick();
			assert.equal(team.status("a").state, "working");
			assert.equal(team.status("b").state, "killed");
		}
		await team.drain();
	});

test("live capacity returns after drain and history stays addressable across full batches", async t => {
	const { team, accept, finish, drains } = fixture(8);
	const close = new Pending<void>();
	t.after(() => { close.resolve(); return team.drain(); });
	team.selectTask("build many");
	const batch = (prefix: string) => Array.from({ length: 16 }, (_, i) => member(prefix + i, undefined, true));
	accept(...batch("first"));
	await tick();
	assert.equal(team.active(), 8);
	drains.set("first0", close);
	finish("first0");
	await tick();
	assert.equal(team.size, 16);
	assert.throws(() => accept(member("late")), /full/);
	close.resolve();
	await tick();
	assert.equal(team.size, 15);
	accept(member("late"));
	for (let i = 1; i < 16; i++) {
		finish("first" + i, i === 1 ? { status: "failed" } : undefined);
		await tick();
	}
	team.kill("late");
	await team.waitForIdle();
	assert.equal(team.size, 0);
	assert.equal(team.summary().remaining, 16);
	assert.equal(team.outcome("first0")?.text, "first0");
	assert.equal(team.status("first1").state, "failed");
	assert.equal(team.status("late").state, "killed");
	assert.throws(() => accept(member("first0")), /Duplicate/);
	accept(...batch("second"));
	await tick();
	assert.equal(team.active(), 8);
	assert.equal(team.queued, 8);
	assert.equal(team.size, 16);
});

test("a seven-member Build queues excess authors, then reclaims a slot for review and repair", async t => {
	const { team, accept, finish, events, drains, prompts } = fixture();
	const close = new Pending<void>();
	t.after(() => { close.resolve(); return team.drain(); });
	team.selectTask("build\n six modules");
	assert.equal(team.build, true);
	const names = ["author", "b", "c", "d", "e", "f"];
	const authors = names.map((name, i) => ({ ...member(name, undefined, true), route: i < 3 ? "one" : "two", brief: "write " + name }));
	accept(...authors, reviewer);
	await tick();
	assert.deepEqual([team.size, team.active(), team.resident, team.queued], [7, 4, 4, 3]);
	assert.equal(team.status("e").queueReason, "capacity");
	assert.equal(team.status("review").queueReason, "dependency");
	drains.set("author", close);
	finish("author", { status: "waiting", text: "first delivery" });
	await tick();
	assert.equal(team.resident, FIXTURE_CONCURRENCY);
	assert.equal(team.status("e").state, "created");
	close.resolve();
	await tick();
	assert.equal(team.status("author").state, "hibernated");
	assert.equal(team.status("e").state, "working");
	for (const name of ["b", "c", "d", "e", "f"]) {
		assert.equal(team.status(name).state, "working");
		assert.equal(team.status("review").queueReason, "dependency");
		finish(name, { status: "waiting", text: "ready" });
		await tick();
	}
	assert.equal(team.resident, FIXTURE_CONCURRENCY);
	assert.equal(team.status("review").epoch, 6);
	assert.deepEqual(events.filter(e => e.startsWith("turn ")), [...names, "review"].map(n => "turn " + n));
	team.board("id-review", repair);
	finish("review", { status: "waiting", text: "pending repair" });
	await tick();
	assert.equal(team.resident, FIXTURE_CONCURRENCY);
	assert.match(prompts.at(-1)!, /first delivery/);
	assert.equal(prompts.filter(p => p === "write author").length, 1);
	finish("author", { status: "done", text: "repaired" });
	await tick();
	assert.equal(team.status("review").epoch, 7);
	assert.equal(JSON.parse(team.board("id-review", { op: "read" })).messages[0].kind, "recheck");
	finish("review");
	await team.waitForIdle();
	assert.equal(team.queued, 0);
});

test("a normal task accepts five authors even with a blocked resident and preserves team capacity", async t => {
	const { team, accept, finish, events } = fixture();
	t.after(() => team.drain());
	team.selectTask("buildings");
	assert.equal(team.build, false);
	accept(member("existing"));
	await tick();
	finish("existing", { status: "blocked", text: "approval required" });
	await team.waitForIdle();
	const authors = Array.from({ length: 5 }, (_, i) => member("a" + i, undefined, true));
	const tooMany = Array.from({ length: 17 }, (_, i) => member("a" + i, undefined, true));
	assert.throws(() => accept(...tooMany), /full/);
	assert.equal(team.size, 0);
	assert.equal(team.status("existing").reason, "blocked");
	accept(...authors);
	await tick();
	assert.deepEqual([team.active(), team.resident, team.queued], [4, 4, 1]);
	for (const { name } of authors) {
		assert.equal(team.status(name).state, "working");
		finish(name);
		await tick();
	}
	await team.waitForIdle();
	assert.equal(team.status("existing").reason, "blocked");
	assert.equal(team.resident, 0);
	assert.equal(team.queued, 0);
	assert.equal(team.status("existing").state, "hibernated");
	assert.equal(events.includes("close existing"), true);
});

test("an ordered batch reclaims an older normal waiter before the final reviewer starts", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(member("earlier"));
	await tick();
	finish("earlier", { status: "waiting", text: "ready" });
	await team.waitForIdle();
	team.selectTask("build current");
	accept(member("a", undefined, true), member("b", undefined, true), member("c", undefined, true), reviewer);
	for (const name of ["a", "b", "c"]) {
		await tick();
		assert.equal(team.status(name).state, "working");
		finish(name, { status: "waiting", text: "review " + name });
	}
	await tick();
	assert.equal(team.status("earlier").state, "hibernated");
	assert.equal(team.status(reviewer.name).state, "working");
	assert.equal(team.resident, FIXTURE_CONCURRENCY);
	assert.equal(team.queued, 0);
});

test("writer owns the entire phase through cancellation, new readers cannot jump it", async () => {
	const { team, accept, finish, drains } = fixture();
	accept(member("reader"));
	accept(member("writer", undefined, true));
	accept(member("later"));
	await tick();
	assert.equal(team.queued, 2);
	assert.throws(() => team.enterParent("edit", {}), /busy/);
	assert.throws(() => team.enterParent("read", {}), /queued/);
	finish("reader");
	await tick();
	assert.equal(team.status("writer").state, "working");
	assert.throws(() => team.enterParent("read", {}), /busy/);
	assert.equal(team.evidence(0), "stale");
	const drain = new Pending<void>();
	drains.set("writer", drain);
	team.kill("writer");
	await tick();
	assert.equal(team.epoch, 0);
	assert.equal(team.active(), 0);
	assert.equal(team.queued, 1);
	drain.resolve();
	await tick();
	assert.equal(team.status("later").epoch, 1);
	assert.equal(team.status("later").state, "working");
	finish("later");
	await team.waitForIdle();
	assert.equal(team.evidence(1), "unverified");
	const release = team.enterParent("bash", {});
	assert.equal(team.evidence(1), "stale");
	release();
	assert.equal(team.epoch, 2);
	await team.drain();
});

test("a member command holds writes until cleanup while bound reads and command control remain available", { timeout: 5000 }, async t => {
	const { team, accept } = fixture();
	const files = createOwnedTaskFixture("command-owner-");
	const tools = trackedTools();
	t.after(async () => { tools.clear(); await team.drain(); files.cleanup(); });
	team.selectTask("implement features");
	accept(member("builder", undefined, true), member("art", undefined, true), reviewer);
	await tick();
	const path = join(files.root, "scene.txt");
	writeFileSync(path, "snapshot");
	const start = () => team.acquireTool("bash", { command: "npm run build" }, false, "author", undefined, "id-builder");
	const parent = new AbortController();
	const release = tools.hold(await start());
	assert.equal(team.commandSignal("id-art", parent.signal, false), parent.signal);
	const active = team.commandSignal("id-builder", parent.signal, false)!;
	const command = team.summary().exclusiveCommand!;
	assert.equal(command.name, "builder");
	assert.equal(command.tool, "bash");
	const requestId = command.requestId;
	assert.ok(requestId);
	assert.doesNotMatch(JSON.stringify(command), /npm|build"/);
	assert.throws(() => team.stopCommand("art", requestId), /current/);
	assert.throws(() => team.stopCommand("builder", "stale"), /current/);
	assert.equal(active.aborted, false);
	const first = tools.hold(await team.acquireTool("read", {}, false, "author", undefined, "id-art", path));
	const second = tools.hold(await team.acquireTool("read", {}, false, "coordinator", undefined, undefined, path));
	first();
	const waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait) waiting.resolve(); };
	const pending = team.acquireTool("edit", { path }, false, "author", undefined, "id-art");
	await waiting.promise;
	assert.equal(team.activity.toolWait, "command");
	assert.equal(team.activity.commandOwner, "id-builder");
	assert.equal(team.activity.toolWaitWorker, "id-art");
	assert.equal(team.summary().exclusiveCommand?.waitingTools, 1);
	team.stopCommand("builder", requestId);
	assert.equal(active.aborted, true);
	assert.equal(parent.signal.aborted, false);
	assert.equal(team.summary().exclusiveCommand?.stopping, true);
	assert.equal(team.activity.toolWait, "command");
	assert.equal(team.status("builder").state, "working");
	release();
	assert.equal(team.summary().exclusiveCommand, undefined);
	assert.equal(team.activity.commandOwner, undefined);
	assert.equal(team.activity.toolWait, "read");
	second();
	(await pending)();
	const next = tools.hold(await start());
	const current = team.commandSignal("id-builder", parent.signal, false)!;
	assert.notEqual(team.summary().exclusiveCommand?.requestId, requestId);
	assert.throws(() => team.stopCommand("builder", requestId), /current/);
	assert.equal(current.aborted, false);
	parent.abort();
	assert.equal(current.aborted, true);
	next();
});

test("the command owner follows queued admission and keeps prefixed commands and broad reads fenced", async t => {
	const { team, accept } = fixture();
	const files = createOwnedTaskFixture("command-queue-");
	const tools = trackedTools();
	t.after(async () => { tools.clear(); await team.drain(); files.cleanup(); });
	team.selectTask("implement changes");
	accept(member("one", undefined, true), member("two", undefined, true));
	await tick();
	const path = join(files.root, "input.txt");
	writeFileSync(path, "before");
	const one = tools.hold(await team.acquireTool("powershell", { command: "npm test" }, false, "author", undefined, "id-one"));
	team.commandSignal("id-one", undefined, false);
	const two = team.acquireTool("bash", { command: "cat a" }, true, "author", undefined, "id-two");
	const broad = team.acquireTool("grep", {}, false, "author", undefined, "id-one");
	assert.equal(team.activity.commandOwner, "id-one");
	one();
	const release = tools.hold(await two);
	team.commandSignal("id-two", undefined, true);
	assert.equal(team.activity.commandOwner, "id-two");
	assert.equal(team.activity.commandTool, "bash");
	const waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWaitCount === 2) waiting.resolve(); };
	const read = team.acquireTool("read", {}, false, "coordinator", undefined, undefined, path);
	await waiting.promise;
	assert.equal(team.activity.toolWait, "command");
	release();
	(await broad)();
	(await read)();
	assert.equal(team.activity.commandOwner, undefined);
});

test("command owner cancellation is private to shared members and team revocation drains the active lease", async t => {
	const { team, accept } = fixture();
	t.after(() => team.drain());
	team.selectTask("implement changes");
	accept(member("writer", undefined, true));
	await tick();
	const release = await team.acquireTool("powershell", { command: "npm test" }, false, "author", undefined, "id-writer");
	const signal = team.commandSignal("id-writer", undefined, false)!;
	const pending = team.acquireTool("grep", {}, false, "coordinator");
	assert.equal(team.activity.commandOwner, "id-writer");
	const rejection = assert.rejects(Promise.resolve(pending), /closed/);
	team.revoke();
	try {
		assert.equal(signal.aborted, true);
		assert.equal(team.exclusiveCommand, undefined);
		assert.equal(team.activity.commandOwner, undefined);
		await rejection;
	} finally { release(); }
	await team.waitForIdle();
});

test("model shells wait for active tools, never for a reasoning reader or their own turn", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(member("a"), member("b"));
	await tick();
	const first = await team.acquireTool("grep", {}, false, "investigation");
	const second = await team.acquireTool("ls", {}, false, "coordinator");
	const command = { command: "node -p 'require(\"./story.json\").value'" };
	const pending = team.acquireTool("bash", command, false, "investigation");
	assert.ok(pending instanceof Promise);
	const coordinator = team.acquireTool("powershell", { command: "ConvertFrom-Json (Get-Content story.json -Raw)" }, false, "coordinator");
	const after = team.acquireTool("read", {}, false, "investigation");
	assert.ok(after instanceof Promise && coordinator instanceof Promise);
	const abort = new AbortController();
	const cancelled = team.acquireTool("bash", command, false, "investigation", abort.signal);
	assert.ok(cancelled instanceof Promise);
	abort.abort();
	await assert.rejects(cancelled, /aborted/);
	first();
	second();
	const release = await pending;
	assert.equal(team.active(), 2);
	assert.throws(() => team.enterParent("edit", {}), /busy/);
	assert.throws(() => team.acquireTool("write", {}, false, "investigation"), /author/);
	assert.throws(() => team.acquireTool("bash", { ...command, background: true }, false, "investigation"), /Background/);
	release();
	const parentDone = await coordinator;
	assert.equal(team.evidence(0), "stale");
	parentDone();
	(await after)();
	assert.equal(team.epoch, 1);
	accept(member("author", undefined, true));
	assert.throws(() => team.acquireTool("read", {}, false, "coordinator"), /queued/);
	(await team.acquireTool("bash", command, false, "investigation"))();
	finish("a");
	finish("b");
	await tick();
	assert.equal(team.status("author").state, "working");
	assert.throws(() => team.acquireTool("bash", command, false, "coordinator"), /exclusive/);
	finish("author");
	await team.waitForIdle();
});

test("team shutdown rejects queued commands and joins the current workspace operation", async () => {
	const { team } = fixture();
	const release = await team.acquireTool("read", {}, false, "coordinator");
	const waiting = team.acquireTool("bash", { command: "node -p 42" }, false, "coordinator");
	assert.ok(waiting instanceof Promise);
	const drained = team.drain();
	await assert.rejects(waiting, /closed/);
	release();
	await drained;
});

test("two live readers share a parent search over Bash path lists without advancing the workspace", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(member("a"), member("b"));
	await tick();
	assert.equal(team.active(), 2);
	assert.equal(team.queued, 0);
	const search = "ls tools; ls local | grep -Ei 'data|index'; rg -n '^def |^class ' tools/{first,second}.py | head -76; rg -n 'text' README.md | head -12";
	for (const command of [search, "cat ./src/{a,b}.ts | wc -l", "rg key src/{one,two}/nested/{a,b}.ts"]) {
		team.enterParent("bash", { command })();
		assert.equal(team.epoch, 0);
	}
	for (const command of [
		"uniq src/{one,two}.txt", "find . -{print,delete}", "rg key {src/one,src/two}",
		"rg key --pre=tools/{one,two}", "rg --pre helper key tools/{a,b}", "rg key $dir/{a,b}",
		"rg key tools/{a,b} > out", search + "; echo ok > out", "git status tools/{a,b}",
	]) assert.throws(() => team.enterParent("bash", { command }), /2 active read leases, 0 queued/, command);
	assert.throws(() => team.enterParent("bash", { command: search }, true), /busy/);
	const background = { command: search, background: true };
	team.enterParent("bash", background)();
	const done = team.acquireTool("bash", background, false, "coordinator");
	assert.equal(typeof done, "function");
	(await done)();
	assert.equal(team.epoch, 0);
	assert.throws(() => team.enterParent("powershell", { command: "rg key tools/{a,b}" }), /busy/);
	accept(member("author", undefined, true));
	assert.throws(() => team.enterParent("bash", { command: search }), /queued/);
	finish("a");
	finish("b");
	await tick();
	assert.equal(team.status("author").state, "working");
	assert.throws(() => team.enterParent("bash", { command: search }), /exclusive/);
	finish("author");
	await team.waitForIdle();
	team.enterParent("bash", { command: search })();
	assert.equal(team.epoch, 1);
});

test("read-only parent commands share reader leases without invalidating the candidate", async () => {
	const { team } = fixture();
	const reader = team.enterParent("read", {});
	try {
		for (const name of ["bash", "powershell"]) {
			const done = team.enterParent(name, { command: "git diff --stat" });
			done();
			assert.equal(team.epoch, 0);
			assert.throws(() => team.enterParent(name, { command: "npm test" }), /busy/);
		}
	} finally { reader(); }
	team.enterParent("bash", { command: "git log -1" })();
	assert.equal(team.epoch, 0);
	team.enterParent("bash", { command: "npm test" })();
	assert.equal(team.epoch, 1);
	await team.drain();
});

const verification = { requestId: "build-1", inputs: ["src/a.ts"], expectedCheck: "unit suite", purpose: "verify",
	commands: [{ tool: "bash" as const, cwd: ".", command: "npm test" }] };
const request = { op: "post", post: { to: "coordinator", text: "test", kind: "verification_request", verification } } as const;

test("verification identities and outcomes cannot be supplied by workers", () => {
	for (const key of ["taskId", "criterionId", "criterionVersion", "candidateId", "verificationId", "status", "stable", "mixed", "failureKind", "attribution"])
		assert.throws(() => requestFor({ ...verification, [key]: "pass" }, "id", "team", 1), /Invalid/);
});

test("external verification files use only the trusted host mode and never expand shell cwd", () => {
	for (const path of ["../ref/input", "/ref/file", "D:/Reference Data/input"]) {
		const spec = { ...verification, inputs: [path] };
		for (const mode of ["host-write", "host-auto", "host-restricted"] as const)
			assert.deepEqual(requestFor(spec, "id", "team", 1, mode).inputs, [path]);
		for (const mode of ["read-only", "sandbox-write", undefined] as const)
			assert.throws(() => requestFor(spec, "id", "team", 1, mode), /VERIFICATION_INPUT/);
		assert.throws(() => requestFor({ ...spec, commands: [{ ...spec.commands[0], cwd: path }] }, "id", "team", 1, "host-write"), /VERIFICATION_CWD/);
	}
	for (const path of [" ", "a\0b"])
		assert.throws(() => requestFor({ ...verification, inputs: [path] }, "id", "team", 1, "host-write"), /VERIFICATION_INPUT/);
});

const blockedPost = { op: "post", post: { kind: "blocked", to: "coordinator", text: "config outside scope" } } as const;
const resolvedPost = { op: "post", post: { kind: "resolved", to: "coordinator", text: "used local fixture" } } as const;

test("two scope returns survive a note, a new wave, an empty inbox and compaction without parking either worker", async t => {
	const { team, accept, finish, prompts } = fixture();
	t.after(() => team.drain());
	team.selectTask("deliver both scopes");
	accept(member("tests", undefined, true), { ...reviewer, name: "check1", workerId: "id-check1" as Member["workerId"] });
	await tick();
	const first = team.board("id-tests", blockedPost);
	const initial = JSON.parse(team.read());
	team.read(initial.cursor);
	team.post({ to: "tests", kind: "note", text: "I'll integrate the configuration" });
	assert.equal(team.status("tests").state, "working");
	assert.equal(team.active(), 1);
	team.board("id-tests", { op: "post", post: { to: "coordinator", kind: "note", text: "tests ready" } });
	finish("tests", { status: "blocked", text: "partial", cold: true });
	await team.waitForIdle();
	assert.equal(team.status("check1").state, "killed");
	assert.equal(team.status("tests").reason, "handed_off");
	assert.equal(team.status("tests").state, "hibernated");
	assert.equal(team.outcome("tests"), undefined);
	assert.equal(team.activity.counts.blocked, 0);
	team.read(JSON.parse(team.read()).cursor);
	team.wake.acknowledge(team.wake.snapshot());
	accept(member("surface", undefined, true), reviewer);
	await tick();
	const second = team.board("id-surface", { op: "post", post: { ...blockedPost.post, text: "controller outside scope" } });
	finish("surface", { status: "blocked", text: "no edits", cold: true });
	await team.waitForIdle();
	const page = JSON.parse(team.read());
	assert.equal(team.activity.counts.blocked, 1, "reading the page without a cursor does not confirm receipt");
	assert.equal(team.status("review").state, "killed");
	team.read(page.cursor);
	assert.equal(team.activity.counts.blocked, 0);
	assert.equal(team.status("surface").reason, "handed_off");
	assert.equal(team.activity.counts.done, 0);
	assert.equal(team.unfinished, true, "pending coordinator work still counts at shutdown");
	assert.equal(team.canReplan, true);
	team.wake.acknowledge(team.wake.snapshot());
	accept(member("independent"));
	await tick();
	finish("independent");
	await team.waitForIdle();
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(team.requestWait(), "no_active_work");
	assert.deepEqual(JSON.parse(team.read()).messages, []);
	team.coordination.handoff();
	assert.match(team.coordination.checkpoint([{ toolName: "swarm" } as import("@super-pi/ai").ToolResultMessage], true)!, /compaction/);
	const context = JSON.parse(team.coordinationContext());
	assert.deepEqual(context.decisions.map((d: any) => [d.name, d.blockerId, d.issue, d.skippedReview]),
		[["tests", first, "config outside scope", "check1"], ["surface", second, "controller outside scope", "review"]]);
	assert.equal(prompts.length, 3, "no automatic retry or paid replacement review");
	assert.equal(team.status("tests").owner, "coordinator");
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const panel = new SwarmPanel(team, { terminal: { rows: 24 }, requestRender() {} } as unknown as import("@super-pi/tui").TUI, () => {});
	assert.match(panel.render(120).join(""), /主控待处理.*未执行审查 check1.*config outside scope/);
	assert.equal(team.decide("takeover", "tests", first).skippedReview, "check1");
	assert.doesNotMatch(panel.render(120).join(""), /未执行审查 check1/);
	panel.close();
	assert.equal(team.decide("resume", "surface", second, "independent static report").skippedReview, "review");
	await tick();
	assert.equal(team.status("surface").state, "working");
	assert.equal(prompts.length, 4);
	assert.equal(JSON.parse(team.coordinationContext()).decisions, undefined);
	finish("surface");
	await team.waitForIdle();
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(team.unfinished, false);
});

test("an older page cannot transfer a replacement block, an approval or a verification", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("unrelated work");
	accept(member("reader"), member("permission"), reviewer);
	await tick();
	team.board("id-reader", blockedPost);
	team.board("id-permission", { op: "post", post: { ...blockedPost.post, kind: "approval" } });
	team.board("id-review", request);
	const page = JSON.parse(team.read());
	const newer = team.board("id-reader", blockedPost);
	for (const name of ["reader", "permission", "review"]) finish(name, { status: "blocked", text: "paused" });
	await team.waitForIdle();
	const next = JSON.parse(team.read(page.cursor));
	assert.equal(team.status("reader").blockerId, newer);
	assert.equal(team.status("reader").reason, "blocked");
	team.read(next.cursor);
	assert.equal(team.status("reader").reason, "handed_off");
	assert.equal(team.status("permission").blocker, "approval");
	assert.equal(team.status("review").blocker, "verification");
	assert.equal(team.pendingChecks().length, 1);
	team.selectTask("different goal");
	assert.doesNotMatch(team.coordinationContext(), /config outside scope/);
	assert.equal(team.status("reader").blockerId, newer);
});

test("a live author can clear just its own blocker before handing off to review", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("build coverage");
	accept(member("author", undefined, true), reviewer);
	await tick();
	const first = team.board("id-author", blockedPost);
	const snapshot = team.wake.snapshot();
	const note = JSON.parse(team.post({ kind: "note", to: "author", text: "use fixture" }));
	assert.equal(note.blockerId, first);
	assert.match(note.guidance, /resume.*takeover/);
	assert.equal(team.status("author").blockerId, first);
	const second = team.board("id-author", blockedPost);
	assert.throws(() => team.decide("takeover", "author", first), /matching/);
	team.wake.acknowledge(snapshot);
	assert.deepEqual(team.wake.snapshot().map(w => w.id), [second]);
	team.board("id-author", resolvedPost);
	assert.equal(team.wake.hasPending, false);
	assert.throws(() => team.board("id-author", resolvedPost), /NO_BLOCK/);
	assert.deepEqual(JSON.parse(team.read()).messages.map((m: any) => m.kind), ["blocked", "blocked", "resolved"]);
	finish("author", { status: "waiting", text: "tests ready" });
	await tick();
	assert.equal(team.status("review").state, "working");
	assert.equal(team.status("author").blockerId, undefined);
});

for (const when of ["active", "waiting", "cold"]) test("takeover keeps leases and accepts only the current issue while " + when, async t => {
	const { team, accept, finish, prompts } = fixture();
	t.after(() => team.drain());
	team.selectTask("build tests");
	accept(member("author", undefined, true), reviewer);
	await tick();
	const id = team.board("id-author", blockedPost);
	if (when === "active") {
		assert.equal(team.decide("takeover", "author", id).state, "working");
		assert.equal(team.active(), 1);
		assert.throws(() => team.enterParent("bash", { command: "npm test" }), /busy/);
	}
	finish("author", { status: "blocked", text: "incomplete", cold: when === "cold" ? true : undefined });
	await team.waitForIdle();
	if (when !== "active") {
		assert.equal(team.activity.rows.get("id-author")?.issue, "config outside scope");
		team.decide("takeover", "author", id);
	}
	assert.equal(team.activity.rows.get("id-author")?.issue, undefined);
	assert.equal(team.status("author").reason, "handed_off");
	assert.equal(team.status("review").state, "killed");
	assert.equal(team.outcome("author"), undefined);
	assert.equal(team.activity.counts.blocked, 0);
	assert.equal(prompts.length, 1);
	assert.throws(() => team.decide("resume", "author", id, "old"), /matching/);
	team.post({ kind: "work", to: "author", text: "tests only" });
	await tick();
	assert.equal(prompts.length, 2);
	const next = team.board("id-author", blockedPost);
	assert.notEqual(next, id);
	assert.throws(() => team.decide("takeover", "author", id), /matching/);
	assert.equal(team.status("author").blockerId, next);
});

test("taking over before yield preserves the cancelled review without reopening the decision", async t => {
	const { team, accept, finish, prompts } = fixture();
	t.after(() => team.drain());
	team.selectTask("build tests");
	accept(member("author", undefined, true), reviewer);
	await tick();
	const id = team.board("id-author", blockedPost);
	team.decide("takeover", "author", id);
	assert.equal(team.status("author").skippedReview, undefined);
	assert.equal(team.status("review").queueReason, "dependency");
	finish("author", { status: "blocked", text: "incomplete", cold: true });
	await team.waitForIdle();
	assert.equal(team.status("review").state, "killed");
	assert.equal(team.status("author").skippedReview, "review");
	assert.equal(team.status("author").blockerId, undefined);
	assert.equal(team.inspect("author").skippedReview, "review");
	assert.equal(team.activity.counts.blocked, 0);
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const panel = new SwarmPanel(team, { terminal: { rows: 24 }, requestRender() {} } as unknown as import("@super-pi/tui").TUI, () => {});
	assert.match(panel.render(120).join(""), /未执行审查 review/);
	panel.close();
	team.coordination.handoff();
	assert.match(team.coordination.checkpoint([{ toolName: "swarm" } as import("@super-pi/ai").ToolResultMessage], true)!, /compaction/);
	const context = JSON.parse(team.coordinationContext());
	assert.equal(context.decisions, undefined);
	assert.deepEqual(context.skippedReviews, [{ name: "review", author: "author", state: "pending" }]);
	assert.equal(prompts.length, 1);
	team.post({ kind: "work", to: "author", text: "new work" });
	await tick();
	assert.equal(team.status("author").skippedReview, undefined);
	assert.deepEqual(JSON.parse(team.coordinationContext()).skippedReviews, context.skippedReviews);
	team.selectTask("different goal");
	assert.equal(JSON.parse(team.coordinationContext()).skippedReviews, undefined);
});

for (const state of ["working", "waiting", "cold"]) test("coordinator scope revision survives " + state + " and stays inside the original grant", async t => {
	const { team, accept, finish, starts } = fixture();
	t.after(() => team.drain());
	team.selectTask("update layout");
	const author = member("author", undefined, true);
	accept(author);
	await tick();
	const id = team.board(author.workerId, blockedPost);
	if (state !== "working") {
		finish("author", { status: "blocked", text: "needs another file", cold: state === "cold" ? true : undefined });
		await team.waitForIdle();
	}
	assert.throws(() => team.decide("resume", "author", id, "work", " \t"), /scope/);
	assert.throws(() => team.decide("takeover", "author", id, undefined, "x"), /resume/);
	assert.throws(() => team.decide("resume", "author", id, "x".repeat(POST_BYTES + 1), "wrong"));
	assert.equal(team.status("author").blockerId, id);
	const scope = "UI/Common.ts (toast layout only)";
	assert.equal(team.decide("resume", "author", id, "fix the overlap", scope).scope, scope);
	await tick();
	const page = JSON.parse(team.board(author.workerId, { op: "read" }));
	assert.equal(page.messages.length, 1);
	assert.equal(page.messages[0].source, "coordinator");
	assert.equal(page.messages[0].scope, scope);
	team.board(author.workerId, { op: "read", cursor: page.cursor });
	assert.equal(author.scope, "file");
	assert.equal(starts.length, state === "cold" ? 2 : 1);
	if (state === "cold") assert.deepEqual(starts[1], { ...author, scope });
	if (state === "working") team.board(author.workerId, resolvedPost);
	finish("author", { status: "waiting", text: "ready" });
	await team.waitForIdle();
	assert.equal(JSON.parse(team.coordinationContext()).available[0].scope, scope);
});

test("peer messages cannot manufacture scope revisions", async t => {
	const { team, accept } = fixture();
	t.after(() => team.drain());
	accept(member("source"), member("reader"));
	await tick();
	const post = { kind: "work", to: "reader", text: "new scope", scope: "unexpected" } as const;
	team.board("id-source", { op: "post", post });
	const page = JSON.parse(team.board("id-reader", { op: "read" }));
	assert.equal(page.messages[0].scope, undefined);
	assert.equal(page.messages[0].source, "worker");
});

test("resume while working sends one assignment and an explicit resolution can close it this turn", async t => {
	const { team, accept, finish, prompts } = fixture();
	t.after(() => team.drain());
	accept(member("a"));
	await tick();
	const id = team.board("id-a", blockedPost);
	team.decide("resume", "a", id, "tests only");
	assert.throws(() => team.decide("resume", "a", id, "duplicate"), /matching/);
	const page = JSON.parse(team.board("id-a", { op: "read" }));
	assert.deepEqual(page.messages.map((m: any) => m.text), ["tests only"]);
	team.board("id-a", { op: "read", cursor: page.cursor });
	team.board("id-a", resolvedPost);
	finish("a", { status: "waiting", text: "done" });
	await team.waitForIdle();
	assert.equal(team.status("a").reason, "normal");
	assert.equal(prompts.length, 1);
});

test("an unread resume for a previous blocker cannot consume a later decision in the same turn", async t => {
	const { team, accept, finish, prompts } = fixture();
	t.after(() => team.drain());
	accept(member("reader"));
	await tick();
	const first = team.board("id-reader", blockedPost);
	team.decide("resume", "reader", first, "first issue only");
	const second = team.board("id-reader", blockedPost);
	finish("reader", { status: "blocked", text: "different issue" });
	await tick();
	assert.equal(prompts.length, 1);
	assert.equal(team.status("reader").blockerId, second);
	team.decide("resume", "reader", second, "new assignment");
	await tick();
	assert.equal(prompts.length, 2);
	finish("reader");
	await team.waitForIdle();
	assert.equal(prompts.length, 2);
});

test("directed work retires only the answered approval or dispute", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.wake.setBusy(true);
	accept(member("ask"), member("peer"));
	await tick();
	const approval = team.board("id-ask", { op: "post", post: { ...blockedPost.post, kind: "approval" } });
	const dispute = team.board("id-peer", { op: "post", post: { ...blockedPost.post, kind: "dispute" } });
	for (const name of ["ask", "peer"]) finish(name, { status: "blocked", text: "decision required" });
	await tick();
	team.read(JSON.parse(team.read()).cursor);
	team.post({ to: "ask", kind: "note", text: "received" });
	const pending = () => team.wake.snapshot().filter(item => item.kind === "escalation").map(item => item.id);
	assert.deepEqual(pending(), [approval, dispute]);
	team.post({ to: "ask", kind: "work", text: "use local data" });
	assert.deepEqual(pending(), [dispute]);
	team.post({ to: "peer", kind: "work", text: "check the caller" });
	await tick();
	for (const name of ["ask", "peer"]) finish(name);
	await team.waitForIdle();
	assert.deepEqual(pending(), []);
});

test("self resolution cannot discard approvals, disputes or verification", async t => {
	const { team, accept } = fixture();
	t.after(() => team.drain());
	accept(member("approval"), member("dispute"), reviewer);
	await tick();
	for (const kind of ["approval", "dispute"] as const) {
		const sender = "id-" + kind;
		const id = team.board(sender, { op: "post", post: { ...blockedPost.post, kind } });
		assert.throws(() => team.board(sender, blockedPost), /NO_BLOCK/);
		assert.throws(() => team.board(sender, resolvedPost), /NO_BLOCK/);
		assert.throws(() => team.decide("takeover", kind, id), /matching/);
	}
	const check = team.board("id-review", request);
	assert.throws(() => team.board("id-review", resolvedPost), /NO_BLOCK/);
	assert.throws(() => team.decide("takeover", "review", check), /matching/);
});

for (const action of ["resume", "takeover"] as const) test("declining a check via " + action + " releases exactly one decision without execution", async t => {
	const { team, accept, finish, prompts } = fixture();
	t.after(() => team.drain());
	team.selectTask("release");
	accept(reviewer, member("reader"));
	await tick();
	const id = team.board("id-review", request);
	finish("review", { status: "blocked", text: "review", cold: true });
	finish("reader", { status: "waiting", text: "available" });
	await team.waitForIdle();
	assert.equal(team.status("review").blockerId, id);
	assert.equal(team.unfinished, true);
	assert.equal(team.canReplan, true);
	assert.match(JSON.parse(team.post({ kind: "note", to: "review", text: "wrong path" })).guidance, /resume.*takeover/);
	assert.throws(() => team.decide("resume", "review", id, "\x01".repeat(POST_BYTES)), /capacity/);
	assert.equal(team.pendingChecks().length, 1);
	assert.throws(() => team.decide("takeover", "review", verification.requestId), /matching/);
	team.invalidate();
	assert.equal(team.pendingChecks()[0].stale, true);
	team.decide(action, "review", id, action === "resume" ? "static review only" : undefined);
	assert.equal(team.wake.snapshot().some(w => w.id === id), false);
	assert.equal(team.pendingChecks().length, 0);
	assert.equal(team.activity.checks, 0);
	assert.equal(team.activity.counts.blocked, 0);
	team.invalidate();
	const result = await team.verify(verification.requestId, verification.commands, async () => assert.fail("executed"), new AbortController().signal);
	assert.equal(result.status, "rejected");
	assert.deepEqual(result.checks, []);
	assert.equal(result.verificationId, undefined);
	assert.deepEqual(team.checkStatus(verification.requestId).evidence?.commands, ["not_run"]);
	await tick();
	if (action === "takeover") {
		assert.equal(prompts.length, 2);
		assert.equal(team.status("review").reason, "handed_off");
		assert.equal(team.unfinished, false);
		team.post({ kind: "work", to: "review", text: "new work" });
		await tick();
	}
	assert.equal(prompts.length, 3);
	const page = JSON.parse(team.board("id-review", { op: "read" }));
	const reply = page.messages.find((m: any) => m.kind === "verification_result");
	assert.equal(reply.verification.status, "rejected");
	assert.match(reply.text, action === "resume" ? /static review only/ : /took over/);
	assert.equal(JSON.parse(team.board("id-review", request)).status, "rejected");
	team.board("id-review", { op: "read", cursor: page.cursor });
	const next = team.board("id-review", { op: "post", post: { ...request.post, verification: { ...verification, requestId: "corrected" } } });
	finish("review", { status: "blocked", text: "waiting" });
	await team.waitForIdle();
	assert.throws(() => team.decide(action, "review", id, "late"), /matching/);
	assert.equal(team.status("review").blockerId, next);
	team.postBatch([{ name: "reader", text: "independent investigation" }]);
	await tick();
	assert.equal(team.active(), 1);
	assert.equal(team.canReplan, false);
	assert.equal(team.activity.checks, 1);
});

test("declining a second verifier never drops the first verifier's exclusive execution", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(reviewer, { ...member("other"), capability: "verifier" });
	await tick();
	const first = team.board("id-review", request);
	const second = team.board("id-other", { op: "post", post: { ...request.post, verification: { ...verification, requestId: "other" } } });
	for (const name of ["review", "other"]) finish(name, { status: "blocked", text: "check" });
	await team.waitForIdle();
	const gate = new Pending<void>();
	const running = team.verify(verification.requestId, verification.commands, async () => {
		await gate.promise;
		throw Error("denied");
	}, new AbortController().signal);
	try {
		assert.throws(() => team.decide("takeover", "review", first), /matching/);
		team.decide("takeover", "other", second);
		assert.equal(team.activity.checks, 1);
		assert.equal(team.activity.verifying, true);
		assert.equal(team.canReplan, false);
		assert.throws(() => team.enterParent("write", {}), /busy/);
	} finally { gate.resolve(); }
	assert.equal((await running).status, "blocked");
	assert.equal(team.activity.verifying, false);
});

test("Swarm panel observes without acknowledging, hides blind evidence and retains no closed view", async t => {
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	const { stripTerminalSequences, visibleWidth } = await import("@super-pi/tui");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("review the workspace");
	team.track({ sourceId: 1, name: "private-condition", kind: "exit_zero" });
	accept(reviewer, member("blind", "first"));
	await tick();
	const before = new SwarmPanel(team, { terminal: { rows: 24 }, requestRender() {} } as unknown as import("@super-pi/tui").TUI, () => {});
	before.handleInput("\x1b[B");
	before.handleInput("e");
	assert.match(before.render(100).join(""), /不能接收纠偏/);
	before.close();
	team.board("id-review", { op: "post", post: { to: "coordinator", kind: "note", text: "file.ts:3\x1b[2J\u202e" } });
	const page = JSON.parse(team.read());
	team.board("id-review", request);
	finish("review", { status: "blocked", text: "check" });
	finish("blind", { status: "done", text: "secret-finding.ts:42" });
	await team.waitForIdle();
	let renders = 0;
	const tui = { terminal: { rows: 24 }, requestRender() { renders++; } } as unknown as import("@super-pi/tui").TUI;
	const refs: WeakRef<object>[] = [];
	function cycle() {
		const panel = new SwarmPanel(team, tui, () => {});
		assert.match(panel.render(104).join(""), /file.ts:3/);
		panel.handleInput("\t");
		const frame = panel.render(104);
		const output = stripTerminalSequences(frame.join("\n"));
		assert.match(output, /file.ts:3/);
		assert.match(output, /verification_request.*unit suite/);
		assert.match(output, /上次覆盖 0\/1.*验收待确认/);
		assert.doesNotMatch(output, /secret-finding|private-condition|npm test|\u202e/);
		assert.doesNotMatch(frame.join(""), /\x1b\[2J/);
		refs.push(new WeakRef(panel), new WeakRef(frame));
		panel.dispose();
		panel.dispose();
	}
	for (let i = 0; i < 32; i++) cycle();
	assert.deepEqual(JSON.parse(team.read()), { ...page, remaining: 1 });
	assert.equal(team.pendingChecks().length, 1);
	assert.equal(renders, 32, "one explicit tab change per open, no redraw from initial seeding");
	if (globalThis.gc) {
		for (let i = 0; i < 6; i++) { await tick(); globalThis.gc(); }
		assert.equal(refs.filter(ref => ref.deref()).length, 0);
	}
	const panel = new SwarmPanel(team, tui, () => {});
	panel.handleInput("\x1b[B");
	assert.match(panel.render(100).join(""), /盲测尚未揭示/);
	panel.handleInput("e");
	assert.match(panel.render(100).join(""), /成员已结束/);
	team.reveal("first");
	assert.match(panel.render(100).join(""), /secret-finding.ts:42/);
	for (const width of [120, 84, 65, 40, 22, 8]) {
		const frame = panel.render(width);
		assert.ok(frame.length <= 23);
		for (const line of frame) assert.ok(visibleWidth(line) <= width, line);
	}
	await team.drain();
	assert.deepEqual(panel.render(100), []);
});

test("panel correction targets only the displayed check and never runs it", async t => {
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const { team, accept, finish } = fixture(2, 2, async () => true);
	t.after(() => team.drain());
	accept(reviewer);
	await tick();
	const panel = new SwarmPanel(team, { terminal: { rows: 24 }, requestRender() {} } as unknown as import("@super-pi/tui").TUI, () => {});
	for (const stale of [true, false]) {
		const requestId = stale ? "old" : "fresh";
		const id = team.board("id-review", { op: "post", post: { ...request.post, verification: { ...verification, requestId } } });
		finish("review", { status: "blocked", text: "check" });
		await team.waitForIdle();
		panel.handleInput("e");
		panel.acceptPaste("static only");
		assert.match(panel.render(100).join(""), /退回验证申请并唤醒/);
		if (stale) team.decide("takeover", "review", id);
		panel.handleInput("\r");
		if (stale) {
			assert.match(panel.render(100).join(""), /事项已变更/);
			team.post({ kind: "work", to: "review", text: "new" });
		}
		await tick();
		assert.equal(team.checkStatus(requestId).result?.status, "rejected");
		const page = JSON.parse(team.board("id-review", { op: "read" }));
		assert.equal(page.messages.some((m: any) => m.text === "static only"), !stale);
		team.board("id-review", { op: "read", cursor: page.cursor });
	}
});

test("Swarm panel failures cannot reject an accepted letter or prevent drain", async () => {
	const { team, accept } = fixture();
	accept(member("one"));
	await tick();
	let closed = 0;
	const broken = {
		changed() {},
		notice() { throw Error("broken view"); },
		close() { closed++; throw Error("already gone"); },
	};
	team.attach(broken);
	const id = team.post({ to: "one", kind: "note", text: "only once" });
	assert.equal(closed, 1);
	const page = JSON.parse(team.board("id-one", { op: "read" }));
	assert.deepEqual(page.messages.map((item: { id: string }) => item.id), [id]);
	team.attach({ ...broken, notice() {} });
	await team.drain();
	assert.equal(closed, 2);
	assert.equal(team.resident, 0);
});

test("Swarm panel keeps invisible notes off the render path and shows them on navigation", async t => {
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const { team, accept } = fixture();
	t.after(() => team.drain());
	accept(member("one"), member("two"));
	await tick();
	let renders = 0;
	const tui = { terminal: { rows: 24 }, requestRender() { renders++; } } as unknown as import("@super-pi/tui").TUI;
	const panel = new SwarmPanel(team, tui, () => {});
	const frame = panel.render(100);
	for (let i = 0; i < 80; i++) {
		team.post({ to: "one", kind: "note", text: "inbox-" + i });
		assert.equal(panel.render(100), frame);
	}
	team.board("id-two", { op: "post", post: { kind: "note", to: "coordinator", text: "peer-report" } });
	assert.equal(renders, 0);
	assert.equal(panel.render(100), frame);
	team.board("id-one", { op: "post", post: { kind: "note", to: "coordinator", text: "selected-report" } });
	assert.equal(renders, 1);
	assert.match(panel.render(100).join(""), /selected-report/);
	panel.handleInput("\x1b[B");
	assert.match(panel.render(100).join(""), /peer-report/);
	panel.handleInput("\t");
	assert.match(panel.render(100).join(""), /inbox-79/);
	const before = renders;
	team.post({ to: "one", kind: "note", text: "timeline-visible" });
	team.post({ to: "one", kind: "note", text: "timeline-latest" });
	assert.equal(renders, before + 1);
	const history = panel.render(100).join("\n");
	assert.match(history, /timeline-visible/);
	assert.ok(history.indexOf("timeline-latest") < history.indexOf("timeline-visible"));
	assert.match(history, /最近 64 条/);
	const narrow = panel.render(22);
	assert.match(narrow[2], /timeline-latest/);
	panel.handleInput("\x1b[B");
	assert.match(panel.render(22)[2], /timeline-visible/);
	panel.handleInput("\x1b[A");
	assert.deepEqual(panel.render(22), narrow);
	panel.dispose();
});

test("Swarm panel steers one member, coalesces state and requires visible kill confirmation", async t => {
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const { team, accept, finish, events } = fixture(2, 2, async () => true);
	t.after(() => team.drain());
	let renders = 0;
	const tui = { terminal: { rows: 20 }, requestRender() { renders++; } } as unknown as import("@super-pi/tui").TUI;
	const panel = new SwarmPanel(team, tui, () => {});
	panel.render(100);
	accept(member("one"), member("two"));
	await tick();
	finish("one", { status: "waiting", text: "ready" });
	finish("two", { status: "waiting", text: "ready" });
	await team.waitForIdle();
	assert.equal(renders, 1);
	const frame = panel.render(100);
	assert.match(frame.join(""), /waiting/);
	for (let i = 0; i < 20_000; i++) assert.equal(panel.render(100), frame);
	panel.handleInput("\x1b[200~k\r\x1b[201~");
	assert.equal(team.resident, 2);
	panel.handleInput("e");
	panel.render(100);
	panel.acceptPaste("recheck file.ts:6");
	panel.render(100);
	panel.handleInput("\r");
	await tick();
	assert.equal(team.active(), 1);
	const inbox = JSON.parse(team.board("id-one", { op: "read" }));
	assert.equal(inbox.messages.length, 1);
	assert.equal(inbox.messages[0].text, "recheck file.ts:6");
	assert.equal(inbox.messages[0].user_input, false);
	assert.equal(events.filter(e => e === "turn two").length, 1);
	panel.handleInput("k");
	panel.handleInput("\r");
	assert.equal(team.active(), 1);
	assert.match(panel.render(100).join(""), /确认终止 one/);
	panel.handleInput("\r");
	await tick();
	assert.equal(team.status("one").state, "killed");
	assert.equal(team.status("two").state, "waiting");
	for (let i = 0; i < 80; i++) team.post({ kind: "note", to: "two", text: "sequence-" + i });
	panel.handleInput("\t");
	const timeline = panel.render(100).join("\n");
	assert.match(timeline, /最近 64 条/);
	assert.match(timeline, /sequence-79/);
	assert.doesNotMatch(timeline, /sequence-0\b/);
	panel.close();
	assert.equal(team.resident, 1);
});

test("an unacknowledged coordinator page exposes its tail and cannot hide a pending check", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept({ ...member("v"), capability: "verifier" });
	await tick();
	team.board("id-v", { op: "post", post: { kind: "note", to: "coordinator", text: "reviewing" } });
	const first = JSON.parse(team.read());
	assert.equal(first.remaining, 0);
	assert.match(first.ack, /cursor/);
	team.board("id-v", request);
	assert.deepEqual(team.pendingChecks(), []);
	finish("v", { status: "blocked", text: "check" });
	await team.waitForIdle();
	assert.deepEqual(JSON.parse(team.read()), { ...first, remaining: 1 });
	const pending = team.pendingChecks();
	assert.deepEqual(pending, [{ requestId: verification.requestId, name: "v", targetEpoch: 0 }]);
	const check = team.checkStatus(pending[0].requestId);
	assert.deepEqual(check.request.commands, verification.commands);
	assert.deepEqual(JSON.parse(team.read()), { ...first, remaining: 1 });
	const next = JSON.parse(team.read(first.cursor));
	assert.equal(next.remaining, 0);
	assert.equal(next.messages.length, 1);
	assert.equal(next.messages[0].kind, "verification_request");
	assert.deepEqual(next.messages[0].verification, check.request);
	assert.deepEqual(JSON.parse(team.read(first.cursor)), next);
	assert.deepEqual(JSON.parse(team.read(next.cursor)), { messages: [], remaining: 0 });
	assert.deepEqual(team.pendingChecks(), pending);
	team.kill("v");
	await team.waitForIdle();
	assert.deepEqual(team.pendingChecks(), []);
});

for (const scenario of ["stable", "changed", "denied", "drift", "late", "nonzero", "readonly", "prefix", "partial", "binary window", "unsupported file",
	"startup", "policy", "incomplete", "toolError", "observerError", "agent", "custom-shell", "unknown", "cleanup", "unobserved"]) {
	test("host verification preserves real observations without replay: " + scenario, async () => {
		const { team, accept, finish } = fixture();
		accept({ ...member("v"), capability: "verifier" });
		await tick();
		const commands = scenario === "readonly" || scenario === "prefix" ?
			[{ ...verification.commands[0], command: "git diff --stat" }] : verification.commands;
		const operation = { ...request, post: { ...request.post, verification: { ...verification, commands } } };
		team.board("id-v", operation);
		assert.match(team.board("id-v", operation), /pending/);
		assert.throws(() => team.board("id-v", { op: "post", post: { ...request.post,
			verification: { ...verification, purpose: "different" } } }), /already in use/);
		assert.equal(team.wake.snapshot().length, 0);
		finish("v", { status: "blocked", text: "check", cold: scenario === "stable" ? true : undefined });
		await team.waitForIdle();
		if (scenario === "stable") assert.equal(team.status("v").state, "hibernated");
		assert.equal(team.active(), 0);
		assert.equal(team.wake.snapshot()[0].kind, "escalation");
		assert.equal(JSON.parse(team.read()).messages[0].verification.targetEpoch, 0);
		if (scenario === "late") team.invalidate();
		let calls = 0, disposed = 0;
		const inputIssue = scenario === "partial" ? "incomplete read" :
			scenario === "binary window" ? "requires a complete binary fingerprint" :
			scenario === "unsupported file" ? "requires a supported regular file" : undefined;
		const readDetails = scenario === "partial" ? { window: { cursor: "next" } } :
			scenario === "binary window" ? { window: { binary: true } } :
			scenario === "unsupported file" ? { verificationDigest: "unsupported" } : {};
		const channel: VerificationChannel = {
			async execute(name) {
				assert.throws(() => team.enterParent("write", {})(), /busy/);
				const read = name === "read";
				if (!read) {
					calls++;
					if (scenario === "drift") team.invalidate();
					if (scenario === "denied") throw Error("denied");
					if (scenario === "policy" || scenario === "startup") return {
						role: "toolResult", toolName: name, toolCallId: name, timestamp: 1, isError: true,
						executionStatus: "not_executed", content: [{ type: "text", text: scenario === "policy" ? "[POLICY_BLOCKED] denied" : "missing" }],
						details: scenario === "policy" ? {} : { shellExecution: { version: 1, producer: "local-shell", started: false,
							executionStatus: "start_failed", sideEffects: "none", retryGuidance: "fresh_request",
							cwd: "fixture", exitCode: null, signal: null, termination: "not_started",
							output: { complete: true, log: "not_needed", cleanup: "not_needed", tailTruncated: false } } },
					};
				}
				return { role: "toolResult", toolName: name, toolCallId: name, timestamp: 1,
					isError: !read && ["incomplete", "toolError", "observerError"].includes(scenario),
					content: [{ type: "text", text: read ? scenario === "changed" && calls ? "b" : "a" :
						scenario === "incomplete" ? "[SHELL_OUTPUT_INCOMPLETE]" : "x".repeat(10000) }],
					details: read ? readDetails :
						{ sandbox: true, shellExecution: { version: 1, producer: ["agent", "custom-shell", "unknown"].includes(scenario) ? scenario : "local-shell", started: true,
						executionStatus: "exited", sideEffects: "unknown", retryGuidance: "inspect_before_retry",
						cwd: "fixture", exitCode: ["nonzero", "custom-shell", "unobserved"].includes(scenario) ? 3 : 0, signal: null, termination: "exit",
						observationError: scenario === "observerError" ? "failed" : undefined,
						output: { complete: scenario === "unobserved" ? "unknown" : scenario !== "incomplete", log: "not_needed",
							cleanup: scenario === "cleanup" ? "failed" : "not_needed", tailTruncated: false } } } } as any;
			},
			async dispose() { disposed++; },
		};
		const signal = new AbortController().signal;
		await assert.rejects(team.verify("build-1", [], async () => channel, signal), /exact/);
		const run = () => team.verify("build-1", commands, async () => channel, signal, () => scenario === "prefix");
		const result = await run();
		assert.deepEqual(team.pendingChecks(), []);
		assert.equal(result.status, ["stable", "readonly", "prefix"].includes(scenario) ? "unverified" :
			inputIssue || ["policy", "startup", "denied", "incomplete", "toolError", "observerError", "agent", "custom-shell", "unknown", "cleanup", "unobserved"].includes(scenario) ? "blocked" :
			scenario === "nonzero" ? "failed" : "stale");
		assert.equal(result.startEpoch, scenario === "late" ? 1 : 0);
		const { evidence } = team.checkStatus("build-1");
		assert.equal(evidence?.stable, false);
		assert.equal(evidence.recordedStatus, result.status);
		assert.equal(evidence.candidateId === null, !!inputIssue || scenario === "late");
		assert.equal(result.taskId, team.summary().taskId);
		if (scenario === "changed") assert.equal(evidence.applicability, "inputs_changed");
		if (scenario === "startup" || scenario === "policy") {
			assert.deepEqual(evidence.commands, ["blocked"]);
			assert.equal(result.checks[0].sideEffects, "none");
			assert.throws(() => team.classifyFailure("build-1", "implementation", "guess"), /nonzero/);
		}
		if (scenario === "denied") assert.equal(result.checks[0].sideEffects, "unknown");
		assert.equal(result.failureKind, inputIssue ? "input_unavailable" :
			scenario === "drift" ? "workspace_changed" :
			scenario === "changed" ? "inputs_changed" : scenario === "policy" ? "policy_denied" :
			scenario === "startup" ? "start_failed" : scenario === "nonzero" ? "command_failed" :
			scenario === "cleanup" ? "cleanup_failed" : scenario === "observerError" ? "observation_failed" :
			scenario === "incomplete" || scenario === "unobserved" ? "output_incomplete" : result.status === "blocked" ? "execution_unknown" : undefined);
		if (inputIssue || scenario === "late") assert.deepEqual(evidence.commands, ["not_run"]);
		if (scenario === "custom-shell" || scenario === "unobserved") {
			assert.deepEqual(evidence.commands, ["exit_nonzero"]);
			assert.equal(team.summary().verificationHistory, undefined);
		}
		if (["incomplete", "toolError", "observerError", "agent", "unknown", "cleanup"].includes(scenario))
			assert.deepEqual(evidence.commands, ["unconfirmed"]);
		if (inputIssue) {
			assert.ok(result.diagnostic!.includes(inputIssue + " before checks"));
			assert.ok(result.diagnostic!.includes(verification.inputs[0]));
			assert.equal(result.checks.length, 0);
		}
		if (scenario === "late") assert.match(result.diagnostic!, /new requestId/);
		assert.equal(result.endEpoch, scenario === "readonly" || inputIssue ? 0 : scenario === "drift" ? 2 : 1);
		assert.equal(await run(), result);
		assert.equal(calls, scenario === "late" || inputIssue ? 0 : 1);
		assert.equal(disposed, scenario === "late" ? 0 : 1);
		if (["incomplete", "toolError", "observerError"].includes(scenario)) {
			assert.equal(result.checks[0].exitCode, 0);
			assert.equal(result.checks[0].toolError, true);
			assert.equal(result.checks[0].outputComplete, scenario !== "incomplete");
			assert.equal(result.checks[0].truncated, true);
		}
		if (inputIssue) {
			team.invalidate();
			const stale = team.checkStatus("build-1");
			assert.equal(stale.result?.status, "stale");
			assert.equal(stale.evidence?.recordedStatus, "blocked");
			assert.equal(stale.evidence?.recordedDiagnostic, result.diagnostic);
			assert.equal(stale.evidence?.applicability, "workspace_changed");
		}
		if (scenario === "stable") {
			assert.equal(result.checks[0].exitCode, 0);
			assert.equal(result.checks[0].truncated, true);
			assert.equal(result.inputDigest, result.endDigest);
			team.invalidate();
			assert.equal(team.checkStatus("build-1").result?.status, "stale");
			assert.equal((await run()).status, "stale");
			assert.equal(calls, 1);
		}
		await tick();
		const inbox = JSON.parse(team.board("id-v", { op: "read" }));
		assert.equal(inbox.messages[0].kind, "verification_result");
		assert.deepEqual(inbox.messages[0].verification, result);
		await team.drain();
	});
}

test("blind submissions are sealed and stay private until everyone submits or exits", async () => {
	const { team, accept, finish } = fixture(12, 2);
	accept(member("one", "first"), member("two", "first"), member("three", "first"));
	await tick();
	assert.equal(team.active(), 2);
	assert.throws(() => accept(member("four"), member("late", "first")), /frozen/);
	assert.equal(team.size, 3);
	assert.throws(() => team.board("id-one", { op: "read" }), /inbox/);
	assert.throws(() => team.board("id-one", request), /shared verifier/);
	assert.throws(() => team.post({ to: "one", kind: "work", text: "look at this" }), /inbox/);
	finish("two");
	await tick();
	assert.equal(team.outcome("two"), undefined);
	assert.deepEqual(team.blindGroups(), [{ blindGroup: "first", remaining: 2, readyForReveal: false, revealed: false }]);
	const sealed = team.readMember("two");
	assert.deepEqual(sealed, team.readMember("three"));
	assert.match(JSON.stringify(sealed), /first.*reveal/);
	assert.doesNotMatch(JSON.stringify(sealed), /two|completed|workerId/);
	assert.deepEqual(team.wake.snapshot(), []);
	assert.throws(() => team.reveal("first"), /not ready/);
	team.kill("one");
	finish("three");
	await team.waitForIdle();
	assert.deepEqual(team.blindGroups(), [{ blindGroup: "first", remaining: 0, readyForReveal: true, revealed: false }]);
	assert.throws(() => team.readReveal("first", 3), /offset/);
	assert.equal(team.outcome("two"), undefined);
	const initial = team.reveal("Ｆirst");
	assert.deepEqual(team.blindGroups(), [{ blindGroup: "first", remaining: 0, readyForReveal: false, revealed: true }]);
	assert.equal(team.readMember("two"), initial[1]);
	assert.equal(team.reveal("first"), initial);
	assert.ok(Object.isFrozen(initial) && Object.isFrozen(initial[0]));
	assert.deepEqual(initial.map(x => x.exit), ["killed", "completed", "completed"]);
	assert.equal(initial[1].text, "two");
	assert.equal(team.wake.snapshot().filter(x => x.kind === "barrier").length, 1);
	await team.drain();
});

test("verification escalates only when the last competing reader has released its lease", async () => {
	const { team, accept, finish } = fixture();
	accept({ ...member("v"), capability: "verifier" }, member("reader"));
	await tick();
	team.board("id-v", request);
	finish("v", { status: "blocked", text: "" });
	await tick();
	assert.equal(team.wake.snapshot().length, 0);
	finish("reader");
	await team.waitForIdle();
	assert.deepEqual(team.wake.snapshot().map(item => item.kind), ["escalation"]);
	await team.drain();
});

test("killing the requester aborts the parent channel and keeps the write fence through cleanup", async () => {
	const { team, accept, finish } = fixture();
	accept({ ...member("v"), capability: "verifier" });
	await tick();
	team.board("id-v", request);
	finish("v", { status: "blocked", text: "" });
	await team.waitForIdle();
	const disposed = new Pending<void>();
	let lease: AbortSignal | undefined;
	const running = team.verify("build-1", verification.commands, async (_request, _check, signal) => {
		lease = signal;
		return {
			async execute() { return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(Error("stopped")))); },
			dispose() { return disposed.promise; },
		};
	}, new AbortController().signal);
	await tick();
	assert.deepEqual(team.pendingChecks(), []);
	team.kill("v");
	assert.ok(lease?.aborted);
	assert.throws(() => team.enterParent("write", {}), /busy/);
	disposed.resolve();
	await assert.rejects(running, /stopped/);
	await team.waitForIdle();
	assert.equal(team.checkStatus("build-1").state, "cancelled");
	assert.equal(team.epoch, 0);
	team.enterParent("read", {})();
	await team.drain();
});

test("only an explicit replacement clears the dock warning and its final handoff preserves the original failure", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("deliver menu");
	const original = member("first", undefined, true);
	accept(original);
	await tick();
	finish("first", { status: "failed", failure: "transient", diagnostic: { transport: "sse", maxRetries: 0, httpStatus: 502 } });
	await team.waitForIdle();
	const report = team.outcome("first");
	assert.equal(report?.exit, "failed");
	assert.deepEqual(team.status("first").diagnostic, report?.diagnostic);
	assert.equal(team.activity.rows.get(original.workerId)?.issue, "HTTP 502");
	assert.equal(team.activity.counts.failed, 1);
	accept(member("unrelated"));
	await tick();
	finish("unrelated");
	await team.waitForIdle();
	assert.equal(team.activity.counts.failed, 1);
	const second = { ...member("second", undefined, true), replaces: "FIRST" };
	assert.throws(() => accept(member("unused"), { ...member("bad"), replaces: "first" }), /same role/);
	assert.throws(() => accept(second, { ...member("dup", undefined, true), replaces: "first" }), /one shared/);
	assert.deepEqual(team.names(), ["first", "unrelated"]);
	assert.equal(JSON.parse(team.coordinationContext()).failures[0].name, "first");
	accept(second);
	assert.equal(team.status("first").replacedBy, "second");
	assert.equal(team.status("second").replaces, "first");
	assert.equal(team.activity.counts.reassigned, 1);
	assert.equal(team.activity.counts.failed, 0);
	assert.throws(() => team.recover("first", "not yet"), /hand off/);
	await tick();
	assert.throws(() => team.recover("first", "not yet"), /hand off/);
	assert.throws(() => accept({ ...member("other", undefined, true), replaces: "first" }), /one shared/);
	finish("second");
	await team.waitForIdle();
	assert.equal(team.status("first").recovery, "recovered");
	assert.equal(team.inspect("first").failure, "transient");
	assert.equal(team.readMember("first"), report);
	assert.equal(team.summary().failed, 1);
	assert.equal(team.summary().unhandledFailures, 0);
	assert.equal(team.activity.counts.recovered, 1);
	assert.equal(team.activity.counts.reassigned, 0);
	assert.equal(JSON.parse(team.coordinationContext()).failures, undefined);
	assert.throws(() => team.recover("first", "already done"), /unresolved/);
	team.selectTask("fresh goal");
	assert.equal(team.activity.counts.recovered, 0);
	assert.equal(team.status("first").recovery, "recovered");
});

test("a failed replacement reopens the chain, including after stop and quota, then a single success settles it", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("audit");
	accept(member("one"));
	await tick();
	finish("one", { status: "failed" });
	await team.waitForIdle();
	accept({ ...member("two"), replaces: "one" });
	await tick();
	finish("two", { status: "failed" });
	await team.waitForIdle();
	assert.equal(team.activity.counts.failed, 2);
	assert.equal(team.activity.counts.reassigned, 0);
	assert.equal(JSON.parse(team.coordinationContext()).failures.length, 1);
	assert.throws(() => accept({ ...member("dup1"), replaces: "one" }, { ...member("dup2"), replaces: "two" }), /one shared/);
	accept({ ...member("three"), replaces: "two" });
	await tick();
	team.kill("three");
	await team.waitForIdle();
	assert.equal(team.activity.counts.failed, 2);
	accept({ ...member("four"), replaces: "one" });
	await tick();
	finish("four", { status: "quota", failure: "rate_limit", diagnostic: { transport: "sse", maxRetries: 0, httpStatus: 429 } });
	await team.waitForIdle();
	assert.equal(team.activity.counts.failed, 2);
	assert.equal(team.status("four").diagnostic?.httpStatus, 429);
	accept({ ...member("five"), replaces: "two" });
	await tick();
	finish("five");
	await team.waitForIdle();
	assert.equal(team.activity.counts.recovered, 2);
	assert.equal(team.activity.counts.failed, 0);
	assert.equal(team.activity.counts.quota, 1);
	assert.equal(team.status("one").replacedBy, "five");
	assert.equal(team.status("two").recovery, "recovered");
});

test("a sleeping replacement needs explicit integration evidence and its next assignment is independent", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("integrate");
	accept(member("one"));
	await tick();
	finish("one", { status: "failed" });
	await team.waitForIdle();
	accept({ ...member("two"), replaces: "one" });
	await tick();
	finish("two", { status: "waiting", text: "ready for integration", cold: true });
	await team.waitForIdle();
	assert.equal(team.status("one").recovery, "reassigned");
	assert.equal(JSON.parse(team.coordinationContext()).failures[0].replacedBy, "two");
	assert.throws(() => team.recover("one", "  "), /evidence/);
	team.recover("one", "integration passed");
	assert.equal(team.status("one").recoveryEvidence, "integration passed");
	assert.equal(team.status("two").replaces, undefined);
	team.post({ to: "two", kind: "work", text: "next problem" });
	await tick();
	finish("two", { status: "failed" });
	await team.waitForIdle();
	assert.equal(team.status("one").recovery, "recovered");
	assert.equal(team.activity.counts.failed, 1);
	assert.equal(team.activity.counts.recovered, 1);
	team.recover("two", "integrated locally");
	assert.equal(team.activity.counts.failed, 0);
});

test("blind failures expose structured diagnostics only after reveal", async () => {
	const { team, accept, finish } = fixture();
	accept(member("a", "blind"), member("b", "blind"));
	await tick();
	finish("a", { status: "quota", failure: "rate_limit" });
	const diagnostic = { transport: "sse", maxRetries: 0, httpStatus: 503 } as const;
	finish("b", { status: "failed", failure: "transient", diagnostic });
	await team.waitForIdle();
	assert.equal(team.status("a").state, "failed");
	assert.equal(team.status("a").failure, undefined);
	assert.equal(team.inspect("b").failure, undefined);
	assert.equal(team.status("b").diagnostic, undefined);
	assert.equal(team.inspect("b").diagnostic, undefined);
	assert.equal(team.activity.rows.get("id-b")?.issue, undefined);
	assert.throws(() => team.recover("b", "unknown"), /reveal/);
	assert.throws(() => accept({ ...member("reader"), replaces: "b" }), /reveal/);
	assert.equal(team.outcome("a"), undefined);
	assert.deepEqual(team.reveal("blind").map(item => item.failure), ["rate_limit", "transient"]);
	assert.equal(team.status("a").failure, "rate_limit");
	assert.equal(team.inspect("b").failure, "transient");
	assert.deepEqual(team.status("b").diagnostic, diagnostic);
	assert.deepEqual(team.inspect("b").diagnostic, diagnostic);
	assert.deepEqual(team.outcome("b")?.diagnostic, diagnostic);
	assert.ok(Object.isFrozen(team.outcome("b")?.diagnostic));
	assert.equal(team.outcome("b")?.text, "");
	await team.drain();
});

test("revealed failures accept shared replacements or verified local completion without rewriting the blind results", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("collect observations");
	const checkpoint = () => team.coordination.checkpoint([{ toolName: "swarm" } as import("@super-pi/ai").ToolResultMessage], false);
	accept(member("audit", "first"), member("check", "first"), member("sealed", "second"));
	await tick();
	for (const name of ["audit", "check", "sealed"]) finish(name, { status: "failed" });
	await team.waitForIdle();
	assert.equal(JSON.parse(team.coordinationContext()).failures, undefined);
	const original = team.reveal("first");
	assert.deepEqual(JSON.parse(team.coordinationContext()).failures.map((f: { name: string }) => f.name), ["audit", "check"]);
	assert.ok(checkpoint());
	team.reveal("first");
	assert.equal(checkpoint(), undefined);
	assert.equal(team.summary().unhandledFailures, 3);
	assert.throws(() => accept({ ...member("wrong", undefined, true), replaces: "audit" }), /same role/);
	assert.throws(() => accept({ ...member("blind", "third"), replaces: "audit" }), /shared/);
	assert.throws(() => team.recover("sealed", "another group was revealed"), /reveal/i);
	accept({ ...member("retry"), replaces: "audit" });
	assert.equal(team.status("audit").replacedBy, "retry");
	assert.equal(JSON.parse(team.coordinationContext()).failures[0].replacedBy, "retry");
	assert.equal(team.summary().reassigned, 1);
	assert.throws(() => team.recover("audit", "too early"), /hand off/);
	await tick();
	finish("retry");
	await team.waitForIdle();
	assert.equal(team.summary().unhandledFailures, 2);
	assert.equal(team.status("audit").recovery, "recovered");
	assert.equal(team.status("check").recovery, undefined);
	assert.throws(() => team.recover("check", " "), /evidence/);
	team.recover("check", "verified the outstanding checks locally");
	assert.equal(team.summary().unhandledFailures, 1);
	assert.equal(team.outcome("sealed"), undefined);
	assert.equal(JSON.parse(team.coordinationContext()).failures, undefined);
	team.reveal("second");
	assert.ok(checkpoint());
	assert.equal(JSON.parse(team.coordinationContext()).failures[0].name, "sealed");
	team.recover("sealed", "confirmed the remaining result");
	assert.equal(team.summary().unhandledFailures, 0);
	assert.equal(team.summary().failed, 3);
	assert.equal(team.summary().recovered, 3);
	assert.equal(team.reveal("first"), original);
	assert.equal(team.readMember("audit"), original[0]);
	assert.equal(original[0].exit, "failed");
	assert.throws(() => accept({ ...member("again"), replaces: "audit" }), /unresolved/);
});

test("replaying a blind reveal cannot move an unresolved failure to a later task", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("first");
	accept(member("lost", "group"));
	await tick();
	finish("lost", { status: "failed" });
	await team.waitForIdle();
	const report = team.reveal("group");
	team.selectTask("next");
	assert.equal(team.reveal("group"), report);
	assert.equal(JSON.parse(team.coordinationContext()).failures, undefined);
	assert.equal(team.summary().unhandledFailures, 0);
});

test("directed work wakes one waiting member, merges repeated posts and never revives a quota failure", async () => {
	const { team, accept, finish, events } = fixture(1);
	accept(member("a"), member("b"), member("c"));
	for (const name of ["a", "b", "c"]) {
		await tick();
		finish(name, name === "c" ? { status: "quota", failure: "rate_limit" } : { status: "waiting", text: "ready" });
	}
	await team.waitForIdle();
	assert.equal(team.active(), 0);
	assert.equal(team.resident, 0);
	assert.equal(team.status("c").reason, "quota");
	assert.equal(team.status("c").failure, "rate_limit");
	assert.equal(team.inspect("c").failure, "rate_limit");
	assert.throws(() => team.post({ to: "c", kind: "work", text: "continue" }));
	assert.equal(team.outcome("c"), undefined);
	team.kill("c");
	await team.waitForIdle();
	assert.equal(team.outcome("c")?.exit, "killed");
	assert.equal(team.status("c").failure, undefined);
	assert.equal(team.outcome("c")?.failure, undefined);
	team.post({ to: "a", kind: "note", text: "@b" });
	await tick();
	assert.equal(team.active(), 0);
	for (let i = 0; i < 2; i++) team.post({ to: "b", kind: "work", text: "check " + i });
	await tick();
	assert.equal(team.active(), 1);
	const page = JSON.parse(team.board("id-b", { op: "read" }));
	assert.equal(page.messages.length, 2);
	assert.equal(page.messages[0].user_input, false);
	team.board("id-b", { op: "post", post: { to: "a", kind: "work", text: "fix" } });
	finish("b");
	await tick();
	assert.equal(team.active(), 1);
	assert.equal(events.filter(e => e === "turn b").length, 2);
	assert.equal(events.filter(e => e === "start a").length, 2);
	assert.equal(team.status("a").state, "working");
	team.board("id-a", { op: "post", post: { to: "coordinator", kind: "blocked", text: "need evidence" } });
	assert.equal(team.wake.snapshot().filter(x => x.kind === "escalation").length, 1);
	await team.drain();
});

const repair = { op: "post", post: { kind: "repair", to: "author", text: "preserve empty rows", evidence: "file.ts:4" } } as const;
const reviewer = { ...member("review"), capability: "verifier" } as const;

for (const action of ["finish", "repair"]) test("first Build review can " + action + " after acknowledging pre-start work", async t => {
	const { team, accept, finish, events } = fixture();
	t.after(() => team.drain());
	team.selectTask("build module");
	accept(member("author", undefined, true), reviewer);
	await tick();
	for (const text of ["api", "boundary"]) team.board("id-author", {
		op: "post", post: { kind: "work", to: "review", text },
	});
	finish("author", { status: "waiting", text: "ready" });
	await tick();
	const page = JSON.parse(team.board("id-review", { op: "read" }));
	assert.equal(page.messages.length, 2);
	assert.throws(() => team.board("id-review", repair), /ACK_WORK/);
	assert.throws(() => team.board("id-review", { op: "read", cursor: "foreign" }), /foreign/);
	assert.equal(team.repairStatus().rounds, 0);
	assert.equal(JSON.parse(team.board("id-review", { op: "read", cursor: page.cursor })).messages.length, 0);
	if (action === "repair") {
		const id = team.board("id-review", repair);
		finish("review", { status: "waiting", text: "recheck" });
		await tick();
		assert.equal(team.status("author").state, "working");
		finish("author");
		await tick();
		const reply = JSON.parse(team.board("id-review", { op: "read" }));
		assert.equal(reply.messages[0].replyTo, id);
		assert.equal(reply.messages[0].kind, "recheck");
	}
	finish("review");
	await tick();
	assert.equal(team.status("review").state, "completed");
	assert.equal(events.filter(e => e === "turn review").length, action === "repair" ? 2 : 1);
});

for (const timing of ["unconfirmed", "before ack", "after ack"]) test("one follow-up for work " + timing, async t => {
	const { team, accept, finish, events } = fixture();
	t.after(() => team.drain());
	accept(reviewer);
	team.post({ kind: "work", to: "review", text: "first" });
	await tick();
	const first = JSON.parse(team.board("id-review", { op: "read" }));
	const next = { kind: "work", to: "review", text: "next" } as const;
	if (timing === "before ack") team.post(next);
	if (timing !== "unconfirmed") team.board("id-review", { op: "read", cursor: first.cursor });
	if (timing === "after ack") team.post(next);
	if (timing !== "unconfirmed") team.board("id-review", { op: "read", cursor: first.cursor });
	finish("review", { status: "waiting", text: "read" });
	await tick();
	assert.equal(team.status("review").state, "working");
	const pending = JSON.parse(team.board("id-review", { op: "read" }));
	assert.equal(pending.messages.length, 1);
	assert.equal(pending.messages[0].text, timing === "unconfirmed" ? "first" : "next");
	// Deliberately omit the cursor again. Redelivery must never turn into unlimited inference.
	finish("review");
	await tick();
	assert.equal(team.status("review").state, "completed");
	assert.equal(events.filter(e => e === "turn review").length, 2);
});

for (const source of ["worker", "coordinator"]) test("only unacknowledged coordinator work resumes a blocked member: " + source, async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(reviewer, member("peer"));
	await tick();
	team.post({ kind: "work", to: "review", text: "old" });
	const old = JSON.parse(team.board("id-review", { op: "read" }));
	const post = { kind: "work", to: "review", text: "new" } as const;
	if (source === "worker") team.board("id-peer", { op: "post", post });
	else team.post(post);
	const tail = JSON.parse(team.board("id-review", { op: "read", cursor: old.cursor }));
	assert.equal(tail.messages[0].source, source);
	finish("review", { status: "blocked", text: "need help" });
	await tick();
	assert.equal(team.status("review").state, source === "coordinator" ? "working" : "waiting");
});

test("work acknowledgements respect page boundaries, note-only pages, replay and sealing", () => {
	const b = new Board();
	b.reserve([member("a"), reviewer]);
	for (let i = 0; i < 4; i++) b.post("id-a", { to: "review", kind: "note", text: "n".repeat(POST_BYTES) });
	b.post("coordinator", { to: "review", kind: "work", text: "first" });
	const notes = JSON.parse(b.read("id-review"));
	assert.ok(notes.messages.every((m: any) => m.kind === "note"));
	const mixed = JSON.parse(b.read("id-review", notes.cursor));
	assert.equal(mixed.messages.at(-1).text, "first");
	assert.equal(b.pendingWork("id-review"), "coordinator");
	const covered = b.workSequence("id-review");
	b.post("id-a", { to: "review", kind: "work", text: "second" });
	assert.equal(b.pendingWork("id-review", covered), "work");
	assert.equal(b.pendingWork("id-review"), "coordinator");
	const last = b.read("id-review", mixed.cursor);
	assert.equal(b.pendingWork("id-review"), "work");
	assert.equal(b.read("id-review", mixed.cursor), last);
	assert.throws(() => b.read("id-review", notes.cursor), /foreign/);
	assert.equal(b.pendingWork("id-review"), "work");
	b.read("id-review", JSON.parse(last).cursor);
	assert.equal(b.pendingWork("id-review"), undefined);
	assert.equal(b.records, 2);
	b.finish("id-review", 1, "completed", "done");
	assert.throws(() => b.pendingWork("id-review"), /inbox/);
	b.dispose();
	assert.equal(b.bytes + b.records, 0);
});

test("only fixed board rejection codes can cross the process boundary", () => {
	const error = new BoardRejection("repair_busy");
	error.message = "private failure";
	assert.equal(boardRejectionCode(error), "repair_busy");
	assert.doesNotMatch(boardRejectionMessage(boardRejectionCode(error)), /private/);
	assert.equal(boardRejectionCode(Object.assign(Error("private failure"), { code: "repair_busy" })), "");
	for (const code of ["private failure", "__proto__", "constructor", "toString", ""]) {
		assert.equal(boardRejectionMessage(code), "Board request denied");
		assert.equal(boardRejectionCode(Object.assign(error, { code })), "");
	}
});

test("correction codes do not distinguish blind, sealed and unknown recipients", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(member("author", undefined, true), reviewer, member("blind", "first"));
	await tick();
	finish("author");
	await tick();
	team.post({ kind: "work", to: "review", text: "pending" });
	for (const [kind, evidence, code] of [["work", undefined, ""], ["work", "file:1", "repair_evidence"],
		["repair", "file:1", "ack_work"]] as const) {
		for (const to of ["author", "blind", "unknown"]) {
			assert.throws(() => team.board("id-review", { op: "post", post: { kind, evidence, to, text: "task" } }),
				error => boardRejectionCode(error) === code);
		}
	}
});

test("a shared repair hands off a fresh exclusive lease, then returns to the same reviewer without waking peers", async () => {
	const { team, accept, finish, events } = fixture();
	accept(member("author", undefined, true), reviewer, member("peer"));
	await tick();
	finish("author", { status: "waiting", text: "ready" });
	await tick();
	assert.throws(() => team.board("id-peer", repair), /verifier/);
	assert.throws(() => team.board("id-peer", { op: "post", post: { kind: "work", to: "author", text: "fix" } }));
	for (const evidence of ["", " ", "a\0b", "汉".repeat(POST_BYTES / 2)])
		assert.throws(() => team.board("id-review", { ...repair, post: { ...repair.post, evidence } }));
	assert.equal(team.repairStatus().rounds, 0);
	const request = (evidence: string, input?: string) => team.board("id-review", { ...repair, post: { ...repair.post, evidence,
		counterexample: input ? { input, expected: "1", actual: "0" } : undefined } });
	for (let round = 1; round <= 3; round++) {
		const evidence = "file.ts:4 empty row case " + round;
		const id = request(evidence, round === 1 ? undefined : "row" + round);
		assert.equal(team.repairStatus().active?.epoch, round);
		assert.throws(() => team.board("id-review", repair));
		assert.throws(() => team.post({ to: "review", kind: "work", text: "jump the handoff" }));
		finish("review", { status: "waiting", text: "recheck" });
		if (round === 1) {
			await tick();
			assert.equal(team.status("author").state, "created");
			finish("peer", { status: "waiting", text: "done" });
		}
		await tick();
		assert.equal(team.active(), 1);
		assert.throws(() => team.enterParent("read", {}));
		const page = JSON.parse(team.board("id-author", { op: "read" }));
		assert.deepEqual(page.messages, [{ id, user_input: false, source: "worker", from: "review",
			kind: "repair", text: repair.post.text, evidence, epoch: round,
			...(round === 1 ? {} : { counterexample: { input: "row" + round, expected: "1", actual: "0" } }) }]);
		team.board("id-author", { op: "read", cursor: page.cursor });
		finish("author", { status: "done", text: "check this change" });
		await tick();
		const reply = JSON.parse(team.board("id-review", { op: "read" }));
		assert.equal(reply.messages[0].replyTo, id);
		assert.equal(reply.messages[0].epoch, round + 1);
		assert.equal(reply.messages[0].kind, "recheck");
		assert.equal(reply.messages[0].user_input, false);
		team.board("id-review", { op: "read", cursor: reply.cursor });
		if (round === 1) {
			assert.throws(() => team.board("id-review", { ...repair, post: { ...repair.post,
				counterexample: { input: "x", expected: "a", actual: "a" } } }), /difference/);
			assert.equal(request("file.ts:4 the empty row disappeared"), REPAIR_PAUSED);
			assert.equal(request("file.ts:4 missing blank line"), REPAIR_PAUSED);
			assert.equal(team.repairStatus().active, undefined);
			assert.deepEqual(team.wake.snapshot(), []);
			finish("review", { status: "blocked", text: REPAIR_PAUSED });
			await team.waitForIdle();
			const status = team.status("review");
			assert.equal(status.reason, "blocked");
			assert.equal(status.repairDecision?.prior.id, id);
			assert.equal(status.repairDecision?.prior.result, "check this change");
			assert.equal(team.wake.snapshot().length, 1);
			assert.equal(team.wake.snapshot()[0].id, status.blockerId);
			team.wake.acknowledge(team.wake.snapshot());
			assert.equal(events.filter(e => e === "turn peer").length, 1);
			team.post({ kind: "work", to: "peer", text: "independent review" });
			await tick();
			finish("peer");
			await team.waitForIdle();
			assert.equal(team.status("peer").state, "completed");
			assert.equal(team.status("review").blockerId, status.blockerId);
			team.wake.acknowledge(team.wake.snapshot());
			team.decide("resume", "review", status.blockerId!, "Try two distinct inputs");
			await tick();
			const work = JSON.parse(team.board("id-review", { op: "read" }));
			team.board("id-review", { op: "read", cursor: work.cursor });
			assert.equal(team.status("review").repairDecision, undefined);
			assert.throws(() => request(" " + evidence), /Repeated/);
		}
	}
	assert.equal(team.repairStatus().rounds, 3);
	assert.equal(events.filter(e => e === "turn peer").length, 2);
	assert.equal(request("file.ts:4 row2 still missing", "row2"), REPAIR_PAUSED);
	finish("review", { status: "waiting", text: "Awaiting repair" });
	await team.waitForIdle();
	assert.equal(team.status("review").repairDecision?.reason, "repeated");
	assert.equal(team.status("review").repairDecision?.prior.counterexample?.input, "row2");
	assert.equal(team.wake.snapshot().length, 1);
	team.decide("takeover", "review", team.status("review").blockerId!);
	assert.equal(team.status("review").repairDecision, undefined);
	assert.deepEqual(team.wake.snapshot(), []);
	assert.equal(events.filter(e => e === "turn author").length, 4);
	await team.drain();
	assert.equal(team.repairStatus().rounds, 0);
	assert.equal(team.resident, 0);
});

test("Build wakes once for a coordinator assignment without wait, not for ordinary notes or reads", async () => {
	const { team, accept, finish } = fixture();
	team.selectTask("build fixes");
	accept(member("author", undefined, true), reviewer);
	await tick();
	finish("author", { status: "waiting", text: "ready" });
	await tick();
	finish("review", { status: "waiting", text: "ready" });
	await team.waitForIdle();
	assert.deepEqual(team.wake.snapshot().map(item => item.kind), ["quiet"]);
	team.wake.acknowledge(team.wake.snapshot());
	team.post({ to: "review", kind: "work", text: "inspect" });
	await tick();
	finish("review");
	await team.waitForIdle();
	assert.deepEqual(team.wake.snapshot().map(item => item.kind), ["quiet"]);
	team.wake.acknowledge(team.wake.snapshot());
	team.post({ to: "author", kind: "note", text: "thanks" });
	team.enterParent("read", {})();
	await team.waitForIdle();
	assert.equal(team.wake.hasPending, false);
	await team.drain();
});

test("a rejected second repair and escalation cannot fail the first author", async () => {
	const { team, accept, finish } = fixture();
	accept(member("author", undefined, true), member("second", undefined, true), reviewer);
	for (const name of ["author", "second"]) {
		await tick();
		finish(name, { status: "waiting", text: "ready" });
	}
	await tick();
	const id = team.board("id-review", repair);
	assert.throws(() => team.board("id-review", { op: "post", post: { ...repair.post, to: "second", evidence: "b:2" } }), /REPAIR_BUSY/);
	assert.throws(() => team.board("id-review", { op: "post", post: {
		kind: "blocked", to: "coordinator", text: "second repair denied" } }), /REPAIR_BUSY/);
	assert.equal(team.wake.hasPending, false);
	finish("review", { status: "waiting", text: "awaiting recheck" });
	await tick();
	assert.equal(team.status("author").state, "working");
	assert.equal(team.status("second").state, "waiting");
	finish("author");
	await tick();
	assert.equal(JSON.parse(team.board("id-review", { op: "read" })).messages[0].replyTo, id);
	assert.equal(team.repairStatus().rounds, 1);
	await team.drain();
});

for (const scenario of ["stale", "cancel", "blind", "quota", "changed", "blocked"]) test("repair fails closed on " + scenario, async () => {
	const { team, accept, finish, events } = fixture();
	accept(member("author", undefined, true), scenario === "blind" ? { ...reviewer, visibility: "blind", blindGroup: "x" } : reviewer);
	await tick();
	finish("author", { status: "waiting", text: "ready" });
	await tick();
	if (scenario === "blind") assert.throws(() => team.board("id-review", repair), /inbox/);
	else {
		team.board("id-review", repair);
		if (scenario === "stale") team.invalidate();
		if (scenario === "cancel") team.kill("review");
		else finish("review", { status: scenario === "blocked" ? "blocked" : "waiting", text: "recheck" });
		await tick();
		if (scenario === "quota") finish("author", { status: "quota" });
		if (scenario === "changed") { team.invalidate(); finish("author"); }
		await team.waitForIdle();
		assert.equal(team.repairStatus().active, undefined);
		assert.ok(team.wake.hasPending);
		assert.equal(events.filter(e => e === "turn author").length, scenario === "quota" || scenario === "changed" ? 2 : 1);
		assert.equal(events.filter(e => e === "turn review").length, 1);
		if (scenario === "stale" || scenario === "cancel" || scenario === "blocked") {
			assert.equal(team.status("author").state, "waiting");
			assert.equal(team.summary().failed, 0);
			assert.equal(team.epoch, scenario === "stale" ? 2 : 1);
			team.post({ to: "author", kind: "work", text: "fresh" });
			await tick();
			const inbox = JSON.parse(team.board("id-author", { op: "read" }));
			assert.deepEqual(inbox.messages.map((item: { text: string }) => item.text), ["fresh"]);
			assert.equal(events.filter(e => e === "start author").length, 1);
		}
	}
	await team.drain();
});

for (const how of ["stale", "kill", "changed"]) test("interrupted repair re-arms reviewer idle deadline: " + how, async t => {
	let now = 0;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(performance, "now", () => now);
	const { team, accept, finish, events, prompts } = fixture();
	t.after(() => team.drain());
	accept(member("author", undefined, true), reviewer);
	await tick();
	finish("author", { status: "waiting", text: "ready" });
	await tick();
	team.board("id-review", repair);
	if (how === "stale") team.invalidate();
	finish("review", { status: "waiting", text: "Awaiting repair" });
	await tick();
	if (how !== "stale") {
		now += IDLE_WORKER_MS;
		t.mock.timers.tick(IDLE_WORKER_MS);
		assert.equal(team.status("review").state, "waiting");
		assert.ok(!events.includes("close review"));
		if (how === "kill") team.kill("author");
		else { team.invalidate(); finish("author"); }
	}
	await team.waitForIdle();
	assert.equal(team.repairStatus().active, undefined);
	now += IDLE_WORKER_MS;
	t.mock.timers.tick(IDLE_WORKER_MS);
	await team.waitForIdle();
	assert.equal(team.status("review").state, "hibernated");
	team.post({ to: "review", kind: "work", text: "fresh review" });
	await tick();
	assert.match(prompts.at(-1)!, /Repair interrupted/);
	assert.equal(events.filter(e => e === "turn review").length, 2);
});

test("withdrawal leaves the issued page and later notes intact and returns the exact board budget", () => {
	const board = new Board();
	board.reserve([member("author", undefined, true), reviewer]);
	board.post("coordinator", { to: "author", kind: "note", text: "before" });
	const page = board.read("id-author");
	const id = board.repair("id-review", "id-author", { ...repair.post, text: "fix", evidence: "case:1" }, 1);
	board.post("coordinator", { to: "author", kind: "note", text: "after" });
	assert.ok(typeof id === "string");
	board.withdrawRepair("id-author", id);
	assert.deepEqual(JSON.parse(board.read("id-author")), { ...JSON.parse(page), remaining: 1 });
	assert.equal(board.records, 4);
	const next = JSON.parse(board.read("id-author", JSON.parse(page).cursor));
	assert.deepEqual(next.messages.map((m: { text: string }) => m.text), ["after"]);
	board.read("id-author", next.cursor);
	assert.equal(board.records, 2);
	assert.equal(board.bytes, 2 * POST_BYTES);
});

test("escaped control text that just fits a page remains readable with a cursor and tail count", () => {
	const b = new Board();
	b.reserve([member("a"), member("b")]);
	const post = { to: "b", kind: "note", text: "x" } as const;
	const before = b.bytes;
	b.post("id-a", post);
	const overhead = b.bytes - before - 1;
	b.read("id-b", JSON.parse(b.read("id-b")).cursor);
	const size = PAGE_CONTENT_BYTES - overhead;
	// Each escaped U+0001 takes six bytes on the wire.
	const text = "\u0001".repeat(Math.floor(size / 6)) + "x".repeat(size % 6);
	b.post("id-a", { ...post, text });
	b.post("id-a", post);
	const encoded = b.read("id-b");
	assert.ok(Buffer.byteLength(encoded) <= PAGE_BYTES);
	const page = JSON.parse(encoded);
	assert.equal(page.remaining, 1);
	assert.equal(page.messages[0].text, text);
	assert.equal(JSON.parse(b.read("id-b", page.cursor)).messages[0].text, "x");
});

test("board delivers escaped letter bodies verbatim and keeps the issued prefix across new messages", () => {
	const b = new Board();
	b.reserve([member("a"), member("b")]);
	const text = '中😀\n"\\\ud800}],"remaining":1,"messages":[{}]';
	const post = { to: "b", kind: "note", text } as const;
	const first = b.post("id-a", post);
	const page = JSON.parse(b.read("id-b"));
	assert.equal(page.messages.length, 1);
	assert.equal(page.messages[0].id, first.id);
	assert.equal(page.messages[0].text, text);
	for (let i = 0; i < 4; i++) b.post("id-a", post);
	const replay = b.read("id-b");
	assert.equal(replay, JSON.stringify({ ...page, remaining: 4 }));
	const next = b.read("id-b", page.cursor);
	const parsed = JSON.parse(next);
	assert.equal(parsed.messages.length, 4);
	assert.equal(next, JSON.stringify(parsed));
	assert.ok(Buffer.byteLength(next) <= PAGE_BYTES);
	b.dispose();
});

test("board enforces byte budgets, stable redelivery and per-inbox acknowledgement", () => {
	const b = new Board();
	b.reserve([member("a"), member("b")]);
	assert.throws(() => b.post("id-a", { to: "b", kind: "note", text: "中".repeat(POST_BYTES) }));
	const post = { to: "b", kind: "note", text: "x".repeat(POST_BYTES) } as const;
	while (b.bytes < BOARD_BYTES - 2 * POST_BYTES) b.post("id-a", post);
	const before = b.records;
	const page = b.read("id-b"), token = JSON.parse(page).cursor;
	assert.equal(JSON.parse(page).remaining, before - 2 - JSON.parse(page).messages.length);
	assert.equal(b.read("id-b"), page);
	assert.ok(Buffer.byteLength(page) <= PAGE_BYTES);
	assert.throws(() => b.read("id-a", token), /foreign/);
	const next = b.read("id-b", token);
	assert.notEqual(page, next);
	assert.equal(b.read("id-b", token), next);
	assert.ok(b.records < before);
	b.finish("id-a", 1, "completed", post.text);
	assert.throws(() => b.finish("id-a", 1, "completed", "overwrite"), /sealed/);
	b.dispose();
	assert.equal(b.records + b.bytes, 0);
});

test("sealing a recipient releases unacknowledged pages and queued letters without evicting its submission", () => {
	const b = new Board();
	b.reserve([member("a"), member("b")]);
	const post = { to: "b", kind: "note", text: "x".repeat(POST_BYTES) } as const;
	while (b.bytes < BOARD_BYTES - 2 * POST_BYTES) b.post("id-a", post);
	const issued = JSON.parse(b.read("id-b")).cursor;
	b.read("id-b", issued);
	b.post("id-a", { ...post, text: "queued behind current page" });
	b.finish("id-b", 0, "completed", "end");
	assert.equal(b.records, 2);
	assert.equal(b.bytes, POST_BYTES + 3);
	assert.equal(b.outcome("id-b")?.text, "end");
	assert.throws(() => b.read("id-b", issued), /inbox/);
	b.reserve([member("c")]);
	b.post("id-a", { ...post, to: "c" });
	b.finish("id-c", 0, "killed", "");
	assert.equal(b.records, 3);
	assert.equal(b.bytes, POST_BYTES + 3);
});

test("a request received before startup or while handing off a blocker gets one follow-up", async () => {
	const { team, accept, finish, events } = fixture();
	accept(member("a"));
	team.post({ to: "a", kind: "work", text: "extra" });
	await tick();
	finish("a");
	await tick();
	assert.equal(team.active(), 1);
	team.board("id-a", { op: "post", post: { kind: "blocked", to: "coordinator", text: "confirm" } });
	team.post({ to: "a", kind: "work", text: "confirmed" });
	finish("a", { status: "blocked", text: "paused" });
	await tick();
	assert.equal(team.active(), 1);
	finish("a");
	await team.waitForIdle();
	assert.equal(events.filter(x => x === "turn a").length, 3);
	assert.equal(events.filter(x => x === "start a").length, 1);
	await team.drain();
});

test("a replacement for the same key during delivery survives acknowledgement of the old snapshot", async () => {
	const batches: (readonly Wake[])[] = [], first = new Pending<boolean>();
	const gate = new WakeGate(async items => {
		batches.push(items);
		return batches.length === 1 ? first.promise : true;
	});
	gate.raise("quiet", "1");
	gate.raise("barrier", "review");
	await tick();
	gate.raise("quiet", "2");
	gate.raise("route", "worker");
	const origin = gate.beginShell(new AbortController().signal, "task", 1, 0);
	gate.shellCompleted(origin, { id: "shell", agent: "bash", state: "completed", createdAt: 1 }, "call");
	gate.endShell(origin);
	first.resolve(true);
	gate.pause(); // The first snapshot was admitted before the acknowledgement continuation.
	await tick();
	assert.equal(gate.watermark, 2);
	gate.resume();
	await tick();
	assert.deepEqual(batches.map(batch => batch.map(item => item.id)), [["1", "review"], ["2", "worker", "shell"]]);
	assert.equal(gate.watermark, 5);
	assert.equal(gate.hasPending, false);
	gate.revoke();
	await gate.drain();
});

test("RSS coverage uses contiguous post-warmup samples and retains the first peak violation", () => {
	const hour = 3_600_000;
	const spec = { source: "coordinator_rss" as const, durationMs: 25 * hour, intervalMs: hour, maxGapMs: hour, maxGrowthBytes: 20 };
	const window = new RssWindow({ ...spec, warmupMs: hour }, 0, 0);
	window.sample(0, 0, 999);
	for (let i = 1; i <= 25; i++) window.sample(i * hour, i * hour, i === 3 ? 121 : 100);
	assert.equal(window.state, "sampling");
	window.sample(26 * hour, 26 * hour, 120);
	assert.equal(window.state, "collected");
	assert.equal(window.samples, 26);
	assert.equal(window.elapsedMs, spec.durationMs);
	assert.equal(window.peakBytes, 121);
	assert.equal(window.firstViolation, 3);
	assert.equal(window.firstViolationAt, 3 * hour);
	assert.equal(window.firstViolationBytes, 121);
	assert.equal(window.report().assessment, "exceeded");

	for (const [now, wall, rss, reason] of [
		[hour, 2 * hour, 100, "sample_gap"], [2 * hour, hour, 100, "sample_gap"],
		[hour, -1, 100, "clock_rollback"], [-1, hour, 100, "clock_rollback"], [hour, hour, 0, "source_unavailable"],
	] as const) {
		const gap = new RssWindow({ ...spec, durationMs: hour }, 0, 0);
		gap.sample(0, 0, 100);
		gap.sample(now, wall, rss);
		gap.sample(hour, hour, 100);
		assert.equal(gap.reason, reason);
		assert.equal(gap.elapsedMs, 0);
		assert.equal(gap.samples, 1);
		assert.equal(gap.report().assessment, "insufficient");
	}
});

test("observation identity, interruptions, expiry and revocation stay local to the issuing team", async t => {
	const team = new SwarmTeam({ maxConcurrent: 1 }, async () => assert.fail("unexpected idle wake"));
	t.after(() => team.drain());
	team.wake.setBusy(true);
	team.selectTask("sample");
	const obs = team.observations, owner = new AbortController();
	const spec = { source: "coordinator_rss" as const, intervalMs: 60_000, durationMs: 7_200_000, maxGapMs: 70_000 };
	const start = (id = obs.nextId(owner.signal)!, sourceId?: number) => obs.start(id, spec, sourceId, owner.signal, null);
	const first = start(undefined, 1);
	assert.equal(obs.nextId(owner.signal), undefined);
	team.coordination.user("revise requirement #1 use a new candidate");
	assert.equal(start(first.observationId, 1).reason, "source_changed");
	assert.equal(obs.active, false);
	const second = start();
	team.invalidate();
	assert.equal(obs.read(second.observationId).reason, "workspace_changed");
	assert.deepEqual(team.wake.snapshot().map(item => item.id), [first.observationId, second.observationId]);
	const paused = start();
	team.pauseObservation();
	assert.equal(obs.read(paused.observationId).reason, "paused");
	const old = start();
	team.selectTask("other task");
	assert.equal(start(old.observationId).reason, "task_changed");
	assert.equal(team.wake.hasPending, false);
	let last = old.observationId;
	for (let i = 0; i < VERIFICATION_RECEIPTS; i++) {
		last = start().observationId;
		obs.stop(last);
	}
	assert.throws(() => start(old.observationId), /expired/);
	const unused = obs.nextId(owner.signal)!;
	assert.equal(obs.read(last).state, "cancelled");
	owner.abort();
	assert.throws(() => obs.read(last), /expired/);
	const replacement = new AbortController();
	const current = obs.nextId(replacement.signal)!;
	assert.throws(() => obs.start(unused, spec, undefined, replacement.signal, null), /expired/);
	obs.start(current, spec, undefined, replacement.signal, null);
	replacement.abort();
	assert.equal(obs.active, false);
	assert.throws(() => obs.read(current), /expired/);
	assert.equal(team.wake.hasPending, false);
});

test("evicted shell notices follow actual history turnover including unrelated completions", async t => {
	const { team } = fixture();
	const tasks = new SubagentTasks(2, "Background shell");
	t.after(() => { tasks.dispose(); return team.drain(); });
	const gate = team.wake, branch = new AbortController();
	gate.pause();
	const host = { sendMessage() { assert.fail("unexpected ordinary completion"); } };
	const ids: string[] = [];
	for (let i = 0; i < 3; i++) {
		const origin = team.beginShell(branch.signal);
		const task = tasks.create("bash");
		tasks.finish(task, "ok", false, undefined, gate.shellExpiry);
		sendShellCompletion(host, task, "call", origin);
		ids.push(task.id);
		gate.endShell(origin);
	}
	assert.throws(() => tasks.get(ids[0]), /expired/);
	const old = gate.snapshot();
	assert.deepEqual(old.filter(x => x.kind === "shell").map(x => x.id), ids.slice(1));
	assert.ok(old.some(x => x.kind === "shell_history"));
	tasks.finish(tasks.create("ordinary"), "ok", false);
	gate.acknowledge(old);
	assert.deepEqual(gate.snapshot().map(x => x.kind), ["shell_history"]);
	branch.abort();
	assert.equal(gate.hasPending, false);
});

test("shell completions follow the launch task through acknowledgement, revision, pause and turnover", async t => {
	const { team } = fixture();
	t.after(() => team.drain());
	team.selectTask("build");
	const gate = team.wake;
	gate.pause();
	const branch = new AbortController();
	const origin = team.beginShell(branch.signal);
	let ordinary = 0;
	const host = { sendMessage(_message: unknown, options?: { triggerTurn?: boolean }) {
		assert.equal(options?.triggerTurn, true);
		ordinary++;
	} };
	const task = { id: "original", agent: "bash", createdAt: 1, state: "failed" as const, result: "private output" };
	sendShellCompletion(host, task, "unrelated");
	assert.equal(ordinary, 1);
	assert.equal(gate.hasPending, false);
	assert.equal(gate.canWake, false);
	team.coordination.user("revise requirement #1 use another fixture");
	sendShellCompletion(host, task, "original-call", origin);
	gate.endShell(origin);
	const first = gate.snapshot();
	assert.ok(first[0].kind === "shell");
	assert.equal(first[0].taskRevision, 1);
	assert.equal(first[0].callId, "original-call");
	assert.doesNotMatch(JSON.stringify(first), /private output/);
	for (let i = 0; i < HARD_MAX_TASKS; i++) {
		const next = team.beginShell(branch.signal);
		sendShellCompletion(host, { ...task, id: "later-" + i }, "later", next);
		gate.endShell(next);
	}
	gate.acknowledge(first);
	assert.equal(gate.snapshot().length, HARD_MAX_TASKS + 1);
	assert.ok(gate.snapshot().some(item => item.kind === "shell_history"));
	const prior = team.beginShell(branch.signal);
	team.selectTask("new");
	const current = team.beginShell(branch.signal);
	sendShellCompletion(host, task, "late", prior);
	gate.endShell(prior);
	assert.equal(gate.hasPending, false);
	assert.equal(gate.hasActiveShells, true);
	sendShellCompletion(host, task, "fresh", current);
	gate.endShell(current);
	gate.acknowledge(first);
	assert.equal(gate.snapshot().length, 1);
	const closing = team.beginShell(branch.signal);
	branch.abort();
	assert.equal(gate.hasPending, false);
	const replacement = team.beginShell(new AbortController().signal);
	gate.endShell(closing);
	assert.equal(gate.hasActiveShells, true);
	let drained = false;
	const done = team.drain().then(() => { drained = true; });
	await tick();
	assert.equal(drained, false);
	sendShellCompletion(host, task, "stopped", replacement);
	gate.endShell(replacement);
	await done;
	assert.equal(gate.hasPending, false);
	assert.equal(ordinary, 1);
});

test("busy, in-flight, failed and interrupted Coordinator deliveries preserve watermarks without polling", async () => {
	const sent: (readonly Wake[])[] = [];
	const accepted = new Pending<boolean>();
	const gate = new WakeGate(async items => {
		sent.push(items);
		if (sent.length === 1) return accepted.promise;
		return sent.length !== 2;
	});
	gate.setBusy(true);
	gate.raise("barrier", "one");
	gate.raise("barrier", "one");
	gate.raise("quiet", "1");
	await tick();
	assert.equal(sent.length, 0);
	gate.setBusy(false);
	await tick();
	assert.equal(sent[0].length, 2);
	gate.raise("route", "quota");
	gate.raise("escalation", "request");
	accepted.resolve(true);
	await tick(); await tick();
	assert.equal(sent.length, 2);
	assert.equal(gate.watermark, 2);
	gate.acknowledge([{ kind: "route", id: "quota", version: 999 }]);
	assert.equal(gate.watermark, 2);
	assert.equal(gate.snapshot().length, 2);
	gate.pause();
	gate.raise("quiet", "2");
	await tick();
	assert.equal(sent.length, 2);
	gate.resume();
	await tick();
	assert.equal(sent[2].length, 3);
	assert.equal(gate.snapshot().length, 0);
	gate.revoke();
	await gate.drain();
});

test("a failed cleanup pins the resident slot and dirty writer, with no further dispatch", async () => {
	const { team, accept, drains, finish } = fixture();
	const failed = new Pending<void>();
	drains.set("a", failed);
	accept(member("a", undefined, true), member("b"));
	await tick();
	finish("a");
	await tick();
	failed.reject(Error("cleanup incomplete"));
	await assert.rejects(team.drain(), /unconfirmed/);
	assert.equal(team.resident, 1);
	assert.equal(team.evidence(0), "stale");
	assert.throws(() => team.enterParent("read", {}));
	assert.throws(() => accept(member("c")));
});

test("Boost gates the next stage on the current sealed group, including across failed reservations and old reveals", async () => {
	const { team, accept, finish } = fixture();
	accept(member("prior", "old"));
	await tick();
	finish("prior");
	await team.waitForIdle();
	team.selectTask("boost\n compare paths");
	assert.throws(() => accept(member("a")), /fresh blind/);
	assert.throws(() => accept(member("a", "first"), member("b", "other")), /fresh blind/);
	assert.throws(() => accept(member("prior", "first")), /Duplicate/);
	accept(member("a", "first"), member("b", "first"));
	await tick();
	finish("a");
	await tick();
	assert.throws(() => team.reveal("first"), /not ready/);
	team.reveal("old");
	assert.throws(() => accept(member("writer", undefined, true)), /Reveal/);
	team.kill("b");
	await team.waitForIdle();
	assert.throws(() => accept(member("critic")), /Reveal/);
	assert.equal(team.reveal("FIRST")[1].exit, "killed");
	accept(member("critic"));
	assert.equal(team.summary().boost?.revealed, true);
	team.selectTask("verify again");
	assert.equal(team.boost, false);
	await team.drain();
});

test("peer dispatch accepts distinct tasks beyond twelve and stops once on duplicate work", async () => {
	const { team, accept, finish } = fixture();
	accept(member("a"), member("b"), member("blind", "hidden"));
	await tick();
	finish("b", { status: "waiting", text: "ready" });
	await tick();
	const work = (text: string, sender = "id-a") => team.board(sender,
		{ op: "post", post: { to: "b", kind: "work", text } });
	const count = 20;
	for (let i = 0; i < count; i++) assert.notEqual(work("item " + i), STALLED_WORK);
	await tick();
	const page = JSON.parse(team.board("id-b", { op: "read" }));
	assert.equal(page.messages.length, count);
	team.board("id-b", { op: "read", cursor: page.cursor });
	const reason = "repeated_work";
	assert.equal(work(" item 0 "), STALLED_WORK);
	assert.equal(team.summary().stall, reason);
	assert.throws(() => work("item 0", "id-blind"), /inbox/);
	assert.deepEqual(team.wake.snapshot().map(item => item.id), ["stall/" + reason]);
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(work("still stalled"), STALLED_WORK);
	assert.equal(team.wake.hasPending, false);
	assert.deepEqual(JSON.parse(team.board("id-b", { op: "read" })).messages, []);
	team.post({ kind: "note", to: "a", text: "note" });
	assert.equal(team.summary().stall, reason);
	team.post({ kind: "work", to: "a", text: "new assignment" });
	assert.equal(team.summary().stall, undefined);
	assert.notEqual(work("item 0"), STALLED_WORK);
	await team.drain();
});

test("interrupting a slow author keeps the recovered work separate from the skipped review", async t => {
	const { team, accept, finish, starts } = fixture();
	t.after(() => team.drain());
	team.selectTask("build tests");
	accept(member("author", undefined, true), reviewer);
	await tick();
	team.slow("id-author");
	assert.equal(team.status("review").queueReason, "dependency");
	finish("author", { status: "blocked", text: "Request interrupted", interrupted: true });
	await team.waitForIdle();
	const author = team.status("author");
	assert.ok(author.blockerId);
	assert.equal(author.skippedReview, "review");
	assert.equal(team.status("review").skippedFor, "author");
	assert.equal(team.status("review").state, "killed");
	assert.equal(team.summary().failed, 0);
	assert.equal(team.activity.slow, 0);
	const receipt = team.decide("resume", "author", author.blockerId, "Inspect prior effects, then finish");
	assert.equal(receipt.skippedReview, "review");
	await tick();
	finish("author");
	await team.waitForIdle();
	assert.equal(starts.length, 1);
	assert.equal(team.status("author").state, "completed");
	const skipped = [{ name: "review", author: "author", state: "pending" }];
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(team.unfinished, false);
	assert.deepEqual(JSON.parse(team.coordinationContext()).skippedReviews, skipped);
	const gap = team.status("review").review!;
	assert.equal(gap.state, "pending");
	assert.equal(gap.scope, "file");
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const panel = new SwarmPanel(team, { terminal: { rows: 32 }, requestRender() {} } as unknown as import("@super-pi/tui").TUI, () => {});
	t.after(() => panel.close());
	panel.handleInput("\x1b[B");
	assert.match(panel.render(120).join(""), /待补审/);
	accept(member("observer"), { ...member("partial"), capability: "verifier", scope: "part" },
		{ ...member("second"), capability: "verifier" });
	await tick();
	finish("observer");
	finish("partial");
	finish("second", { status: "done", text: "x".repeat(PAGE_BYTES) });
	await team.waitForIdle();
	const record = (id: string) => team.recordReview(gap.reviewId, id, "Checked the integrated file. No open findings.");
	for (const name of ["observer", "partial"]) assert.throws(() => record(JSON.parse(team.readReport(name)).workerId), /verifier/);
	let page = JSON.parse(team.readReport("second"));
	assert.ok(page.nextOffset);
	assert.throws(() => record(page.workerId), /read/);
	while (page.nextOffset) page = JSON.parse(team.readReport("second", page.nextOffset));
	assert.deepEqual(JSON.parse(team.coordinationContext()).skippedReviews, skipped);
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(team.completion().missingReviews, 1);
	const reviewed = record(page.workerId);
	assert.equal(team.completion().missingReviews, undefined);
	assert.equal(reviewed.state, "reviewed");
	assert.equal(reviewed.proof?.seq, page.seq);
	assert.equal(team.status("review").state, "killed");
	assert.equal(team.unfinished, false);
	assert.equal(JSON.parse(team.coordinationContext()).skippedReviews, undefined);
	const frame = panel.render(120);
	assert.match(frame.join(""), /已补审/);
	assert.ok(frame.join("").includes("补审记录 · 版本 " + page.epoch + "  second"));
	assert.equal(panel.render(120), frame);
	team.invalidate();
	assert.equal(team.evidence(page.epoch), "stale");
	assert.equal(record(page.workerId).state, "stale");
	assert.equal(team.completion().missingReviews, 1);
	assert.match(panel.render(120).join(""), /补审已过期/);
	assert.equal(JSON.parse(team.coordinationContext()).skippedReviews[0].state, "stale");
});

for (const resumable of [true, false]) test("interrupted author handoff retains the missed review, resumable=" + resumable, async t => {
	const { team, accept, finish, starts } = fixture();
	t.after(() => team.drain());
	team.selectTask("build integrated work");
	accept(member("author", undefined, true), reviewer);
	await tick();
	finish("author", { status: "failed", failure: "transient", resumable: resumable || undefined,
		diagnostic: { transport: "sse", maxRetries: 0, phase: "after-ready-note", httpStatus: 503,
			historyLimit: resumable ? undefined : true } });
	await team.waitForIdle();
	const author = team.status("author");
	assert.equal(author.skippedReview, "review");
	assert.equal(team.status("review").skippedFor, "author");
	assert.equal(starts.length, 1);
	assert.equal(author.diagnostic?.phase, "after-ready-note");
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const panel = new SwarmPanel(team, { terminal: { rows: 32 }, requestRender() {} } as unknown as import("@super-pi/tui").TUI, () => {});
	const frame = panel.render(160);
	assert.equal(panel.render(160), frame);
	assert.match(frame.join(""), /未执行审查 review.*HTTP 503.*交接消息已送达/);
	assert.match(frame.join(""), resumable ? /Resume with blockerId/ : /历史超出保留上限/);
	panel.close();
	const reviewId = team.status("review").review!.reviewId;
	accept({ ...member("early"), capability: "verifier" });
	await tick();
	finish("early");
	await team.waitForIdle();
	team.readReport("early");
	assert.throws(() => team.recordReview(reviewId, "id-early", "Before handoff"), /handoff/);
	const receipt = resumable ? team.decide("takeover", "author", author.blockerId!) :
		team.recover("author", "verified existing work");
	assert.equal(receipt.skippedReview, "review");
	assert.match(receipt.guidance!, /Reassign/);
	assert.equal(team.summary().unhandledFailures ?? 0, 0);
	assert.deepEqual(JSON.parse(team.coordinationContext()).skippedReviews, [{ name: "review", author: "author", state: "pending" }]);
	assert.throws(() => team.recordReview(reviewId, "id-early", "Before handoff"), /after handoff/);
	accept({ ...member("recheck", "independent"), capability: "verifier" });
	await tick();
	finish("recheck", { status: "done", text: "report", originalBytes: resumable ? undefined : REPORT_BYTES + 1 });
	await team.waitForIdle();
	assert.equal(team.status("review").state, "killed");
	assert.equal(team.status("recheck").state, "completed");
	const record = () => team.recordReview(reviewId, "id-recheck", "Checked all findings");
	assert.throws(record, /read/);
	team.readReveal("independent");
	if (resumable) assert.equal(record().state, "reviewed");
	else assert.throws(record, /Truncated/);
});

test("response recovery withdraws only the matching alert, preserving other members and quiet handoffs", async () => {
	const { team, accept, finish } = fixture();
	accept(member("a"), member("b"));
	await tick();
	team.wake.pause();
	team.wake.raise("quiet", "42");
	team.slow("id-a");
	const stale = team.wake.snapshot();
	team.slow("id-b");
	team.responseChanged("id-a");
	assert.deepEqual(team.wake.snapshot().map(item => item.id), ["42", "slow/id-b"]);
	assert.equal(team.activity.slow, 1);
	team.slow("id-a");
	team.wake.acknowledge(stale);
	assert.deepEqual(team.wake.snapshot().map(item => item.id), ["slow/id-b", "slow/id-a"]);
	finish("a"); finish("b");
	await team.waitForIdle();
	assert.equal(team.activity.slow, 0);
	assert.ok(!team.wake.snapshot().some(item => item.id.startsWith("slow/")));
	await team.drain();
});

test("a live or waiting successor protects the original completed name until it finishes", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(member("audit"));
	await tick();
	finish("audit");
	await team.waitForIdle();
	assert.equal(team.completedShared("AUDIT"), true);
	accept({ ...member("audit-2"), requestedName: "audit" });
	await tick();
	assert.equal(team.completedShared("AUDIT"), false);
	finish("audit-2", { status: "waiting", text: "ready" });
	await team.waitForIdle();
	assert.equal(team.completedShared("audit"), false);
	team.post({ kind: "work", to: "audit-2", text: "finish" });
	await tick();
	finish("audit-2");
	await team.waitForIdle();
	assert.equal(team.completedShared("audit"), true);
});

test("two disconnected members yield leases and keep independent decisions until resume or takeover", async t => {
	const { team, accept, finish, events } = fixture();
	t.after(() => team.drain());
	accept(member("a"), member("b"));
	await tick();
	const reset = { status: "failed", failure: "transient", resumable: true,
		diagnostic: { transport: "sse", maxRetries: 0, code: "ECONNRESET" } } as const;
	finish("a", reset); finish("b", reset);
	await team.waitForIdle();
	const a = team.status("a"), b = team.status("b");
	assert.ok(a.blockerId && b.blockerId);
	assert.equal(a.diagnostic?.code, "ECONNRESET");
	assert.equal(team.active(), 0);
	team.enterParent("write", {})();
	team.wake.raise("quiet", "77");
	assert.deepEqual(team.wake.snapshot().map(w => w.id), ["interrupted/id-a", "interrupted/id-b", "77"]);
	team.decide("takeover", "a", a.blockerId);
	assert.equal(team.status("a").diagnostic, undefined);
	assert.deepEqual(team.wake.snapshot().map(w => w.id), ["interrupted/id-b", "77"]);
	team.decide("resume", "b", b.blockerId, "check remaining evidence");
	assert.deepEqual(team.wake.snapshot().map(w => w.id), ["77"]);
	await tick();
	assert.equal(events.filter(e => e === "start b").length, 1);
	finish("b", { ...reset, resumable: undefined });
	await team.waitForIdle();
	assert.equal(team.status("b").state, "failed");
	assert.equal(team.status("b").blockerId, undefined);
});

test("a slow response reports once without replay, including through pause and shutdown", async () => {
	const { team, accept, finish, events } = fixture();
	accept(member("reader"));
	await tick();
	team.wake.pause();
	team.slow("id-reader");
	assert.equal(team.status("reader").slow, true);
	assert.deepEqual(team.wake.snapshot().map(item => item.id), ["slow/id-reader"]);
	team.wake.acknowledge(team.wake.snapshot());
	team.slow("id-reader");
	assert.equal(team.wake.hasPending, false);
	finish("reader", { status: "waiting", text: "ready" });
	await team.waitForIdle();
	team.slow("id-reader");
	assert.equal(team.status("reader").slow, undefined);
	assert.equal(team.wake.hasPending, false);
	await team.drain();
	team.slow("id-reader");
	assert.equal(team.wake.hasPending, false);
	assert.equal(events.filter(e => e === "turn reader").length, 1);
});

for (const scenario of ["failure", "task before", "task during", "task after", "revision during"]) test("verification batch isolation: " + scenario, async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("check release");
	const revision = scenario === "revision during";
	if (revision) team.coordination.user("Check fixtures too");
	const original = team.summary().taskId;
	accept(reviewer);
	await tick();
	if (scenario === "task before") team.selectTask("check release");
	const commands = ["npm run check", "npm test", "npm run build"].map(command => ({ ...verification.commands[0], command }));
	const operation = { ...request, post: { ...request.post, verification: { ...verification, commands,
		...(revision && { sourceId: 2 }) } } };
	const id = team.board("id-review", operation);
	finish("review", { status: "blocked", text: "verify" });
	await team.waitForIdle();
	assert.equal(!!team.pendingChecks()[0].stale, scenario === "task before");
	let opens = 0, runs = 0, released = 0;
	const channel: VerificationChannel = {
		async execute(name) {
			if (name !== "read") {
				runs++;
				if (scenario === "task during") team.selectTask("check release");
				if (revision) team.coordination.user("修订要求 #1 只做静态复查");
			}
			return { role: "toolResult", toolName: name, toolCallId: name, timestamp: 1, isError: false,
				content: [{ type: "text", text: "ok" }], details: name === "read" ? {} :
					{ shellExecution: { version: 1, producer: "local-shell", started: true,
						executionStatus: "exited", sideEffects: "unknown", retryGuidance: "inspect_before_retry",
						cwd: "fixture", exitCode: scenario === "failure" && runs === 2 ? 3 : 0, signal: null, termination: "exit",
						output: { complete: true, log: "not_needed", cleanup: "not_needed", tailTruncated: false } } } };
		},
		async dispose() { released++; },
	};
	const signal = new AbortController().signal;
	const verify = () => team.verify(verification.requestId, commands, async () => { opens++; return channel; }, signal);
	const result = await verify();
	assert.equal(result.taskId, original);
	assert.equal(result.verificationId, scenario === "task before" ? undefined : id);
	if (scenario === "task after") team.selectTask("check release");
	if (scenario === "failure") team.invalidate();
	const state = team.checkStatus(verification.requestId);
	assert.equal(state.result?.status, "stale");
	assert.equal(state.result.checks, result.checks);
	assert.equal(state.evidence?.applicability, scenario === "failure" ? "workspace_changed" : revision ? "assignment_changed" : "task_changed");
	assert.equal(state.evidence.recordedStatus, scenario === "failure" ? "failed" : scenario === "task after" ? "unverified" : "stale");
	assert.deepEqual(state.evidence.commands, scenario === "failure" ? ["exit_zero", "exit_nonzero", "not_run"] :
		scenario === "task during" || revision ? ["exit_zero", "not_run", "not_run"] :
		Array(3).fill(scenario === "task before" ? "not_run" : "exit_zero"));
	if (runs) assert.equal(state.result.checks[0].sideEffects, "unknown");
	assert.equal((await verify()).status, "stale");
	await tick();
	finish("review", { status: "waiting", text: "done" });
	await team.waitForIdle();
	team.post({ to: "review", kind: "work", text: "Check the current candidate" });
	await tick();
	assert.equal(JSON.parse(team.board("id-review", operation)).taskId, original);
	const next = { ...verification, commands, requestId: "new-check" };
	team.board("id-review", { ...request, post: { ...request.post, verification: next } });
	assert.equal(team.checkStatus(next.requestId).request.taskId, team.summary().taskId);
	assert.equal(team.checkStatus(next.requestId).request.taskRevision, team.summary().taskRevision);
	const sourceId = team.summary().rootSourceId!;
	const criterion = { sourceId, name: "suite", kind: "exit_zero" as const, evidenceId: next.requestId };
	if (revision) {
		assert.equal(team.checkStatus(next.requestId).request.sourceId, undefined);
		assert.throws(() => team.track(criterion), /no sourceId/i);
		assert.throws(() => team.track({ ...criterion, sourceId: 2 }), /no sourceId/i);
	} else {
		assert.equal(team.track(criterion).state, "pending");
		if (scenario.startsWith("task ")) assert.throws(() =>
			team.track({ ...criterion, name: "old", evidenceId: verification.requestId }), /current task/);
	}
	assert.equal(team.checkStatus(next.requestId).issue, undefined);
	assert.equal(opens, scenario === "task before" ? 0 : 1);
	assert.equal(released, opens);
	assert.equal(runs, scenario === "task before" ? 0 : scenario === "task during" || revision ? 1 : scenario === "failure" ? 2 : 3);
});

function verificationChannel(counters: { runs: number; releases: number }, exitCode = 0, input = "same"): VerificationChannel {
	return {
		async execute(name) {
			if (name !== "read") counters.runs++;
			return { role: "toolResult", toolName: name, toolCallId: name, timestamp: 1, isError: false,
				content: [{ type: "text", text: name === "read" ? input : "same" }], details: name === "read" ? {} :
					{ sandbox: true, shellExecution: { version: 1, producer: "local-shell", started: true,
						executionStatus: "exited", sideEffects: "unknown", retryGuidance: "inspect_before_retry",
						cwd: "fixture", exitCode, signal: null, termination: "exit",
						output: { complete: true, log: "not_needed", cleanup: "not_needed", tailTruncated: false } } } };
		},
		async dispose() { counters.releases++; },
	};
}

test("repair progress comes from current observed inputs and exits, never a new receipt ID", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("build tests");
	accept(member("author", undefined, true), reviewer);
	await tick();
	finish("author", { status: "waiting", text: "ready" });
	await tick();
	const counts = { runs: 0, releases: 0 };
	const signal = new AbortController().signal;
	const send = (checkId: string) => team.board("id-review", { ...repair, post: { ...repair.post, checkId } });
	const ack = (worker: string) => {
		const page = JSON.parse(team.board(worker, { op: "read" }));
		team.board(worker, { op: "read", cursor: page.cursor });
		return page.messages[0];
	};
	for (const input of ["first", "changed", "first"]) {
		const requestId = counts.runs === 1 ? "验证".repeat(20) : "check-" + counts.runs;
		assert.throws(() => send(requestId), /current failed/);
		team.board("id-review", { ...request, post: { ...request.post, verification: { ...verification, requestId } } });
		finish("review", { status: "blocked", text: "verify" });
		await team.waitForIdle();
		team.read(JSON.parse(team.read()).cursor);
		const result = await team.verify(requestId, verification.commands, async () => verificationChannel(counts, 1, input), signal);
		assert.equal(result.status, "failed");
		await tick();
		assert.equal(ack("id-review").verification.requestId, requestId);
		const id = send(requestId);
		finish("review", { status: "waiting", text: "recheck" });
		if (counts.runs === 3) {
			assert.equal(id, REPAIR_PAUSED);
			await team.waitForIdle();
			assert.equal(team.status("review").repairDecision?.prior.checkId, "check-0");
			break;
		}
		await tick();
		assert.equal(ack("id-author").checkId, requestId);
		finish("author", { status: "done", text: "check the candidate" });
		await tick();
		assert.equal(ack("id-review").replyTo, id);
		assert.throws(() => send(requestId), /current failed/);
	}
	assert.equal(team.repairStatus().rounds, 2);
	assert.deepEqual(counts, { runs: 3, releases: 3 });
});

test("retests keep the original failure and success across receipt rollover without replay or task bleed", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("build tests");
	accept(member("author", undefined, true), reviewer);
	await tick();
	finish("author", { status: "waiting", text: "ready" });
	await tick();
	const send = (checkId: string) => team.board("id-review", { ...repair, post: { ...repair.post, checkId } });
	const counts = { runs: 0, releases: 0 };
	const signal = new AbortController().signal;
	let next: string | undefined;
	async function run(exit: number, input = "same", command = "npm test") {
		const requestId: string = next ?? "run-" + counts.runs;
		const commands = [{ ...verification.commands[0], command }];
		// The initial implicit source must share failure history with an explicit retest.
		team.board("id-review", { ...request, post: { ...request.post, verification: { ...verification, requestId, commands,
			...(counts.runs && { sourceId: 1 }) } } });
		finish("review", { status: "blocked", text: "verify" });
		await team.waitForIdle();
		team.read(JSON.parse(team.read()).cursor);
		const result = await team.verify(requestId, commands, async () => verificationChannel(counts, exit, input), signal);
		assert.equal(await team.verify(requestId, commands, async () => assert.fail("replayed"), signal), result);
		await tick();
		const page = JSON.parse(team.board("id-review", { op: "read" }));
		assert.deepEqual(page.messages[0].verification, result);
		next = JSON.parse(team.board("id-review", { op: "read", cursor: page.cursor })).nextVerificationId;
		return result;
	}
	const failure = await run(3);
	assert.equal(failure.failureKind, "command_failed");
	const diagnosis = team.classifyFailure(failure.requestId, "environment", "runtime missing");
	assert.deepEqual(team.classifyFailure(failure.requestId, "environment", "runtime missing"), diagnosis);
	assert.throws(() => team.classifyFailure(failure.requestId, "test", "changed"), /cannot be rewritten/);
	assert.throws(() => send(failure.requestId), /VERIFICATION_CONFLICT/);
	const duplicate = await run(3);
	assert.throws(() => send(duplicate.requestId), /VERIFICATION_CONFLICT/);
	team.classifyFailure(duplicate.requestId, "test", "missing fixture");
	assert.equal(team.checkStatus(failure.requestId).history?.repairConflict?.requestId, duplicate.requestId);
	assert.equal((await run(0, "changed")).mixed, undefined);
	assert.equal((await run(0, "same", "npm run check")).mixed, undefined);
	const success = await run(0);
	const mixed = { failureId: failure.requestId, successId: success.requestId };
	const criterion = { sourceId: 1, name: "suite", kind: "exit_zero" as const, evidenceId: success.requestId };
	assert.equal(team.track(criterion).state, "mixed");
	const revision = team.revision;
	assert.equal(team.track(criterion).version, 1);
	assert.equal(team.revision, revision);
	assert.deepEqual(success.mixed, mixed);
	assert.equal(success.status, "unverified");
	assert.throws(() => team.classifyFailure(success.requestId, "test", "wrong"), /nonzero/);
	assert.equal(team.checkStatus(failure.requestId).history?.failure.exitCode, 3);
	assert.equal(team.summary().verificationHistory?.mixedChecks, 1);
	const reverse = await run(2, "changed");
	assert.equal(reverse.mixed?.failureId, reverse.requestId);
	assert.throws(() => send(reverse.requestId), /VERIFICATION_CONFLICT/);
	assert.equal(team.repairStatus().rounds, 0);
	assert.equal(team.summary().verificationHistory?.mixedChecks, 2);
	for (let i = 0; i < VERIFICATION_RECEIPTS; i++) await run(0, "other-" + i);
	assert.deepEqual((await run(0)).mixed, mixed);
	assert.equal(team.completion().firstGap?.state, "expired");
	await assert.rejects(team.verify(failure.requestId, verification.commands, async () => assert.fail("replayed"), signal), /expired/);
	const archived = JSON.parse(team.readVerification(failure.requestId));
	assert.equal(archived.state, "expired");
	assert.equal(archived.history.failure.verificationId, failure.verificationId);
	assert.equal(archived.history.success.requestId, success.requestId);
	assert.equal(archived.result, undefined);
	assert.deepEqual(archived.history.attribution, diagnosis.attribution);
	team.classifyFailure(reverse.requestId, "intermittent", "inconsistent on same inputs");
	assert.equal(JSON.parse(team.readVerification(reverse.requestId)).history.attribution.cause, "intermittent");
	team.coordination.user("revise requirement #1 Accept another baseline");
	const superseded = await run(0);
	assert.equal(superseded.status, "stale");
	assert.equal(superseded.mixed, undefined);
	assert.deepEqual(counts, { runs: VERIFICATION_RECEIPTS + 7, releases: VERIFICATION_RECEIPTS + 7 });
	team.selectTask("new task");
	assert.equal(team.summary().verificationHistory, undefined);
	assert.throws(() => team.readVerification(failure.requestId), /expired/);
});

test("rolling user sources keep the active restriction and never reuse an expired number", async t => {
	const { team } = fixture();
	t.after(() => team.drain());
	team.selectTask("Do not publish");
	const plan = team.coordination;
	plan.user("withdraw requirement #99999");
	for (let i = 0; i < BOARD_RECORDS - 1; i++) plan.user("check " + i);
	assert.equal(team.summary().incompleteSources, true);
	assert.equal(JSON.parse(plan.revisions.read(1)).text, "Do not publish");
	const projected = JSON.parse(team.coordinationContext());
	assert.equal(projected.goalExcerpt, "Do not publish");
	assert.equal(projected.otherSources.length + projected.omittedSources, BOARD_RECORDS - 1);
	assert.ok(projected.omittedSources > 0);
	assert.match(projected.sourceGuidance, /previousSourceId/);
	assert.equal(team.summary().sourceConflicts, 1);
	// Resolving the oldest conflict and evicting it are the same removal.
	plan.user("withdraw requirement #2");
	assert.equal(team.summary().sourceConflicts, undefined);
	assert.throws(() => plan.revisions.read(2), /expired/);
	plan.user("withdraw requirement #2");
	assert.equal(team.summary().sourceConflicts, 1);
	assert.equal(JSON.parse(team.coordinationContext()).sourceConflicts, 1);
	plan.user("revise requirement #1 Read only");
	assert.equal(team.summary().rootSourceId, team.summary().latestSourceId);
	assert.match(team.coordinationContext(), /Read only/);
	team.selectTask("another task");
	assert.equal(team.summary().taskRevision, 1);
	assert.throws(() => plan.revisions.read(1), /expired/);
	assert.equal(team.summary().sourceConflicts, undefined);
});

test("idle alone never proves declared coverage, and rechecking references never starts work", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("earlier task");
	team.selectTask("run the unit suite");
	const sourceId = team.summary().rootSourceId!;
	assert.equal(sourceId, 2);
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	const panel = new SwarmPanel(team, { terminal: { rows: 24 }, requestRender() {} } as unknown as import("@super-pi/tui").TUI, () => {});
	assert.doesNotMatch(panel.render(100).join(""), /覆盖|验收/);
	accept(reviewer);
	await tick();
	// The verifier may ask before the coordinator has registered the first condition.
	team.board("id-review", request);
	const criterion = { sourceId, name: "suite", kind: "exit_zero" as const };
	assert.equal(team.track(criterion).state, "missing");
	assert.match(panel.render(22).join(""), /条件待核对/);
	finish("review", { status: "blocked", text: "verify" });
	await team.waitForIdle();
	const counts = { runs: 0, releases: 0 };
	await team.verify(verification.requestId, verification.commands, async () => verificationChannel(counts), new AbortController().signal);
	await tick();
	finish("review");
	await team.waitForIdle();
	const link = { ...criterion, evidenceId: verification.requestId, version: 1 };
	assert.equal(team.track(link).state, "covered");
	assert.equal(team.track(link).version, 2);
	assert.equal(team.checkStatus(verification.requestId).request.sourceId, sourceId);
	assert.equal(team.completion().blocker, "pending_event");
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(team.completion().acceptance, "declared_facts_only");
	const frame = panel.render(100);
	assert.match(frame.join(""), /上次覆盖 1\/1.*验收待确认/);
	assert.match(panel.render(22).join(""), /上次覆盖 1\/1/);
	const release = await team.acquireTool("read", {}, false, "coordinator");
	const during = team.summary().completion;
	release();
	assert.equal(during.activity, "active");
	assert.equal(during.acceptance, "incomplete");
	assert.equal(team.completion().activity, "idle");
	team.coordination.user("进度如何？");
	assert.equal(team.summary().completion.acceptance, "declared_facts_only");
	team.coordination.user("also test the CLI");
	assert.match(panel.render(100).join(""), /条件待核对/);
	assert.equal(team.completion().unmappedSources, 1);
	assert.throws(() => team.track({ ...link, sourceId: sourceId + 1, version: undefined }), /same task and source/);
	const updated = panel.render(100);
	assert.match(updated.join(""), /上次覆盖 1\/1.*未关联要求 1/);
	assert.equal(team.completion().acceptance, "incomplete");
	assert.equal(panel.render(100), updated);
	const unlock = await team.acquireTool("bash", {}, true, "coordinator");
	const queued = team.acquireTool("read", {}, false, "coordinator");
	const waiting = team.completion();
	unlock();
	const next = await queued;
	const reading = team.completion();
	next();
	assert.ok(queued instanceof Promise);
	assert.equal(waiting.activity, "active");
	assert.equal(reading.activity, "active");
	assert.equal(team.completion().activity, "idle");
	assert.equal(team.completion().firstGap?.state, "workspace_changed");
	assert.match(panel.render(100).join(""), /上次覆盖 0\/1/);
	assert.equal(team.requestWait(), "no_active_work");
	team.selectTask("ordinary investigation");
	assert.doesNotMatch(panel.render(100).join(""), /上次覆盖|验收/);
	assert.deepEqual(counts, { runs: 1, releases: 1 });
});

test("verification dependencies invalidate only linked observations until the shared workspace changes", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("Check compatibility without publishing");
	team.coordination.user("Check documentation too");
	accept(reviewer);
	await tick();
	const counts = { runs: 0, releases: 0 };
	const channel = verificationChannel(counts);
	const commands = [{ ...verification.commands[0], command: "git diff --stat" }];
	const submit = (requestId: string, sourceId: number, dependsOn?: string[]) => team.board("id-review", {
		...request, post: { ...request.post, verification: { ...verification, requestId, commands, sourceId,
			...(dependsOn && { dependsOn }) } },
	});
	const signal = new AbortController().signal;
	async function run(id: string, source: number, inputs?: string[]) {
		submit(id, source, inputs);
		finish("review", { status: "blocked", text: "verify" });
		await team.waitForIdle();
		const result = await team.verify(id, commands, async () => channel, signal);
		await tick();
		return result;
	}
	assert.throws(() => submit("cycle", 1, ["cycle"]), /cycle.*cycle/);
	assert.throws(() => submit("early", 1, ["missing"]), /Missing.*missing/);
	assert.equal(team.activity.checks, 0);
	const base = { sourceId: 1, name: "compatibility", kind: "exit_zero" as const };
	assert.equal(team.track(base).state, "missing");
	await run("base", 1);
	assert.throws(() => team.track({ ...base, sourceId: 2, evidenceId: "base" }), /same task and source/);
	assert.equal(team.track({ ...base, version: 1, evidenceId: "base" }).state, "covered");
	assert.equal(team.completion().unmappedSources, 1);
	await run("build", 2, ["base"]);
	await run("test", 2, ["build"]);
	await run("combined", 2, ["base", "test"]);
	await run("docs", 2);
	team.track({ sourceId: 2, name: "combined", kind: "exit_zero", evidenceId: "combined" });
	assert.equal(team.completion().covered, 2);
	assert.equal(team.completion().acceptance, "incomplete");
	assert.equal(team.track({ sourceId: 2, name: "stable", kind: "stable_candidate", evidenceId: "docs" }).state, "stability_unproven");
	assert.throws(() => submit("build", 2), /already in use/);
	assert.throws(() => submit("base", 2), /already in use/);
	team.coordination.user("澄清要求 #1 指现有协议");
	team.coordination.user("再补一份汇总");
	assert.equal(team.checkStatus("combined").result?.status, "unverified");
	team.coordination.user("修订要求 #1 同时检查两端");
	assert.equal(team.checkStatus("base").issue, "source_changed");
	const completion = JSON.parse(team.coordinationContext()).completion;
	assert.equal(completion.total, 2);
	assert.equal(completion.unmappedSources, 2);
	assert.equal(completion.firstGap.state, "dependency_changed");
	for (const id of ["build", "test", "combined"]) {
		const state = team.checkStatus(id);
		assert.equal(state.result?.status, "stale");
		assert.equal(state.evidence?.applicability, "dependency_changed");
		assert.equal(state.evidence.recordedStatus, "unverified");
		assert.equal(state.request.taskRevision, 2);
	}
	assert.equal((await run("late", 1)).status, "stale");
	assert.equal((await run("future", 5)).status, "stale");
	assert.equal(team.checkStatus("future").issue, "source_unavailable");
	assert.equal(counts.runs, 5);
	assert.equal(counts.releases, 5);
	assert.equal(team.checkStatus("docs").result?.status, "unverified");
	team.invalidate();
	assert.equal(team.checkStatus("docs").evidence?.applicability, "workspace_changed");
	team.coordination.user("撤回要求 #2");
	assert.equal(team.checkStatus("docs").issue, "source_changed");
	assert.equal(team.completion().acceptance, "not_assessed");
	team.selectTask("other");
	assert.deepEqual(team.readCriteria(0).items, []);
	assert.throws(() => team.track(base), /active instruction/);
});

for (const scenario of ["run", "read-only follow-up", "batch"]) test("verification evidence across epochs and receipt turnover: " + scenario, async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(reviewer);
	await tick();
	const counts = { runs: 0, releases: 0 };
	const channel = verificationChannel(counts);
	const signal = new AbortController().signal;
	const open = async () => channel;
	const limit = VERIFICATION_RECEIPTS;
	// Two replacements exercise issued IDs and eviction. Long runs belong to the allocation benchmark.
	const count = scenario === "batch" ? 1 : scenario === "read-only follow-up" ? 2 : limit + 2;
	const firstCommands = scenario === "batch" ? [verification.commands[0], verification.commands[0]] : verification.commands;
	let nextId: string | undefined;
	const accepted: string[] = [];
	for (let i = 0; i < count; i++) {
		const requestId = nextId ?? "check-" + i;
		accepted.push(requestId);
		const commands = i && scenario === "read-only follow-up" ?
			[{ ...verification.commands[0], command: "git diff --stat" }] : i === 1 && scenario === "run" ?
			[{ ...verification.commands[0], command: "npm run check" }] : firstCommands;
		const id = team.board("id-review", { ...request, post: { ...request.post, verification: { ...verification, requestId, commands } } });
		finish("review", { status: "blocked", text: "verify" });
		await team.waitForIdle();
		const page = JSON.parse(team.read());
		assert.equal(page.messages[0].verification.requestId, requestId);
		team.read(page.cursor);
		const observed = await team.verify(requestId, commands, open, signal);
		assert.equal(observed.checks.length, commands.length);
		for (const result of observed.checks) assert.equal(result.exitCode, 0);
		await tick();
		const reply = JSON.parse(team.board("id-review", { op: "read" }));
		assert.equal(reply.messages.length, 1);
		const ack = JSON.parse(team.board("id-review", { op: "read", cursor: reply.cursor }));
		nextId = ack.nextVerificationId;
		assert.equal(typeof nextId, i + 1 < limit ? "undefined" : "string");
		assert.equal(observed.status, "unverified");
		assert.equal(observed.verificationId, id);
		assert.equal(observed.previousRequestId, i === 1 && scenario === "run" ? accepted[0] : undefined);
		assert.equal(await team.verify(requestId, commands, open, signal), observed);
		if (i <= 2) {
			const { evidence } = team.checkStatus(requestId);
			assert.equal(evidence?.stable, false);
			assert.deepEqual(evidence.commands, Array(commands.length).fill("exit_zero"));
			assert.equal(evidence.applicability, "stability_unproven");
			if (i > 0) {
				const first = team.checkStatus(accepted[0]);
				assert.equal(first.result?.status, scenario === "run" ? "stale" : "unverified");
				assert.equal(first.evidence?.recordedStatus, "unverified");
				assert.equal(first.evidence.applicability, scenario === "run" ? "workspace_changed" : "stability_unproven");
				assert.notEqual(first.result.verificationId, id);
				assert.equal(first.evidence.candidateId, evidence.candidateId);
				assert.equal(first.evidence.criterionId, evidence.criterionId);
				assert.equal(first.evidence.criterionVersion === evidence.criterionVersion, i === 2);
			}
		}
		if (nextId) {
			assert.equal(JSON.parse(team.board("id-review", { op: "read" })).nextVerificationId, nextId);
			assert.throws(() => team.board("id-review", request), /VERIFICATION_ID/);
		}
		if (i >= limit) {
			const expired = accepted[i - limit];
			assert.throws(() => team.checkStatus(expired), /expired/);
			await assert.rejects(team.verify(expired, commands, open, signal), /expired/);
			assert.throws(() => team.board("id-review", { ...request, post: { ...request.post,
				verification: { ...verification, requestId: expired } } }), /VERIFICATION_ID/);
		}
	}
	assert.equal(team.pendingChecks().length, 0);
	// Same inputs. Separate writes invalidate prior evidence, read-only follow-ups and batches do not.
	const first = await team.verify(accepted[Math.max(0, count - limit)], firstCommands, open, signal);
	assert.equal(first.status, scenario === "run" ? "stale" : "unverified");
	assert.equal(team.epoch, scenario === "run" ? count : 1);
	assert.equal(counts.runs, count * firstCommands.length);
	assert.equal(counts.releases, count);
});

test("verification recycling waits for the coordinator's issued prefix and does not consume an ID on failure", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	accept(reviewer);
	await tick();
	let cursor = "", next: string | undefined;
	for (let i = 0; i < VERIFICATION_RECEIPTS; i++) {
		const id = team.board("id-review", { ...request, post: { ...request.post,
			verification: { ...verification, requestId: "held-" + i } } });
		finish("review", { status: "blocked", text: "verify" });
		await team.waitForIdle();
		if (!i) cursor = JSON.parse(team.read()).cursor;
		team.decide("resume", "review", id, "Decline");
		await tick();
		const result = JSON.parse(team.board("id-review", { op: "read" }));
		next = JSON.parse(team.board("id-review", { op: "read", cursor: result.cursor })).nextVerificationId;
	}
	assert.ok(next);
	const fresh = { ...request, post: { ...request.post, verification: { ...verification, requestId: next } } };
	assert.throws(() => team.board("id-review", fresh), /VERIFICATION_BUSY/);
	assert.equal(team.checkStatus("held-0").state, "completed");
	assert.equal(JSON.parse(team.read()).cursor, cursor);
	const nextPage = JSON.parse(team.read(cursor));
	assert.equal(nextPage.messages[0].verification.requestId, "held-1");
	team.read(cursor);
	team.board("id-review", fresh);
	assert.throws(() => team.checkStatus("held-0"), /expired/);
	assert.equal(team.checkStatus("held-1").state, "completed");
	assert.equal(team.checkStatus(next).state, "pending");
	assert.match(team.board("id-review", fresh), /pending/);
	assert.throws(() => team.board("id-review", { ...fresh, post: { ...fresh.post,
		verification: { ...fresh.post.verification, purpose: "changed" } } }), /already in use/);
});

test("verification recycling preserves unread results, worker identity and pending cleanup", () => {
	const board = new Board();
	board.reserve([reviewer, { ...member("other"), capability: "verifier" }, member("reader"),
		{ ...member("third"), capability: "verifier" }]);
	const spec = (worker: string, requestId: string) => requestFor({ ...verification, requestId }, worker, "team", 0);
	for (let i = 0; i < VERIFICATION_RECEIPTS; i++) {
		const item = board.request(spec("id-review", "hold-" + i));
		board.read("coordinator", JSON.parse(board.read("coordinator")).cursor);
		const result = observation(item.request, 0);
		result.status = "rejected";
		board.reply(result);
		item.state = "completed";
		item.result = result;
	}
	const page = JSON.parse(board.read("id-review"));
	assert.equal(page.nextVerificationId, undefined);
	assert.equal(JSON.parse(board.read("id-reader")).nextVerificationId, undefined);
	assert.equal(JSON.parse(board.read("coordinator")).nextVerificationId, undefined);
	const next = JSON.parse(board.read("id-other")).nextVerificationId;
	assert.ok(next);
	assert.throws(() => board.request(spec("id-review", next)), /VERIFICATION_ID/);
	assert.throws(() => board.request(spec("id-other", next)), /VERIFICATION_BUSY/);
	board.finish("id-review", 0, "completed", "finished");
	while (board.bytes < BOARD_BYTES - 2 * POST_BYTES)
		board.post("coordinator", { to: "reader", kind: "note", text: "x".repeat(POST_BYTES) });
	assert.throws(() => board.request(spec("id-other", next)), /Board capacity exhausted/);
	assert.equal(board.check("hold-0")?.state, "completed");
	assert.equal(JSON.parse(board.read("id-other")).nextVerificationId, next);
	board.finish("id-reader", 0, "completed", "closed");
	const check = board.request(spec("id-other", next));
	assert.equal(board.check("hold-0"), undefined);
	assert.equal(board.check(next), check);
	assert.equal(board.check("hold-1")?.state, "completed");
	board.read("coordinator", JSON.parse(board.read("coordinator")).cursor);
	check.state = "cancelled";
	check.controller = new AbortController();
	board.finish("id-other", 0, "killed", "");
	assert.equal(check.unread, 0);
	assert.equal(board.records, 4);
	// Leave every new coordinator page unread. The only remaining potential victim is still cleaning up.
	for (let i = 1; i < VERIFICATION_RECEIPTS; i++) {
		const token = JSON.parse(board.read("id-third")).nextVerificationId;
		const held = board.request(spec("id-third", token));
		const result = observation(held.request, 0);
		result.status = "rejected";
		board.reply(result);
		held.state = "completed";
		held.result = result;
		board.read("id-third", JSON.parse(board.read("id-third")).cursor);
	}
	const last = spec("id-third", JSON.parse(board.read("id-third")).nextVerificationId);
	assert.throws(() => board.request(last), /VERIFICATION_BUSY/);
	assert.equal(board.check(next), check);
	check.controller = undefined;
	board.retire(check);
	board.request(last);
	assert.equal(board.check(next), undefined);
	board.dispose();
	assert.equal(board.check(last.requestId), undefined);
	assert.equal(board.check(next), undefined);
});

test("fully served shared reports release bytes on demand and invalidate only the selected detail", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	const count = BOARD_BYTES / POST_BYTES;
	const text = "original-evidence".padEnd(POST_BYTES, ".");
	for (let i = 0; i < count; i++) {
		const name = "reader" + i;
		accept(member(name));
		await tick();
		finish(name, { status: "done", text });
		await team.waitForIdle();
		team.wake.acknowledge(team.wake.snapshot());
	}
	assert.equal(team.remaining, 0);
	assert.equal(team.readMember("reader0"), team.outcome("reader0"));
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	let paints = 0;
	const panel = new SwarmPanel(team, { terminal: { rows: 32 }, requestRender() { paints++; } } as unknown as import("@super-pi/tui").TUI, () => {});
	t.after(() => panel.dispose());
	assert.match(panel.render(120).join("\n"), /original-evidence/);
	assert.equal(team.remaining, 0);
	const first = JSON.parse(team.readReport("reader0"));
	assert.equal(first.text, text);
	assert.deepEqual(JSON.parse(team.readReport("reader0")), first);
	assert.equal(team.remaining, 1);
	assert.equal(paints, 0);
	team.selectTask("next");
	assert.equal(team.remaining, 1);
	accept(member("reader0-2"));
	assert.equal(paints, 1);
	assert.match(panel.render(120).join("\n"), /报告正文已过期/);
	assert.doesNotMatch(panel.render(120).join("\n"), /original-evidence/);
	assert.equal(team.status("reader0").reportExpired, true);
	assert.deepEqual(JSON.parse(team.readReport("reader0", 2)), { ...first, expired: true, text: "" });
	assert.equal(team.outcome("reader1")!.text, text);
	assert.equal(JSON.parse(team.readReport("reader1")).text, text);
	await tick();
	const stable = panel.render(120);
	const prior = paints;
	team.post({ kind: "note", to: "reader0-2", text: "new brief" });
	assert.equal(team.outcome("reader1")!.expired, true);
	assert.equal(panel.render(120), stable);
	assert.equal(paints, prior);
	finish("reader0-2", { status: "done", text: "new" });
	await team.waitForIdle();
	assert.equal(JSON.parse(team.readReport("reader0-2")).text, "new");
	assert.equal(JSON.parse(team.readReport("reader0")).expired, true);
	assert.throws(() => team.post({ to: "reader0", kind: "work", text: "old" }));
});

test("member pages and reveal pages independently protect bodies, including on partial reread", () => {
	const board = new Board();
	const escaped = "\u0002".repeat(POST_BYTES);
	board.reserve([member("first"), member("blind", "secret"), member("other")]);
	board.finish("id-first", 3, "completed", escaped);
	board.finish("id-blind", 3, "completed", escaped);
	board.finish("id-other", 3, "completed", "z".repeat(POST_BYTES));
	const first = board.outcome("id-first")!;
	const count = BOARD_BYTES / POST_BYTES;
	for (let i = 3; i < count; i++) board.reserve([member("pending" + i)]);
	assert.equal(board.availableSubmissions, 0);
	assert.equal(board.outcome("id-blind"), undefined);
	const blind = board.reveal("secret")[0];
	function page(item: typeof first, offset = 0, limit?: number) { return JSON.parse(reportPage(item, offset, board, limit)); }
	assert.equal(page(blind, page(blind).nextOffset).nextOffset, undefined);
	assert.equal(board.availableSubmissions, 0);
	assert.equal(page(first, escaped.length - 1).text.length, 1);
	const next = page(first).nextOffset;
	assert.ok(next);
	assert.throws(() => page(first, escaped.length));
	assert.equal(board.availableSubmissions, 0);
	assert.equal(page(first, next).text, escaped.slice(next));
	assert.equal(board.availableSubmissions, 1);
	assert.throws(() => board.reserve([member("other")]), /Duplicate/);
	assert.equal(board.outcome("id-first"), first);
	assert.equal(page(first).nextOffset, next);
	assert.equal(board.availableSubmissions, 0);
	page(board.outcome("id-other")!);
	board.reserve([member("new")]);
	assert.equal(board.bytes, BOARD_BYTES);
	assert.equal(board.outcome("id-other")?.expired, true);
	assert.equal(board.outcome("id-first"), first);
	assert.equal(board.outcome("id-blind"), blind);
	// A gap cannot finish the report. Retrying a clipped noninitial page may
	// cross the old boundary without ever starting a page there.
	assert.equal(page(first, next + 1).nextOffset, undefined);
	assert.equal(board.availableSubmissions, 0);
	assert.equal(page(first, next, 256).nextOffset, next + 256);
	const retry = page(first, next, 100);
	assert.equal(retry.nextOffset, next + 100);
	assert.equal(board.availableSubmissions, 0);
	assert.equal(retry.text + page(first, retry.nextOffset).text, escaped.slice(next));
	assert.equal(board.availableSubmissions, 1);
	// If it was the final page that got clipped, rereading pins it until the new tail.
	const partial = page(first, next, 150);
	assert.equal(board.availableSubmissions, 0);
	assert.equal(page(first, partial.nextOffset).nextOffset, undefined);
	board.reserve([member("again")]);
	assert.equal(board.outcome("id-first")!.expired, true);
	assert.equal(board.availableSubmissions, 0);
	page(first);
	assert.equal(board.availableSubmissions, 0);
	revealPage(board.reveal("secret"), 0, board);
	assert.equal(board.availableSubmissions, 1);
	board.reserve([member("pressure")]);
	assert.equal(board.outcome("id-blind")?.expired, true);
	assert.equal(board.hasUnrevealedGroup, false);
	const expired = board.reveal("secret");
	assert.equal(expired[0], board.outcome("id-blind"));
	assert.equal(JSON.parse(revealPage(expired, 0, board))[0].text, "");
	board.dispose();
	assert.equal(board.availableSubmissions, count);
});

test("record pressure keeps unread senders, predecessors, unresolved failures and reports being paged", () => {
	const board = new Board();
	const pinned = [member("reader"), member("author", undefined, true), { ...member("child"), after: "author" },
		member("failed"), member("long"), member("gone")];
	board.reserve(pinned);
	board.post("id-reader", { kind: "note", to: "coordinator", text: "note" });
	const issued = JSON.parse(board.read("coordinator"));
	board.finish("id-failed", 0, "failed", "");
	reportPage(board.outcome("id-failed")!, 0, board);
	for (const name of ["reader", "author", "long", "gone"]) {
		board.finish("id-" + name, 0, "completed", name === "long" ? "\u0002".repeat(POST_BYTES) : name);
		reportPage(board.outcome("id-" + name)!, 0, board);
	}
	const count = BOARD_RECORDS - board.records;
	for (let i = 0; i < count; i++) {
		const current = member("old" + i);
		board.reserve([current]);
		board.finish(current.workerId, 0, "completed", "x");
	}
	assert.equal(board.availableSubmissions, 1);
	assert.throws(() => board.reserve([member("bad"), member("batch")]), /capacity/);
	assert.equal(board.resolve("gone"), "id-gone");
	board.reserve([member("new")]);
	assert.throws(() => board.resolve("gone"), /expired/);
	assert.throws(() => board.reserve([member("gone")]));
	for (const name of ["reader", "author", "failed", "long"]) assert.equal(board.outcome("id-" + name)?.name, name);
	assert.equal(board.availableSubmissions, 0);
	board.read("coordinator", issued.cursor);
	board.read("coordinator", issued.cursor);
	assert.equal(board.availableSubmissions, 2);
	board.finish("id-child", 0, "completed", "child");
	assert.equal(board.availableSubmissions, 3);
	board.dispose();
});

test("turnover retires settled chains, keeps skipped review facts and updates only the visible panel", async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	team.selectTask("build a project");
	const { SwarmPanel } = await import("../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts");
	(await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts")).initTheme("dark", false);
	let renders = 0;
	const panel = new SwarmPanel(team, { terminal: { rows: 32 }, requestRender() { renders++; } } as unknown as import("@super-pi/tui").TUI, () => {});
	t.after(() => panel.dispose());
	accept(member("entry0", undefined, true), reviewer);
	await tick();
	finish("entry0", { status: "failed" });
	await team.waitForIdle();
	assert.equal(JSON.parse(team.readReport("review")).exit, "killed");
	team.readReport("entry0");
	accept({ ...member("entry2", undefined, true), replaces: "entry0" });
	await tick();
	finish("entry2");
	await team.waitForIdle();
	team.readReport("entry2");
	accept(member("entry3", "old"));
	await tick();
	finish("entry3", { status: "failed" });
	await team.waitForIdle();
	team.readReveal("old");
	team.recover("entry3", "completed locally");
	const reviewId = team.status("review").review!.reviewId;
	for (let i = 4; i < BOARD_RECORDS; i += FIXTURE_CONCURRENCY) {
		const batch = Array.from({ length: FIXTURE_CONCURRENCY }, (_, j) => member("entry" + (i + j)));
		if (i === 4) for (let k = 0; k < 2; k++) batch[k] = { ...batch[k], capability: "verifier" };
		accept(...batch);
		await tick();
		for (const item of batch) finish(item.name);
		await team.waitForIdle();
		for (const item of batch) team.readReport(item.name);
		if (i === 4) assert.equal(team.recordReview(reviewId, "id-entry4", "No findings").state, "reviewed");
		team.wake.acknowledge(team.wake.snapshot());
	}
	assert.match(panel.render(100).join("\n"), /entry0\b/);
	renders = 0;
	accept(member("new1"), member("new2"), member("new3"), member("new4"), member("new5"));
	assert.equal(renders, 1);
	assert.equal(team.size, 5);
	assert.equal(team.coordination.participants.size, BOARD_RECORDS);
	assert.equal(team.activity.rows.size, BOARD_RECORDS);
	assert.equal(team.activity.counts.done, BOARD_RECORDS - 5);
	assert.equal(team.activity.counts.recovered + team.activity.counts.stopped, 0);
	assert.equal(team.summary().done, BOARD_RECORDS - 3);
	assert.equal(team.summary().failed, 2);
	assert.equal(team.summary().recovered, 2);
	assert.equal(team.summary().stopped, 1);
	assert.equal(team.summary().archived, 5);
	assert.equal(team.summary().archivedSkippedReviews![0].state, "unavailable");
	assert.deepEqual(JSON.parse(team.coordinationContext()).skippedReviews, [{ name: "review", author: "entry0", state: "unavailable" }]);
	team.recordReview(reviewId, "id-entry5", "Independent confirmation");
	assert.equal(team.summary().archivedSkippedReviews![0].state, "reviewed");
	assert.equal(JSON.parse(team.coordinationContext()).skippedReviews, undefined);
	assert.doesNotMatch(panel.render(100).join("\n"), /entry[0-4]\b/);
	for (const name of ["entry0", "review", "entry2", "entry3", "entry4"]) {
		assert.equal(team.coordination.participants.has("id-" + name), false);
		assert.equal(team.activity.rows.has("id-" + name), false);
		assert.throws(() => team.readReport(name), /expired/);
	}
	assert.throws(() => team.readReveal("old", 1), /expired/);
	team.selectTask("next");
	assert.equal(team.summary().recovered, 0);
	assert.equal(team.summary().archivedSkippedReviews, undefined);
});

test("board pressure charges messages and reserved verification replies only on commit", () => {
	const board = new Board();
	const verifier = { ...member("check"), capability: "verifier" as const };
	board.reserve([verifier, member("other")]);
	for (let i = 2; i < BOARD_BYTES / POST_BYTES; i++) {
		const m = member("done" + i);
		board.reserve([m]);
		board.finish(m.workerId, 0, "completed", "r".repeat(POST_BYTES));
		if (i < 8) reportPage(board.outcome(m.workerId)!, 0, board);
	}
	assert.equal(board.bytes, BOARD_BYTES);
	assert.throws(() => board.assign([{ name: "other", text: "job" }, { name: "other", text: "duplicate" }]), /Duplicate/);
	assert.equal(board.availableSubmissions, 6);
	assert.equal(board.outcome("id-done2")!.expired, undefined);
	board.post("coordinator", { kind: "note", to: "other", text: "notice" });
	assert.equal(board.outcome("id-done2")!.expired, true);
	const request = requestFor({ requestId: "wanted", purpose: "inspect", expectedCheck: "ok", inputs: ["a"],
		commands: [{ tool: "bash", cwd: ".", command: "npm test" }] }, verifier.workerId, "team", 1);
	board.request(request);
	assert.ok(board.bytes <= BOARD_BYTES);
	assert.equal(board.outcome("id-done6")!.expired, true);
	assert.equal(board.outcome("id-done7")!.expired, undefined);
	assert.equal(JSON.parse(board.read("id-other")).messages[0].text, "notice");
	board.dispose();
});

for (const bytes of [1, POST_BYTES]) test("unread completed members fill history with no active leases, bytes=" + bytes, async t => {
	const { team, accept, finish } = fixture();
	t.after(() => team.drain());
	const count = Math.min(BOARD_RECORDS, BOARD_BYTES / bytes);
	const text = "r".repeat(bytes);
	for (let i = 0; i < count; i++) {
		const name = "reader" + i;
		accept(member(name));
		await tick();
		finish(name, { status: "done", text });
		await team.waitForIdle();
		assert.equal(team.outcome(name)?.text, text);
		team.wake.acknowledge(team.wake.snapshot());
	}
	assert.equal(team.resident, 0);
	assert.equal(team.active(), 0);
	assert.equal(team.unfinished, false);
	assert.equal(team.remaining, 0);
	team.selectTask("independent follow-up");
	assert.equal(team.remaining, 0);
	assert.throws(() => accept(member("next")), /Team unavailable or full/);
	assert.equal(team.outcome("reader0")?.text, text);
});

test("completed batches release every slot while their reports remain available", async t => {
	const { team, accept, finish, events } = fixture();
	t.after(() => team.drain());
	for (const round of ["first", "second"]) {
		const readers = Array.from({ length: FIXTURE_CONCURRENCY }, (_, i) => member(round + i));
		accept(...readers);
		await tick();
		assert.equal(team.active(), FIXTURE_CONCURRENCY);
		assert.equal(team.activity.resident, FIXTURE_CONCURRENCY);
		for (const reader of readers) finish(reader.name);
		await team.waitForIdle();
		assert.equal(team.resident, 0);
		assert.equal(team.activity.resident, 0);
		assert.equal(team.queued, 0);
		assert.equal(team.outcome("first0")?.text, "first0");
	}
	assert.equal(events.filter(s => s.startsWith("close ")).length, FIXTURE_CONCURRENCY * 2);
});

test("a full team drains just one safe waiter before reuse and keeps its handoff", async t => {
	const { team, accept, finish, drains, events, prompts } = fixture();
	const drain = new Pending<void>();
	t.after(async () => { drain.resolve(); await team.drain(); });
	drains.set("reader0", drain);
	accept(...Array.from({ length: FIXTURE_CONCURRENCY }, (_, i) => member("reader" + i)));
	await tick();
	for (let i = 0; i < FIXTURE_CONCURRENCY; i++) finish("reader" + i, { status: "waiting", text: "receipt-" + i });
	await team.waitForIdle();
	assert.equal(team.resident, 4);
	team.selectTask("next investigation");
	accept(member("next"));
	await tick();
	assert.equal(events.at(-1), "close reader0");
	assert.equal(team.activity.resident, 4);
	assert.equal(team.active(), 0);
	assert.equal(team.queued, 1);
	drain.resolve();
	await tick();
	assert.equal(team.status("reader0").state, "hibernated");
	assert.equal(team.status("next").state, "working");
	assert.equal(team.resident, 4);
	finish("next");
	await team.waitForIdle();
	assert.equal(team.activity.resident, 3);
	team.post({ kind: "work", to: "reader0", text: "continue" });
	await tick();
	assert.match(prompts.at(-1)!, /receipt-0/);
	assert.equal(team.active(), 1);
	assert.equal(events.filter(e => e.startsWith("renew ")).length, 1);
	finish("reader0");
	await team.waitForIdle();
});

test("blocked workers yield processes to queued work without losing their blockers or repeating their tasks", async t => {
	const { team, accept, finish, events, prompts } = fixture();
	t.after(() => team.drain());
	accept(...Array.from({ length: FIXTURE_CONCURRENCY + 1 }, (_, i) => member("reader" + i)));
	await tick();
	for (let i = 0; i < FIXTURE_CONCURRENCY; i++) finish("reader" + i, { status: "blocked", text: "needs approval" });
	await tick();
	assert.equal(team.queued, 0);
	assert.equal(team.active(), 1);
	assert.equal(team.status("reader4").state, "working");
	assert.equal(team.summary().stall, undefined);
	assert.equal(team.status("reader0").state, "hibernated");
	assert.equal(team.status("reader0").reason, "blocked");
	assert.equal(team.summary().waiting, 4);
	assert.equal(team.size, 1);
	finish("reader4");
	await team.waitForIdle();
	assert.equal(team.size, 0);
	assert.equal(events.filter(e => e === "turn reader0").length, 1);
	team.post({ to: "reader0", kind: "work", text: "review only" });
	await tick();
	assert.ok(events.includes("renew reader0"));
	assert.match(prompts.at(-1)!, /needs approval/);
	finish("reader0");
	await team.waitForIdle();
	assert.equal(team.size, 0);
});

test("report previews preserve both edges and page only after reveal", () => {
	const board = new Board();
	const members = Array.from({ length: 12 }, (_, i) => member("a" + i, "sealed"));
	board.reserve(members);
	const short = "测".repeat(1735) + "!";
	const single = new Board();
	single.reserve([member("review", "first")]);
	single.finish("id-review", 1, "completed", short);
	assert.equal(JSON.parse(revealPage(single.reveal("first")))[0].text, short);
	assert.equal(conclusion([{ type: "text", text: " ".repeat(18000) }]).text, "");
	const long = "head" + "界😀".repeat(6500) + "tail";
	const report = conclusion([{ type: "thinking", text: "secret" }, { type: "text", text: long.slice(0, 6) },
		{ type: "text", text: long.slice(6) }]);
	assert.equal(report.originalBytes, Buffer.byteLength(long));
	assert.ok(Buffer.byteLength(report.text) <= REPORT_BYTES);
	assert.match(report.text, /^head.*truncated.*tail$/s);
	assert.doesNotMatch(report.text, /secret|�/);
	const escaped = "\u0001".repeat(REPORT_BYTES - 14) + "😀".repeat(3);
	for (const m of members) board.finish(m.workerId, 1, "completed", m === members[0] ? escaped : report.text, report.originalBytes);
	assert.equal(board.outcome("id-a0"), undefined);
	const rows = board.reveal("sealed");
	let offset = 0, seen = 0;
	do {
		const raw = revealPage(rows, offset, board);
		assert.ok(Buffer.byteLength(raw) <= PAGE_BYTES);
		const page = JSON.parse(raw);
		for (const item of page.submissions ?? page) {
			assert.equal(item.name, rows[seen++].name);
			assert.equal(item.preview, true);
		}
		offset = page.nextOffset;
	} while (offset);
	assert.equal(seen, members.length);
	const available = Math.floor((BOARD_BYTES - board.bytes) / POST_BYTES);
	assert.equal(board.availableSubmissions, available, "previews do not release bodies");
	let whole = "";
	do {
		const raw = reportPage(rows[0], offset, board);
		assert.ok(Buffer.byteLength(raw) <= PAGE_BYTES);
		const page = JSON.parse(raw);
		whole += page.text;
		offset = page.nextOffset;
	} while (offset);
	assert.equal(whole, escaped);
	const served = board.availableSubmissions;
	assert.ok(served > available);
	const next = JSON.parse(revealPage(rows, 0, board)).nextOffset;
	assert.ok(next);
	assert.equal(board.availableSubmissions, available);
	revealPage(rows, rows.length - 1, board);
	assert.equal(board.availableSubmissions, available);
	for (let cursor = next; cursor;) cursor = JSON.parse(revealPage(rows, cursor, board)).nextOffset;
	assert.equal(board.availableSubmissions, served);
	assert.throws(() => reportPage(rows[0], escaped.length - 1));
	assert.equal(board.reveal("sealed"), rows);
	board.dispose();
	assert.equal(board.bytes, 0);
});

test("a full board still accepts the guaranteed report without displacing an unread letter", () => {
	const b = new Board();
	b.reserve([member("a"), member("b")]);
	const post = { to: "b", kind: "note", text: "n".repeat(POST_BYTES) } as const;
	while (b.bytes < BOARD_BYTES - 2 * POST_BYTES) b.post("id-a", post);
	const page = b.read("id-b");
	const text = "begin" + "测".repeat(4500) + "end";
	b.finish("id-a", 1, "completed", text);
	assert.equal(b.read("id-b"), page);
	assert.equal(b.outcome("id-a")?.originalBytes, Buffer.byteLength(text));
	assert.equal(b.outcome("id-a")?.text, excerpt(text));
	assert.ok(b.bytes <= BOARD_BYTES);
});

test("capacity handoff drains before re-entry, preserves repair and never replays a write", async () => {
	const { team, events, accept, finish, drains, prompts } = fixture();
	const drain = new Pending<void>();
	drains.set("author", drain);
	team.selectTask("build test");
	accept({ ...member("author", undefined, true), brief: "original write" }, reviewer);
	await tick();
	assert.throws(() => team.enterParent("read", {}), /Authors are working.*wait/);
	finish("author", { status: "waiting", text: "done", cold: true });
	await tick();
	assert.throws(() => team.enterParent("powershell", { command: "npm test" }), /read leases.*read-only.*wait/);
	team.board("id-review", repair);
	finish("review", { status: "waiting", text: "pending repair", cold: true });
	await tick();
	assert.equal(events.filter(x => x === "turn author").length, 1);
	drain.resolve();
	await tick();
	assert.match(prompts.at(-1)!, /done/);
	assert.doesNotMatch(prompts.at(-1)!, /original write/);
	assert.equal(team.epoch, 1);
	const result = "start" + "中".repeat(3000) + "end";
	finish("author", { status: "done", text: result });
	await tick();
	assert.equal(team.epoch, 2);
	assert.equal(events.filter(x => x.startsWith("renew")).length, 2);
	const page = JSON.parse(team.board("id-review", { op: "read" }));
	assert.equal(page.messages[0].kind, "recheck");
	assert.equal(page.messages[0].text, excerpt(result));
	finish("review");
	await team.waitForIdle();
	await team.drain();
	assert.equal(team.resident, 0);
});
