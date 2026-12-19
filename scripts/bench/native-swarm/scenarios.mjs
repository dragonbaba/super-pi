import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { frames, eventsPerSlot, members, now, quantiles, readsPerMember } from "./workload.mjs";
import { Frames } from "./frames.mjs";

export async function cold(host, workers) {
	const t = now();
	let first = Infinity, ready = 0, tool = Infinity, reply = Infinity;
	const results = await Promise.all(workers.map(async w => {
		await w.start();
		const r = now() - t;
		first = Math.min(first, r);
		ready = Math.max(ready, r);
		const output = await w.submit("read");
		tool = Math.min(tool, output.toolAt - t);
		reply = Math.min(reply, now() - t);
		return output.check;
	}));
	assert.equal(host.authorized, workers.length);
	assert.equal(host.executed, workers.length);
	return { first, ready, tool, reply, all: now() - t, results };
}

function checkFlow(host, inputs, before) {
	assert.equal(inputs.length, members);
	assert.equal(host.authorized - before, members);
	for (const x of inputs) {
		assert.equal(x.inputs, frames * eventsPerSlot);
		assert.equal(x.received, x.inputs + 6);
		assert.ok(x.delivered > 0 && x.coalesced > 0 && x.water === 1);
		assert.equal(x.check, inputs[0].check);
	}
}

export async function burst(host, workers) {
	const auth = host.authorized;
	const delay = new Float64Array(30000);
	const t = now();
	let n = 0;
	function onTimer() {
		const elapsed = now() - t;
		while (n < elapsed - 1 && n < delay.length) { delay[n] = elapsed - n - 1; n++; }
	}
	const timer = setInterval(onTimer, 1);
	try {
		const inputs = await Promise.all(workers.map(w => w.submit("burst")));
		const ms = now() - t;
		onTimer();
		assert.ok(n < delay.length);
		checkFlow(host, inputs, auth);
		return { ms, rate: frames * members * eventsPerSlot * 1000 / ms, loop: quantiles(delay.subarray(0, n)), inputs };
	} finally { clearInterval(timer); }
}

export async function interactive(host, workers) {
	const f = new Frames();
	try {
		const origin = now() + 150;
		const before = host.authorized;
		const [_, inputs] = await Promise.all([f.run(origin), Promise.all(workers.map(w => w.submit("mixed", origin)))]);
		const result = f.report(inputs, now());
		if (workers.length) checkFlow(host, inputs, before);
		return { ...result, inputs };
	} finally { await f.close(); }
}

export async function proxy() {
	const f = new Frames();
	try { return f.panelProxy(); }
	finally { await f.close(); }
}

export async function contention(host, workers) {
	const scheduler = host.scheduler;
	const lease = scheduler.reserve(workers.map(() => host.scope));
	const writer = { ...host.scope, allowMutation: true };
	const signal = host.boundary.signal;
	const before = host.authorized, executions = host.executed;
	const order = [];
	const waits = [];
	function run(index, kind) {
		const at = now();
		return scheduler.run(signal, () => {
			waits.push(now() - at);
			return workers[index].submit(kind);
		});
	}
	try {
		// Four independent requests reach the parent approval barrier. A conflicting
		// writer cannot reserve and a queued request must leave without execution.
		host.approvalsAt = before + workers.length;
		const refused = workers.map((_, i) => run(i, "deny"));
		await Promise.race([host.waiting.promise, Promise.all(refused).then(() => {
			assert.ok(host.authorized >= host.approvalsAt, "approval barrier was not reached");
		})]);
		assert.throws(() => scheduler.reserve([writer]), /overlapping/);
		order.push("writer refused");
		const cancel = new AbortController();
		const queued = scheduler.run(cancel.signal, () => assert.fail("cancelled request ran"));
		assert.equal(scheduler.queued, 1);
		cancel.abort();
		await assert.rejects(queued, /abort/i);
		assert.equal(getEventListeners(cancel.signal, "abort").length, 0);
		order.push("queue cancelled");
		// Keep the fifth slot request pending until a real read owner releases it.
		const queuedAt = now();
		const resumed = scheduler.run(signal, async () => now() - queuedAt);
		assert.equal(scheduler.queued, 1);
		host.approval.resolve();
		await Promise.all(refused);
		const queuedMs = await resumed;
		assert.equal(host.denied, members);
		order.push("approval refused");
		const start = now();
		for (let i = 0; i < readsPerMember; i++) await Promise.all(workers.map((_, j) => run(j, "read")));
		const ms = now() - start;
		const count = members * readsPerMember;
		assert.equal(host.authorized - before, count + members);
		assert.equal(host.executed - executions, count);
		return { order, ms, queuedMs, authorized: host.authorized - before, completed: count,
			rate: count * 1000 / ms, waits: quantiles(waits), queued: scheduler.queueHighWaterMark };
	} finally {
		lease.release();
		scheduler.reserve([writer]).release();
		assert.equal(scheduler.reservationCount + scheduler.reserved + scheduler.active + scheduler.queued, 0);
	}
}

export async function waiting(host, workers) {
	const before = host.authorized;
	const state = ["normal", "quota", "dependency", "normal"];
	const cursors = new Uint32Array(workers.length);
	const calls = new Uint32Array(workers.length);
	const signal = host.boundary.signal;
	const listeners = getEventListeners(signal, "abort").length;
	const resources = process.getActiveResourcesInfo().sort();
	const mark = () => Promise.all(workers.map(w => w.proc ? w.call("idle") : { calls: w.loop.providerCalls }));
	const a = await mark();
	const start = process.cpuUsage(), t = now();
	await pause(150);
	const idle = process.cpuUsage(start), idleMs = now() - t;
	const b = await mark();
	let childUs = 0;
	for (let i = 0; i < workers.length; i++) {
		assert.equal(a[i].calls, b[i].calls);
		if (a[i].cpu) childUs += b[i].cpu.user + b[i].cpu.system - a[i].cpu.user - a[i].cpu.system;
	}
	assert.equal(host.authorized, before);
	async function notify(target, seq, kind) {
		if (seq <= cursors[target] || state[target] === "quota") return;
		if (state[target] === "dependency" && kind !== "ready") return;
		cursors[target] = seq;
		state[target] = "normal";
		calls[target]++;
		await workers[target].submit("wake");
	}
	await notify(1, 1, "ping");
	await notify(2, 1, "ping");
	await Promise.all([notify(0, 2, "ping"), notify(0, 2, "ping")]);
	await notify(2, 3, "ready");
	assert.deepEqual([...calls], [1, 0, 1, 0]);
	assert.equal(host.authorized - before, 2);
	assert.equal(getEventListeners(signal, "abort").length, listeners);
	assert.deepEqual(process.getActiveResourcesInfo().sort(), resources);
	return { idleMs, idleUs: idle.user + idle.system, childUs, listeners, resources, calls: [...calls] };
}

export async function continuity(host, workers) {
	const w = workers[0], before = host.executed;
	for (let i = 0; i < 10; i++) await w.submit("read");
	const saved = await w.call("restore");
	assert.equal(saved.pairs, 10);
	assert.equal(host.executed - before, 10);
	await w.submit("read");
	const next = await w.snapshot();
	assert.equal(next.pairs, 11);
	assert.equal(host.executed - before, 11);
	return { ...saved, resumedPairs: next.pairs, afterBytes: next.bytes, replays: 0 };
}

export async function cycle(host, workers) {
	const w = workers[0];
	await w.start();
	await w.submit("large");
	const saved = await w.call("restore");
	await w.submit("read");
	assert.ok((await w.submit("fault")).fault);
	assert.equal(host.executed, 2);
	return saved;
}

export async function revoke(host, workers, action) {
	const w = workers[0];
	await w.start();
	const boundary = host.boundary, epoch = boundary.generation;
	let publish = 0, fail = action === "cleanup-failure";
	boundary.register("fixture", {
		revoke() { w.abort(); },
		async drain() {
			await w.drain();
			await w.owner.dispose();
			if (fail) throw Error("injected cleanup failure");
		},
	});
	const pending = w.submit("hold");
	await Promise.race([host.entered.promise, pending.then(() => { if (!host.executed) assert.fail("write was not blocked"); })]);
	const start = now();
	const transition = action === "exit" ? boundary.dispose() : boundary.transition(() => { publish++; });
	assert.throws(() => boundary.assertCurrent(epoch), /EXECUTION_BOUNDARY_CHANGED/);
	const reject = now() - start;
	if (fail) {
		await assert.rejects(transition, /injected cleanup failure/);
		assert.throws(() => boundary.assertCurrent(), /EXECUTION_BOUNDARY_CHANGED/);
		fail = false;
	} else await transition;
	const drained = now() - start;
	assert.ok((await pending).aborted);
	assert.equal(publish, action === "exit" || action === "cleanup-failure" ? 0 : 1);
	assert.equal(host.authorized, 1);
	assert.equal(host.writes, 0);
	return { action, reject, drained, publish };
}
