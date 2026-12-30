// Native host, board and acknowledgement. No provider, worker process or terminal I/O.
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import type { TUI } from "@super-pi/tui";
import { SwarmPanel } from "../../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import type { Member } from "../../packages/coding-agent/src/core/swarm/backend.ts";
import type { SwarmHost, WorkerGrant } from "../../packages/coding-agent/src/core/swarm/host.ts";
import { Pending, type Result } from "../../packages/coding-agent/src/core/swarm/protocol.ts";
import { SwarmTeam } from "../../packages/coding-agent/src/core/swarm/team.ts";
import { HARD_MAX_TASKS } from "../../packages/coding-agent/src/core/tasks/assignment-limits.ts";
import { alphaSession } from "../../tests/helpers/alpha-session.ts";
import { alphaMessage } from "../../tests/helpers/alpha-stream.ts";
import { currentCommit } from "./benchmark.ts";

if (!globalThis.gc) throw Error("Use --expose-gc");
const prefix = process.argv.includes("--prefix");
const implicit = process.argv.includes("--implicit");
const visible = process.argv.includes("--panel");
let renders = 0, replacements = 0;
const ui = { terminal: { columns: 120, rows: 40 }, requestRender() { renders++; } } as unknown as TUI;
const signal = new AbortController().signal;
const workerId = "id-reader" as Member["workerId"];
const member: Member = { workerId, name: "reader", visibility: "shared", capability: "observer", brief: "read",
	scope: "fixture", charter: "audit", deliverable: "summary", stopCondition: "ready",
	route: "offline", thinkingLevel: "off", tools: [], commands: "none" };
const fixture = await alphaSession({ permissionMode: "host-write", mediaReader: true });
const inspector = new Session();
const assistant = alphaMessage([{ type: "toolCall", id: "call", name: "swarm", arguments: {} }]);
assistant.stopReason = "toolUse";
const released: WeakRef<object>[] = [];
function check() {}
function unexpected(): never { throw Error("No delegation in this benchmark"); }
async function control(host: SwarmHost, args: Record<string, unknown>): Promise<string> {
	const key = await host.authorize("call", args, signal, check, unexpected);
	const result = await host.definition.execute("call", key, signal, undefined, undefined!);
	const part = result.content[0];
	assert.ok(!result.isError && part.type === "text");
	return part.text;
}
let delivered = 0, acknowledgements = 0, scopes = 0, peakHeap = 0, wallMs = 0, cpuMicros = 0;
async function run(count: number) {
	let panel: SwarmPanel | undefined;
	const job = new Pending<Result>();
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, undefined, () => ({
		async start() {}, async close() {}, cancel() { job.resolve({ status: "done", text: "closed" }); }, submit() { return job.promise; },
	}));
	await fixture.session.startSwarm(team);
	const host = (fixture.session as unknown as { _swarm: { host: SwarmHost } })._swarm.host;
	released.push(new WeakRef(team), new WeakRef(host));
	try {
		const grant = { workerId, model: { provider: "fixture", api: "openai-completions", id: "offline" }, signal,
			maxConcurrent: 1, assertCurrent() { team.assertLease(workerId); } } as unknown as WorkerGrant;
		team.accept({ members: [member], bindings: [], teamId: "fixture", generation: 1, signal,
			root: { canonical: "fixture", device: 1n, inode: 1n } }, [grant]);
		await tick();
		assert.equal(team.active(), 1);
		if (visible) {
			panel = new SwarmPanel(team, ui, check);
			released.push(new WeakRef(panel));
		}
		let frame = panel?.render(120);
		const initial = frame;
		let postScope: string | undefined;
		const before = process.cpuUsage(), start = performance.now();
		for (let i = 0; i < count; i++) {
			if (!implicit && i && i % HARD_MAX_TASKS === 0) {
				const status = JSON.parse(await control(host, { action: "status" }));
				assert.ok(status.postScope && status.postScope !== postScope);
				postScope = status.postScope;
				scopes++;
				host.endTurn();
			}
			const text = "notice-" + i;
			host.observeAssistant(text, assistant);
			const args: Record<string, unknown> = { action: "post", name: "reader", kind: "note", text };
			if (!implicit) args.requestId = "id-" + i;
			if (postScope) args.postScope = postScope;
			const receipt = await control(host, args);
			host.endTurn();
			const page = JSON.parse(team.board(workerId, { op: "read" }));
			assert.equal(page.messages.length, 1);
			assert.equal(page.messages[0].text, text);
			assert.equal(page.messages[0].id, receipt);
			delivered++;
			assert.ok(page.cursor);
			const next = JSON.parse(team.board(workerId, { op: "read", cursor: page.cursor }));
			assert.equal(next.messages.length, 0);
			acknowledgements++;
			if (panel) {
				const nextFrame = panel.render(120);
				if (nextFrame !== frame) replacements++;
				frame = nextFrame;
			}
			if ((i & 127) === 127) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
		}
		wallMs += performance.now() - start;
		const elapsed = process.cpuUsage(before);
		cpuMicros += elapsed.user + elapsed.system;
		if (panel) {
			assert.deepEqual(frame, initial);
			panel.handleInput("\t");
			assert.ok(panel.render(120).join("\n").includes("notice-" + (count - 1)));
		}
	} finally {
		panel?.dispose();
		await fixture.session.stopSwarm();
	}
}
async function collect() {
	for (let i = 0; i < 4; i++) { await tick(); globalThis.gc!(); }
	return process.memoryUsage().heapUsed;
}
async function measure() {
	inspector.connect();
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 4096,
		includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	renders = replacements = delivered = acknowledgements = scopes = peakHeap = wallMs = cpuMicros = 0;
	const rounds = prefix ? 40 : 1, count = prefix ? HARD_MAX_TASKS : 10_000;
	for (let i = 0; i < rounds; i++) await run(count);
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	assert.equal(delivered, count * rounds);
	assert.equal(acknowledgements, delivered);
	const sites = new Map<string, number>();
	let sampled = 0;
	function visit(node: typeof profile.head) {
		sampled += node.selfSize;
		const name = node.callFrame.functionName || "(anonymous)";
		sites.set(name, (sites.get(name) ?? 0) + node.selfSize);
		if (node.children) for (const child of node.children) visit(child);
	}
	visit(profile.head);
	return { rounds, count, sampledPerPost: sampled / delivered, top: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 5) };
}
try {
	await fixture.mode.init();
	if (visible) initTheme("dark", false);
	for (let i = 0; i < 3; i++) await run(HARD_MAX_TASKS);
	const initialHeap = await collect();
	const report = await measure();
	const retainedHeap = await collect();
	for (const owner of released) assert.equal(owner.deref(), undefined);
	console.log(JSON.stringify({ base: currentCommit(), node: process.version, implicit, ...report, delivered, visible, replacements, rendersDuringPosts: renders - (visible ? report.rounds : 0),
		acknowledgements, scopes, wallMs, cpuMs: cpuMicros / 1000, initialHeap, peakHeap, retainedHeap,
		peakRSSKiB: process.resourceUsage().maxRSS, released: released.length }));
} finally {
	inspector.disconnect();
	await fixture.release();
}
