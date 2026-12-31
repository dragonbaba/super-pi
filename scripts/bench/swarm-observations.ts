// Opt-in allocation probe. Accelerated timestamps do not establish real continuous coverage.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import { RssWindow } from "../../packages/coding-agent/src/core/swarm/observations.ts";
import { SwarmTeam } from "../../packages/coding-agent/src/core/swarm/team.ts";

if (!globalThis.gc) throw Error("Use --expose-gc");
const refs: WeakRef<object>[] = [];
async function collect() {
	for (let i = 0; i < 4; i++) { await tick(); globalThis.gc!(); }
	return process.memoryUsage().heapUsed;
}
const spec = { source: "coordinator_rss" as const, intervalMs: 10, durationMs: 1000, maxGapMs: 3000 };
function accelerated(count: number) {
	const end = (count - 1) * spec.intervalMs;
	const window = new RssWindow({ ...spec, durationMs: end }, 0, 0);
	refs.push(new WeakRef(window));
	let peakHeap = 0;
	for (let time = 0; time <= end; time += spec.intervalMs) {
		window.sample(time, time, process.memoryUsage.rss());
		if ((window.samples & 1023) === 0) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
	}
	assert.equal(window.state, "collected");
	assert.equal(window.samples, count);
	assert.equal(window.elapsedMs, end);
	return { count, peakHeap };
}

// Keep a live authority through GC to catch a listener retaining a drained team.
const owner = new AbortController();
async function real() {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const timeout = setTimeout(reject, 10_000, Error("missing observation event"));
	let notices = 0;
	const team = new SwarmTeam({ maxConcurrent: 1 }, async items => {
		notices += items.length;
		resolve(items[0].id);
		return true;
	});
	const obs = team.observations;
	refs.push(new WeakRef(team), new WeakRef(obs));
	team.selectTask("real RSS");
	try {
		const id = obs.nextId(owner.signal)!;
		obs.start(id, spec, undefined, owner.signal, null);
		assert.equal(team.requestWait(), "waiting");
		assert.equal(await promise, id);
		await team.wake.drain();
		const report = obs.read(id);
		assert.equal(report.state, "collected");
		assert.equal(report.processId, process.pid);
		assert.equal(notices, 1);
		assert.equal(team.wake.hasPending, false);
		obs.start(obs.nextId(owner.signal)!, spec, undefined, owner.signal, null);
		return { samples: report.samples, elapsedMs: report.elapsedMs, largestGapMs: report.largestGapMs, notices };
	} finally {
		clearTimeout(timeout);
		await team.drain();
		assert.equal(obs.active, false);
		assert.equal(getEventListeners(owner.signal, "abort").length, 0);
	}
}
const live = await real();
const inspector = new Session();
inspector.connect();
try {
	accelerated(10_000);
	const initialHeap = await collect();
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 2048,
		includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	const start = performance.now(), before = process.cpuUsage();
	const report = accelerated(100_000);
	const cpu = process.cpuUsage(before), wallMs = performance.now() - start;
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	let bytes = 0, sampleBytes = 0;
	function visit(node: typeof profile.head) {
		bytes += node.selfSize;
		if (node.callFrame.functionName === "sample") sampleBytes += node.selfSize;
		if (node.children) for (const child of node.children) visit(child);
	}
	visit(profile.head);
	const retainedHeap = await collect();
	for (const ref of refs) assert.equal(ref.deref(), undefined);
	console.log(JSON.stringify({ live, accelerated: report, node: process.version, initialHeap, retainedHeap, released: refs.length,
		cpuMs: (cpu.user + cpu.system) / 1000, wallMs, bytes, sampleBytes, peakRSSKiB: process.resourceUsage().maxRSS }));
} finally { inspector.disconnect(); }
