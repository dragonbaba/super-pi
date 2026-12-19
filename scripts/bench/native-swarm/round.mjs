import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Host, team, shutdown } from "./backend.mjs";
import { highResolution, Isolate, Profile, windowsMeter } from "./metrics.mjs";
import { burst, cold, contention, continuity, cycle, interactive, proxy, revoke, waiting } from "./scenarios.mjs";
import { collect, fixture, members, now, receipt } from "./workload.mjs";

async function measure(ctx, host, workers, op, boot = false) {
	const { meter, sampled } = ctx;
	const profile = sampled && (op === burst || op === interactive) ? new Profile() : null;
	const children = ctx.kind === "B" ? workers : [];
	const parent = new Isolate();
	const baseline = meter?.begin();
	let value, ms, memory, stats;
	try {
		if (!boot) {
			for (const w of children) meter?.join(w.proc.pid);
			await Promise.all(children.map(w => w.call("begin", sampled, !!profile)));
		}
		if (profile) await profile.start();
		parent.begin(sampled);
		const start = now();
		try {
			value = await op(host, workers);
			ms = now() - start;
		} finally { stats = parent.end(); }
	} finally {
		try { memory = meter?.end(); }
		finally { if (profile && stats) stats.profile = await profile.stop(); }
	}
	const child = await Promise.all(children.map(w => w.call("end")));
	if (memory) assert.equal(memory.processes, child.length + 1);
	for (let i = 0; i < child.length; i++) assert.equal(child[i].pid, children[i].proc.pid);
	return { value, ms, baseline, memory, parent: stats, child };
}

async function cohort(ctx, n, op, write = false) {
	const host = new Host(ctx.root, write);
	const workers = team(ctx.kind, n, host, ctx.meter);
	const signal = host.boundary.signal;
	const trace = op === cold || op === cycle;
	let result;
	try {
		result = await measure(ctx, host, workers, op, true);
	} finally {
		// Drain the RPC command first, then join child exit. No released scope
		// may retain a listener on the old execution boundary.
		const t = now();
		await shutdown(host, workers, trace);
		if (result) result.shutdownMs = now() - t;
		assert.equal(getEventListeners(signal, "abort").length, 0);
		assert.equal(host.boundary.participantCount, 0);
	}
	return { result, refs: [new WeakRef(host), ...workers.map(w => new WeakRef(w))] };
}

async function released(ctx, n, op) {
	await collect();
	const heap = process.memoryUsage().heapUsed;
	const { result, refs } = await cohort(ctx, n, op);
	await collect();
	result.heapDelta = process.memoryUsage().heapUsed - heap;
	result.retained = refs.filter(r => r.deref()).length;
	assert.equal(result.retained, 0);
	if (ctx.meter) {
		const after = ctx.meter.begin();
		ctx.meter.end();
		result.privateDelta = after - result.baseline;
	}
	return result;
}

async function initFailure(_host, workers) {
	await assert.rejects(workers[0].start(true), /fixture initialization failure/);
	return { rejected: true };
}

export async function runRound(kind, sampled, root) {
	assert.ok(kind === "A" || kind === "B");
	const release = await highResolution();
	const ctx = { kind, sampled, root, meter: sampled ? await windowsMeter() : undefined };
	const out = { kind, sampled, R1: {}, R6: [], R7: [] };
	// Normalize Node's lazy stdio initialization before counting live handles.
	void process.stdout;
	void process.stderr;
	const initial = process.getActiveResourcesInfo().sort();
	try {
		for (const n of [1, 4, 8]) out.R1[n] = await released(ctx, n, cold);
		out.solo = await measure(ctx, { authorized: 0 }, [], interactive);
		const host = new Host(root);
		const workers = team(kind, members, host, ctx.meter);
		try {
			// Boot once, reuse exactly these members and channels through R2–R5 and R8.
			out.warm = await measure(ctx, host, workers, cold, true);
			// Precondition the parser before the standalone throughput window.
			out.firstBurst = await measure(ctx, host, workers, (h, w) => burst(h, w));
			for (const [key, op] of Object.entries({ R2: burst, R3: contention, R4: waiting, R5: continuity, R8: interactive })) {
				await Promise.all(workers.map(w => w.call("clear")));
				await collect();
				out[key] = await measure(ctx, host, workers, op);
			}
			assert.equal(out.R8.value.hash, out.solo.value.hash);
			assert.equal(out.R8.value.bytes, out.solo.value.bytes);
		} finally { await shutdown(host, workers); }
		out.panel = await proxy();
		out.initFailure = await released(ctx, 1, initFailure);
		for (let i = 0; i < 3; i++) out.R6.push(await released(ctx, 1, cycle));
		for (const action of ["branch", "permission", "reload", "exit", "cleanup-failure"]) {
			const { result } = await cohort(ctx, 1, (h, w) => revoke(h, w, action), true);
			out.R7.push(result);
		}
		await collect();
		out.handles = process.getActiveResourcesInfo().sort();
		assert.deepEqual(out.handles, initial);
		return out;
	} finally { release(); }
}

// Fast correctness probe, intentionally excluded from scoring.
async function verify(kind, root) {
	const ctx = { kind, sampled: false, root };
	const host = new Host(root), workers = team(kind, 1, host);
	try {
		await workers[0].start();
		const pid = workers[0].proc?.pid;
		const first = await workers[0].submit("burst");
		const saved = await workers[0].call("restore");
		const second = await workers[0].submit("read");
		assert.equal(workers[0].proc?.pid, pid);
		assert.equal((await workers[0].snapshot()).pairs, 2);
		assert.equal(host.authorized, 2);
		const { result } = await cohort(ctx, 1, (h, w) => revoke(h, w, "cleanup-failure"), true);
		return { first: first.check, inputs: first.inputs, bytes: first.bytes, second: second.check,
			restored: saved.prefixEqual, published: result.value.publish };
	} finally { await shutdown(host, workers, true); }
}

if (import.meta.main) {
	const [kind, mode, file] = process.argv.slice(2);
	const root = process.env.TMP;
	assert.ok(global.gc && root && root === process.env.TEMP && root === process.env.TMPDIR);
	assert.ok(file && /^[a-zA-Z0-9-]+$/.test(file));
	assert.ok((kind === "A" || kind === "B") && ["verify", "time", "sample"].includes(mode));
	await writeFile(join(root, fixture), receipt, { flag: "wx" });
	const result = mode === "verify" ? await verify(kind, root) : await runRound(kind, mode === "sample", root);
	await writeFile(join(root, file + ".json"), JSON.stringify(result), { flag: "wx" });
}
