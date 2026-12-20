import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { WorkerGrant } from "../packages/coding-agent/src/core/swarm/host.ts";
import type { Member } from "../packages/coding-agent/src/core/swarm/backend.ts";
import { SwarmTeam } from "../packages/coding-agent/src/core/swarm/team.ts";
import { Board } from "../packages/coding-agent/src/core/swarm/board.ts";
import { WakeGate, type Wake } from "../packages/coding-agent/src/core/swarm/wake.ts";
import { BOARD_BYTES, MAX_RESIDENT_WORKERS, PAGE_BYTES, Pending, POST_BYTES, type Result } from "../packages/coding-agent/src/core/swarm/protocol.ts";

function member(name: string, blindGroup?: string, write = false): Member {
	return { name, workerId: ("id-" + name) as Member["workerId"], visibility: blindGroup ? "blind" : "shared", blindGroup,
		capability: write ? "implementer" : "observer", brief: "read", charter: "review", scope: "file",
		route: "route", thinkingLevel: "off", tools: [], commands: "none", deliverable: "report", stopCondition: "done" };
}
function fixture(maxConcurrent = 16, route = 16) {
	const events: string[] = [], jobs = new Map<string, Pending<Result>>(), drains = new Map<string, Pending<void>>();
	const team = new SwarmTeam({ maxConcurrent, maxTasks: 16 }, undefined, (_grant, info) => {
		const name = info.name;
		return {
			async start() { events.push("start " + name); },
			submit() {
				events.push("turn " + name);
				const job = new Pending<Result>();
				jobs.set(name, job);
				return job.promise;
			},
			cancel() { events.push("cancel " + name); jobs.get(name)?.reject(Error("cancelled")); },
			async close() { events.push("close " + name); await drains.get(name)?.promise; },
		};
	});
	const signal = new AbortController().signal;
	function accept(...members: Member[]) {
		const grants = members.map(m => ({ workerId: m.workerId, model: { api: "openai-completions" }, signal,
			maxConcurrent: route, assertCurrent: () => team.assertLease(m.workerId) })) as unknown as WorkerGrant[];
		team.accept({ members, signal, teamId: "one", generation: 1, bindings: [],
			root: { canonical: "fixture", device: 1n, inode: 1n } }, grants);
	}
	function finish(name: string, result: Result = { status: "done", text: name }) { jobs.get(name)!.resolve(result); }
	return { events, team, accept, finish, drains };
}

test("four resident processes, route slots and team size are independent, slots last through actual drain", async () => {
	const { team, accept, finish, drains } = fixture();
	accept(...Array.from({ length: 6 }, (_, i) => member("m" + i)));
	await tick();
	assert.equal(team.size, 6);
	assert.equal(team.active(), MAX_RESIDENT_WORKERS);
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
	assert.equal(team.active(), 3);
	assert.equal(team.resident, 4);
	team.kill("m1");
	await tick();
	assert.equal(team.queued, 0);
	assert.equal(team.active(), 4);
	assert.equal(team.status("m1").state, "killed");
	await team.drain();
	assert.equal(team.size + team.resident + team.active(), 0);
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

test("blind submissions are sealed and stay private until everyone submits or exits", async () => {
	const { team, accept, finish } = fixture(12, 2);
	accept(member("one", "first"), member("two", "first"), member("three", "first"));
	await tick();
	assert.equal(team.active(), 2);
	assert.throws(() => accept(member("four"), member("late", "first")), /frozen/);
	assert.equal(team.size, 3);
	assert.throws(() => team.board("id-one", { op: "read" }), /inbox/);
	assert.throws(() => team.post({ to: "one", kind: "work", text: "look at this" }), /inbox/);
	finish("two");
	await tick();
	assert.equal(team.outcome("two"), undefined);
	assert.deepEqual(team.wake.snapshot(), []);
	assert.throws(() => team.reveal("first"), /not ready/);
	team.kill("one");
	finish("three");
	await team.waitForIdle();
	const initial = team.reveal("Ｆirst");
	assert.equal(team.reveal("first"), initial);
	assert.ok(Object.isFrozen(initial) && Object.isFrozen(initial[0]));
	assert.deepEqual(initial.map(x => x.exit), ["killed", "completed", "completed"]);
	assert.equal(initial[1].text, "two");
	assert.equal(team.wake.snapshot().filter(x => x.kind === "barrier").length, 1);
	await team.drain();
});

test("directed work wakes one waiting member, merges repeated posts and never revives a quota failure", async () => {
	const { team, accept, finish, events } = fixture(1);
	accept(member("a"), member("b"), member("c"));
	for (const name of ["a", "b", "c"]) {
		await tick();
		finish(name, name === "c" ? { status: "quota" } : { status: "waiting", text: "ready" });
	}
	await team.waitForIdle();
	assert.equal(team.active(), 0);
	assert.equal(team.resident, 2);
	assert.equal(team.status("c").reason, "quota");
	assert.throws(() => team.post({ to: "c", kind: "work", text: "continue" }));
	assert.equal(team.outcome("c"), undefined);
	team.kill("c");
	await team.waitForIdle();
	assert.equal(team.outcome("c")?.exit, "killed");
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
	assert.equal(events.filter(e => e === "start a").length, 1);
	assert.equal(team.status("a").state, "working");
	team.board("id-a", { op: "post", post: { to: "coordinator", kind: "blocked", text: "need evidence" } });
	assert.equal(team.wake.snapshot().filter(x => x.kind === "escalation").length, 1);
	await team.drain();
});

test("board enforces byte budgets, stable redelivery and per-inbox acknowledgement", () => {
	const b = new Board();
	b.reserve([member("a"), member("b")]);
	assert.throws(() => b.post("id-a", { to: "b", kind: "note", text: "中".repeat(POST_BYTES) }));
	const post = { to: "b", kind: "note", text: "x".repeat(POST_BYTES) } as const;
	while (b.bytes < BOARD_BYTES - 2 * POST_BYTES) b.post("id-a", post);
	const before = b.records;
	const page = b.read("id-b"), token = JSON.parse(page).cursor;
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

test("a full set of sleepers reports a stall once, a disconnect frees capacity", async () => {
	const { team, accept, finish } = fixture();
	accept(...Array.from({ length: MAX_RESIDENT_WORKERS + 1 }, (_, i) => member("reader" + i)));
	await tick();
	for (let i = 0; i < MAX_RESIDENT_WORKERS; i++) finish("reader" + i, { status: "waiting", text: "ready" });
	await team.waitForIdle();
	assert.equal(team.queued, 1);
	assert.equal(team.active(), 0);
	assert.deepEqual(team.wake.snapshot().map(x => x.kind), ["quiet"]);
	team.lost("id-reader0");
	await tick();
	assert.equal(team.active(), 1);
	assert.equal(team.status("reader0").state, "failed");
	assert.equal(team.queued, 0);
	await team.drain();
});
