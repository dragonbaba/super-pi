// Match the pre-rotation 4 KiB prefix, then exercise the separate member identity boundary.
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import type { Member } from "../../packages/coding-agent/src/core/swarm/backend.ts";
import type { WorkerGrant } from "../../packages/coding-agent/src/core/swarm/host.ts";
import { BOARD_BYTES, BOARD_RECORDS, POST_BYTES } from "../../packages/coding-agent/src/core/swarm/protocol.ts";
import { SwarmTeam } from "../../packages/coding-agent/src/core/swarm/team.ts";
import { currentCommit } from "./benchmark.ts";

if (!globalThis.gc) throw Error("Use --expose-gc");
const prefix = process.argv.includes("--prefix");
const capacity = BOARD_BYTES / POST_BYTES;
const signal = new AbortController().signal;
const model = { api: "openai-completions", provider: "fixture", id: "worker" };
const root = { canonical: "fixture", device: 1n, inode: 1n };
const refs: WeakRef<object>[] = [];
let turns = 0, pages = 0, closed = 0, peakHeap = 0, expired = 0;
async function collect() {
	for (let i = 0; i < 4; i++) { await tick(); globalThis.gc!(); }
	return process.memoryUsage().heapUsed;
}
async function run(count: number) {
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, undefined, (_grant, info) => ({
		async start() {}, async close() { closed++; }, cancel() {},
		async submit() { turns++; return { status: "done", text: info.name.padEnd(POST_BYTES, "r") }; },
	}));
	refs.push(new WeakRef(team));
	try {
		for (let i = 0; i < count; i++) {
			const name = "reader" + i;
			const workerId = ("id-" + name) as Member["workerId"];
			const member: Member = { name, workerId, visibility: "shared", capability: "observer", brief: "read",
				charter: "review", scope: "file", route: "route", thinkingLevel: "off", tools: [], commands: "none",
				deliverable: "report", stopCondition: "done" };
			const grant = { workerId, model, signal, maxConcurrent: 1,
				assertCurrent() { team.assertLease(workerId); } } as unknown as WorkerGrant;
			team.accept({ members: [member], bindings: [], teamId: "fixture", generation: 1, signal, root }, [grant]);
			await team.waitForIdle();
			const page = JSON.parse(team.readReport(name));
			assert.equal(page.text, name.padEnd(POST_BYTES, "r"));
			assert.equal(page.workerId, workerId);
			pages++;
			team.wake.acknowledge(team.wake.snapshot());
			if (!i) refs.push(new WeakRef(team.outcome(name)!));
			if ((i & 63) === 63) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
		}
		assert.equal(team.resident + team.active(), 0);
		if (count > capacity) {
			for (const name of team.names()) if (team.status(name).reportExpired) expired++;
			assert.equal(expired, count - capacity);
			await collect();
			assert.equal(refs.at(-1)!.deref(), undefined);
		}
	} finally { await team.drain(); }
}
const inspector = new Session();
async function measure() {
	const rounds = prefix ? 8 : 1, count = prefix ? capacity : BOARD_RECORDS;
	pages = turns = closed = expired = peakHeap = 0;
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 4096,
		includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	const start = performance.now(), before = process.cpuUsage();
	for (let i = 0; i < rounds; i++) await run(count);
	const cpu = process.cpuUsage(before), wallMs = performance.now() - start;
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	assert.equal(pages, rounds * count);
	assert.equal(turns, pages);
	assert.equal(closed, pages);
	const sites = new Map<string, number>();
	let bytes = 0;
	function visit(node: typeof profile.head) {
		bytes += node.selfSize;
		const name = node.callFrame.functionName || "(anonymous)";
		sites.set(name, (sites.get(name) ?? 0) + node.selfSize);
		if (node.children) for (const child of node.children) visit(child);
	}
	visit(profile.head);
	return { rounds, count, pages, closed, expired, turns, cpuMs: (cpu.user + cpu.system) / 1000,
		wallMs, sampledPerReport: bytes / pages, top: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 5) };
}
inspector.connect();
try {
	for (let i = 0; i < 3; i++) await run(capacity);
	const initialHeap = await collect();
	const report = await measure();
	const retainedHeap = await collect();
	for (const ref of refs) assert.equal(ref.deref(), undefined);
	console.log(JSON.stringify({ base: currentCommit(), node: process.version, ...report, initialHeap, peakHeap,
		retainedHeap, peakRSSKiB: process.resourceUsage().maxRSS, releasedRefs: refs.length }));
} finally {
	inspector.disconnect();
}
