// Exercise real scheduler, task retention, terminal events and busy snapshots without processes or a provider.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Session } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import type { ExtensionContext } from "../../packages/coding-agent/src/core/extensions/types.ts";

if (!globalThis.gc) throw Error("Use --expose-gc");
process.env.SP_CODING_AGENT_DIR = join(tmpdir(), randomUUID());
const { SessionTasks } = await import("../../packages/coding-agent/src/core/tasks/session-tasks.ts");
const { createExtensionRuntime } = await import("../../packages/coding-agent/src/core/extensions/loader.ts");
const { createEventBus } = await import("../../packages/coding-agent/src/core/event-bus.ts");
const { SHELL_TASK_RESULT_EVENT } = await import("../../packages/coding-agent/src/core/tasks/managed-tasks.ts");
const { SwarmTeam } = await import("../../packages/coding-agent/src/core/swarm/team.ts");
const refs: WeakRef<object>[] = [];
const sampleRetention = process.argv.includes("--retention");
const samples: number[] = [];
async function collect() {
	for (let i = 0; i < 4; i++) { await tick(); globalThis.gc!(); }
	return process.memoryUsage().heapUsed;
}
async function execute() { return { content: [{ type: "text" as const, text: "fixture" }], details: undefined }; }
function noop() {}
async function run(count: number) {
	const team = new SwarmTeam({ maxConcurrent: 1 }, async () => assert.fail("unexpected idle dispatch"));
	const events = createEventBus(), runtime = createExtensionRuntime();
	const native = runtime.nativeTasks = new SessionTasks(runtime, events), shell = native.shell;
	const ctx = { mode: "tui", cwd: tmpdir(), getActiveTools: () => ["bash", "tasks"] } as unknown as ExtensionContext;
	runtime.getAllTools = () => [{ name: "bash", supportsManagedBackground: true }, native.definition] as any;
	const workspace = { signal: new AbortController().signal, assertCurrent: noop, acquire: () => undefined, cleanupFailed: noop, swarm: team };
	let triggers = 0, results = 0, batches = 0, notices = 0, releases = 0, peakHeap = 0;
	function release() { releases++; }
	runtime.sendMessage = () => { triggers++; };
	events.on(SHELL_TASK_RESULT_EVENT, () => { results++; });
	team.wake.setBusy(true);
	refs.push(new WeakRef(team), new WeakRef(shell));
	try {
		for (let i = 0; i < count; i++) {
			const callId = "call-" + i;
			const launch = shell.createLaunch("bash", callId, "fixture", ctx.cwd, ctx, noop);
			const receipt = launch(execute, undefined, release, { unconfirmed: false, workspace });
			const id = receipt.details.backgroundTask!.id;
			const task = await shell.tasks.wait(id, 1000);
			assert.equal(task.state, "completed");
			team.wake.raise("quiet", callId);
			const items = team.wake.snapshot();
			if (i === 0) refs.push(new WeakRef(task), new WeakRef(items[0]));
			for (const item of items) if (item.kind === "shell") { assert.equal(item.id, id); notices++; }
			// An event arriving after the snapshot belongs to the next boundary.
			team.wake.raise("quiet", "late-" + i);
			team.wake.acknowledge(items);
			const late = team.wake.snapshot();
			assert.equal(late.length, 1);
			assert.equal(late[0].id, "late-" + i);
			team.wake.acknowledge(late);
			batches += 2;
			if (i % 64 === 0) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
			if (sampleRetention && (i + 1) % 2500 === 0) {
				samples.push(await collect());
				assert.equal(refs.at(-1)!.deref(), undefined);
				assert.equal(refs.at(-2)!.deref(), undefined);
			}
		}
		assert.equal(team.wake.hasPending, false);
		assert.equal(results, count);
		assert.equal(releases, count);
		assert.equal(triggers, 0);
		assert.equal(notices, count);
		return { count, releases, results, batches, triggers, notices, peakHeap };
	} finally {
		await native.dispose(); runtime.invalidate(); events.clear(); await team.drain();
	}
}
const inspector = new Session();
inspector.connect();
try {
	await run(500);
	const initialHeap = await collect();
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 4096,
		includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	const start = performance.now(), before = process.cpuUsage();
	const report = await run(10_000);
	const cpu = process.cpuUsage(before), wallMs = performance.now() - start;
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	const sites = new Map<string, number>();
	let bytes = 0;
	function visit(node: typeof profile.head) {
		bytes += node.selfSize;
		const name = node.callFrame.functionName || "(anonymous)";
		sites.set(name, (sites.get(name) ?? 0) + node.selfSize);
		if (node.children) for (const child of node.children) visit(child);
	}
	visit(profile.head);
	const retainedHeap = await collect();
	for (const ref of refs) assert.equal(ref.deref(), undefined);
	console.log(JSON.stringify({ ...report, samples, node: process.version, initialHeap, retainedHeap, released: refs.length,
		cpuMs: (cpu.user + cpu.system) / 1000, wallMs, sampledPerTask: bytes / report.count, peakRSSKiB: process.resourceUsage().maxRSS,
		top: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 6) }));
} finally { inspector.disconnect(); }
