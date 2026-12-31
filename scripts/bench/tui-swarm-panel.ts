// Run with --expose-gc. This measures the panel component. Terminal and queue measurements use tui-frame-allocations.
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import type { TUI } from "@super-pi/tui";
import { SwarmTeam } from "../../packages/coding-agent/src/core/swarm/team.ts";
import type { Member } from "../../packages/coding-agent/src/core/swarm/backend.ts";
import type { WorkerGrant } from "../../packages/coding-agent/src/core/swarm/host.ts";
import { SwarmPanel } from "../../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { currentCommit } from "./benchmark.ts";

if (!globalThis.gc) throw Error("Use --expose-gc");
initTheme("dark", false);
const team = new SwarmTeam({ maxConcurrent: 4, maxTasks: 4 }, undefined, () => ({
	async start() {}, async close() {}, cancel() {},
	async submit() { return { status: "waiting", text: "ready" }; },
}));
const tracked = process.argv.includes("--criteria");
if (tracked) {
	team.selectTask("inspect the project");
	for (let i = 0; i < 128; i++) team.track({ sourceId: 1, name: "condition-" + i, kind: "exit_zero" });
}
const signal = new AbortController().signal;
const members: Member[] = [], grants: WorkerGrant[] = [];
for (let i = 0; i < 4; i++) {
	const workerId = ("id-" + i) as Member["workerId"];
	members.push({ workerId, name: "reader-" + i, visibility: "shared", capability: "observer", brief: "review",
		scope: "module", charter: "审查分支 " + i, deliverable: "summary", stopCondition: "ready",
		route: "offline", thinkingLevel: "off", tools: [], commands: "none" });
	grants.push({ workerId, model: { provider: "fixture", api: "openai-completions", id: "offline" }, signal,
		maxConcurrent: 4, assertCurrent() { team.assertLease(workerId); } } as unknown as WorkerGrant);
}
team.accept({ members, bindings: [], root: { canonical: "fixture", device: 1n, inode: 1n },
	teamId: "fixture", generation: 1, signal }, grants);
await team.waitForIdle();
for (let i = 0; i < 80; i++) team.post({ kind: "note", to: "reader-" + i % 4, text: "file.ts:" + i });
let requests = 0;
const tui = { terminal: { columns: 120, rows: 40 }, requestRender() { requests++; } } as unknown as TUI;
const panel = new SwarmPanel(team, tui, () => {});
if (tracked) {
	assert.match(panel.render(120).join(""), /上次覆盖 0\/128/);
	team.criterionState = () => { throw Error("render must not recheck evidence"); };
}
const inspector = new Session();
inspector.connect();
let prior: string[] | undefined, replacements = 0;
function run(frames: number, changing: boolean) {
	for (let i = 0; i < frames; i++) {
		if (changing) panel.handleInput(i % 2 ? "\x1b[A" : "\x1b[B");
		const current = panel.render(120);
		if (prior !== current) replacements++;
		prior = current;
	}
}
async function measure(frames: number, changing: boolean) {
	run(500, changing);
	requests = replacements = 0;
	await tick();
	globalThis.gc!();
	const heap = process.memoryUsage().heapUsed;
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 1024,
		includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	const cpu = process.cpuUsage();
	const start = performance.now();
	run(frames, changing);
	const wallMs = performance.now() - start;
	const elapsed = process.cpuUsage(cpu);
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	const sites = new Map<string, number>();
	let sampled = 0;
	function visit(node: typeof profile.head) {
		sampled += node.selfSize;
		const fn = node.callFrame.functionName || "(anonymous)";
		sites.set(fn, (sites.get(fn) ?? 0) + node.selfSize);
		if (node.children) for (const child of node.children) visit(child);
	}
	visit(profile.head);
	assert.equal(replacements, changing ? frames : 0);
	assert.equal(requests, replacements);
	return { frames, requests, replacements, wallMs, sampledBytesPerFrame: sampled / frames,
		top: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 5),
		cpuMs: (elapsed.user + elapsed.system) / 1000, heapBefore: heap, peakRSSKiB: process.resourceUsage().maxRSS };
}

try {
	const stable = await measure(20_000, false);
	const selection = await measure(5_000, true);
	console.log(JSON.stringify({ base: currentCommit(), node: process.version, tracked, stable, selection }));
} finally {
	inspector.disconnect();
	prior = undefined;
	panel.dispose();
	await team.drain();
}
