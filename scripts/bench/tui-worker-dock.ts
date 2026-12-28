// node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import type { TUI } from "@super-pi/tui";
import { WorkerActivity } from "../../packages/coding-agent/src/core/tasks/worker-activity.ts";
import { WorkerDock } from "../../packages/coding-agent/src/modes/interactive/components/worker-dock.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { currentCommit } from "./benchmark.ts";

if (!global.gc) throw Error("Use --expose-gc");
initTheme("dark", false);
let requests = 0, frames = 0;
const inspector = new Session();
inspector.connect();
const ui = { terminal: { rows: 40 }, hasOverlay() { return false; }, requestRender() { requests++; } };
const dock = new WorkerDock(ui as unknown as TUI);
const activity = new WorkerActivity(4);
dock.bind(activity, true);
for (const name of ["source", "caller", "review", "tests"]) {
	activity.update(name, name, "queued");
	activity.update(name, name, "working");
}
let frame: string[] | undefined;
const commands = process.argv.includes("--commands");
const slow = process.argv.includes("--slow");
const waits = commands || process.argv.includes("--waits");
function run(count: number, changing: boolean) {
	for (let i = 0; i < count; i++) {
		if (changing) {
			if (slow) activity.update("review", "", "working", i % 2 === 0, undefined, undefined, undefined, i % 2 ? undefined : "local-model");
			else if (!waits) activity.update("review", "", i % 2 ? "working" : "review");
			else if (i % 2) activity.setToolWait();
			else if (commands) activity.setToolWait("command", 2, performance.now(), "edit", "review", "source", "bash");
			else activity.setToolWait("read", 2, performance.now(), "edit", "review");
		}
		const next = dock.render(120);
		if (commands && changing && i === 0) assert.match(next[0], /等待 source 的 bash/);
		if (slow && changing && i === 0) assert.match(next[0], /review 等待首个输出 · local-model/);
		if (next !== frame) frames++;
		frame = next;
	}
}
async function measure(count: number, changing: boolean) {
	run(500, changing);
	assert.equal(dock.timed, true);
	assert.equal(frame?.length, 2);
	await tick();
	global.gc!();
	const heap = process.memoryUsage().heapUsed;
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 1024,
		includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	requests = frames = 0;
	const start = process.cpuUsage();
	run(count, changing);
	const cpu = process.cpuUsage(start);
	const coverage = { count, frames, requests };
	assert.equal(frames, changing ? count : 0);
	assert.equal(requests, frames);
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	const sites = new Map<string, number>();
	let total = 0;
	function visit(node: typeof profile.head) {
		total += node.selfSize;
		const fn = node.callFrame.functionName;
		if (node.selfSize) sites.set(fn, (sites.get(fn) ?? 0) + node.selfSize);
		if (node.children) for (const child of node.children) visit(child);
	}
	visit(profile.head);
	return { ...coverage, cpuMs: (cpu.user + cpu.system) / 1000, sampledBytesPerCall: total / count,
		top: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 4), heap, peakRSSKiB: process.resourceUsage().maxRSS };
}
try {
	const stable = await measure(100_000, false);
	const transitions = await measure(5000, true);
	const refs = [new WeakRef(frame!), new WeakRef(activity.rows.get("review")!)];
	frame = undefined;
	activity.close();
	dock.dispose();
	for (let i = 0; i < 4; i++) { await tick(); global.gc(); }
	assert.equal(activity.changed, undefined);
	assert.equal(dock.timed, false);
	assert.equal(activity.rows.size, 0);
	for (const ref of refs) assert.equal(ref.deref(), undefined);
	console.log(JSON.stringify({ base: currentCommit(), node: process.version, waits, commands, slow, stable, transitions,
		released: refs.length, postGcHeap: process.memoryUsage().heapUsed }));
} finally {
	dock.dispose();
	inspector.disconnect();
}
