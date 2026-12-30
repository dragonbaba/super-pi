// Full native admission, activation, host receipts and member reads. No provider or child process.
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import type { SwarmHost } from "../../packages/coding-agent/src/core/swarm/host.ts";
import { BOARD_RECORDS, POST_BYTES } from "../../packages/coding-agent/src/core/swarm/protocol.ts";
import { SwarmTeam } from "../../packages/coding-agent/src/core/swarm/team.ts";
import { alphaSession } from "../../tests/helpers/alpha-session.ts";
import { currentCommit } from "./benchmark.ts";

if (!globalThis.gc) throw Error("Use --expose-gc");
const count = process.argv.includes("--prefix") ? BOARD_RECORDS : 10_000;
const repeat = process.argv.includes("--repeat");
const text = "r".repeat(process.argv.includes("--short") ? 1 : POST_BYTES);
const f = await alphaSession({ permissionMode: "host-write", mediaReader: true });
const inspector = new Session();
const signal = new AbortController().signal;
let starts = 0, closes = 0;
const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, undefined, () => ({
	async start() { starts++; }, async close() { closes++; }, cancel() {},
	async submit() { return { status: "done", text }; },
}));
function check() {}
function unexpected(): never { throw Error("unexpected delegation"); }
async function call(host: SwarmHost, args: Record<string, unknown>) {
	const key = await host.authorize("call", args, signal, check, unexpected);
	try {
		const result = await host.definition.execute("call", key, signal, undefined, undefined!);
		const part = result.content[0];
		assert.ok(!result.isError && part.type === "text");
		return JSON.parse(part.text);
	} finally { host.endTurn(); }
}
async function collect() {
	for (let i = 0; i < 4; i++) { await tick(); globalThis.gc!(); }
	return process.memoryUsage().heapUsed;
}
async function measure(host: SwarmHost) {
	let next: string | undefined, prior: WeakRef<object> | undefined;
	let pages = 0, retries = 0, peakHeap = 0;
	const heaps: number[] = [];
	const cpu = process.cpuUsage(), start = performance.now();
	for (let i = 0; i < count; i++) {
		if (i % 401 === 0) team.selectTask("review " + i);
		const spec = { name: repeat ? "reader" : "reader" + i, brief: "review", scope: "file",
			route: "primary", capability: "observer" };
		const request = { action: "spawn", requestId: next ?? "job" + i, members: [spec] };
		const receipt = await call(host, request);
		const item = receipt.accepted[0];
		await team.waitForIdle();
		const result = await call(host, { action: "read", name: item.name });
		assert.equal(result.text, text);
		assert.equal(result.workerId, item.workerId);
		pages++;
		team.wake.acknowledge(team.wake.snapshot());
		const retry = await call(host, request);
		assert.equal(retry.reason, "already_accepted");
		assert.equal(retry.accepted[0].workerId, item.workerId);
		retries++;
		if (i === 0) prior = new WeakRef(team.outcome(item.name)!);
		next = receipt.nextSpawnId;
		if ((i & 63) === 63) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
		if ((i + 1) % 2500 === 0) {
			heaps.push(await collect());
			assert.equal(prior!.deref(), undefined);
			assert.equal(team.names().length, BOARD_RECORDS);
		}
	}
	const wallMs = performance.now() - start, elapsed = process.cpuUsage(cpu);
	assert.equal(team.summary().done, count);
	assert.equal(team.resident + team.active() + team.size, 0);
	assert.equal(starts, count);
	assert.equal(closes, count);
	assert.equal(team.names().length, BOARD_RECORDS);
	return { count, repeat, reportBytes: text.length, starts, closes, retries, pages, retainedNames: team.names().length,
		heaps, peakHeap, cpuMs: (elapsed.user + elapsed.system) / 1000, wallMs };
}
try {
	await f.mode.init();
	await f.session.startSwarm(team);
	inspector.connect();
	const initialHeap = await collect();
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 8192,
		includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	const result = await measure((f.session as unknown as { _swarm: { host: SwarmHost } })._swarm.host);
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	const sites = new Map<string, number>();
	let sampled = 0;
	function visit(node: typeof profile.head) {
		sampled += node.selfSize;
		const name = node.callFrame.functionName || "(anonymous)";
		sites.set(name, (sites.get(name) ?? 0) + node.selfSize);
		if (node.children) for (const child of node.children) visit(child);
	}
	visit(profile.head);
	await f.session.stopSwarm();
	assert.equal(team.names().length, 0);
	console.log(JSON.stringify({ base: currentCommit(), ...result, initialHeap, retainedHeap: await collect(),
		peakRSSKiB: process.resourceUsage().maxRSS, sampledPerMember: sampled / count,
		top: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 5) }));
} finally {
	inspector.disconnect();
	await f.release();
}
