// In-memory SwarmTeam, real handoffs and board pages. Only the worker and command channel are simulated.
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import type { Member } from "../../packages/coding-agent/src/core/swarm/backend.ts";
import type { WorkerGrant } from "../../packages/coding-agent/src/core/swarm/host.ts";
import { BOARD_RECORDS, Pending, VERIFICATION_RECEIPTS, type Result } from "../../packages/coding-agent/src/core/swarm/protocol.ts";
import { SwarmTeam } from "../../packages/coding-agent/src/core/swarm/team.ts";
import type { VerificationChannel } from "../../packages/coding-agent/src/core/swarm/verification.ts";
import { currentCommit } from "./benchmark.ts";

if (!globalThis.gc) throw Error("Use --expose-gc");
const prefix = process.argv.includes("--prefix");
const explain = process.argv.includes("--evidence");
const distinct = process.argv.includes("--distinct");
const mixed = process.argv.includes("--mixed");
const track = process.argv.includes("--criteria");
const contexts = process.argv.includes("--context");
const longHistory = process.argv.includes("--history");
let gaps = 0, explanations = 0, assessed = 0, contextBytes = 0, projections = 0;
const capacity = VERIFICATION_RECEIPTS;
const signal = new AbortController().signal;
const workerId = "id-review" as Member["workerId"];
const member: Member = { workerId, name: "review", visibility: "shared", capability: "verifier", brief: "review",
	scope: "fixture", charter: "audit", deliverable: "report", stopCondition: "done",
	route: "fixture", thinkingLevel: "off", tools: [], commands: "none" };
const commands = [{ tool: "bash" as const, cwd: ".", command: "npm test" }];
let executions = 0, releases = 0, receipts = 0, pages = 0, turns = 0, peakHeap = 0;
const channel: VerificationChannel = {
	async execute(name) {
		if (name !== "read") executions++;
		return { role: "toolResult", toolName: name, toolCallId: name, timestamp: 1, isError: false,
			content: [{ type: "text", text: "fixture" }], details: name === "read" ? {} :
				{ sandbox: true, shellExecution: { version: 1, producer: "local-shell", started: true,
					executionStatus: "exited", sideEffects: "unknown", retryGuidance: "inspect_before_retry",
					cwd: "fixture", exitCode: mixed && executions % 2 ? 3 : 0, signal: null, termination: "exit",
					output: { complete: true, log: "not_needed", cleanup: "not_needed", tailTruncated: false } } } };
	},
	async dispose() { releases++; },
};
async function open() { return channel; }
async function collect() {
	for (let i = 0; i < 4; i++) { await tick(); globalThis.gc!(); }
	return process.memoryUsage().heapUsed;
}
const refs: WeakRef<object>[] = [];
const samples: number[] = [];
async function run(count: number) {
	let job: Pending<Result>;
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, undefined, () => ({
		async start() {}, async close() {}, cancel() { job.resolve({ status: "done", text: "stop" }); },
		submit() { turns++; job = new Pending<Result>(); return job.promise; },
	}));
	if (contexts) {
		team.selectTask("verify " + "x".repeat(320));
		if (longHistory) for (let i = 0; i < 500; i++) {
			team.coordination.user("obsolete " + i);
			team.coordination.user("withdraw requirement #" + team.coordination.revisions.latest);
		}
		team.coordination.user("preserve " + "y".repeat(216));
	} else if (track) team.selectTask("verify");
	refs.push(new WeakRef(team));
	const grant = { workerId, model: { api: "openai-completions", provider: "fixture", id: "fixture" }, signal,
		maxConcurrent: 1, assertCurrent() { team.assertLease(workerId); } } as unknown as WorkerGrant;
	team.accept({ members: [member], bindings: [], teamId: "fixture", generation: 1, signal,
		root: { canonical: "fixture", device: 1n, inode: 1n } }, [grant]);
	await tick();
	let nextId: string | undefined;
	try {
		for (let i = 0; i < count; i++) {
			const requestId = nextId ?? "check-" + i;
			const candidate = mixed ? i >> 1 : i;
			const verification = { requestId, commands, inputs: [distinct ? candidate + ".ts" : "candidate.ts"], purpose: "verify", expectedCheck: "suite" };
			if (track) Object.assign(verification, { sourceId: 1 });
			team.board(workerId, { op: "post", post: { kind: "verification_request", to: "coordinator", text: "check", verification } });
			job!.resolve({ status: "blocked", text: "verify" });
			await team.waitForIdle();
			const request = JSON.parse(team.read());
			assert.equal(request.messages[0].verification.requestId, requestId);
			team.read(request.cursor);
			const result = await team.verify(requestId, commands, open, signal);
			const failed = mixed && i % 2 === 0;
			assert.equal(result.status, failed ? "failed" : "unverified");
			assert.equal(result.checks[0].exitCode, failed ? 3 : 0);
			if (mixed) assert.equal(!!result.mixed, distinct ? !failed : i > 0);
			if (result.previousRequestId) gaps++;
			if (track) {
				const condition = team.track({ name: "suite", kind: "exit_zero", sourceId: 1, evidenceId: requestId, version: i || undefined });
				const summary = team.completion();
				assert.equal(summary.total, 1);
				assert.equal(summary.covered, mixed ? 0 : 1);
				assert.equal(condition.version, i + 1);
				assessed++;
			}
			if (contexts) {
				if (i && i % 1000 === 0) team.coordination.compacted();
				const message = {};
				const summary = team.coordinationContext(message);
				if (!i) refs.push(new WeakRef(message));
				if (summary.includes('"goalExcerpt"')) projections++;
				assert.equal(summary.includes('"goalExcerpt"'), i % 1000 === 0);
				assert.equal(summary.includes('"latestExcerpt"'), i % 1000 === 0);
				assert.equal(summary.includes('"taskRevision"'), true);
				assert.equal(summary.includes("obsolete"), false);
				contextBytes += Buffer.byteLength(summary);
				team.coordination.published(message);
			}
			if (explain) {
				const state = team.checkStatus(requestId);
				assert.equal(state.evidence?.applicability, failed ? "failed" : "stability_unproven");
				assert.equal(state.evidence.commands[0], failed ? "exit_nonzero" : "exit_zero");
				assert.equal(state.result, result);
				explanations++;
			}
			assert.equal(await team.verify(requestId, commands, open, signal), result);
			if (i === 0) refs.push(new WeakRef(result), new WeakRef(team.checkStatus(requestId).request));
			await tick();
			const reply = JSON.parse(team.board(workerId, { op: "read" }));
			assert.equal(reply.messages[0].verification.requestId, requestId);
			const ack = JSON.parse(team.board(workerId, { op: "read", cursor: reply.cursor }));
			assert.equal(ack.messages.length, 0);
			nextId = ack.nextVerificationId;
			pages += 2;
			receipts++;
			if ((i & 63) === 63) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
			if ((i + 1) % 2500 === 0) {
				samples.push(await collect());
				assert.equal(refs.at(-1)!.deref(), undefined);
				assert.equal(refs.at(-2)!.deref(), undefined);
			}
		}
		if (mixed) {
			const history = team.summary().verificationHistory!;
			const pairs = distinct ? count / 2 : 1;
			assert.equal(history.mixedChecks, Math.min(pairs, BOARD_RECORDS));
			assert.equal(history.omittedChecks ?? 0, Math.max(0, pairs - BOARD_RECORDS));
			assert.equal(JSON.parse(team.readVerification(history.failureId)).history.failure.exitCode, 3);
			if (pairs > BOARD_RECORDS) assert.throws(() => team.readVerification("check-0"), /expired/);
		}
		assert.equal(team.epoch, count);
		assert.equal(team.pendingChecks().length, 0);
	} finally {
		await team.drain();
	}
}
const inspector = new Session();
async function measure() {
	const rounds = prefix ? 32 : 1, count = prefix ? capacity : 10_000;
	contextBytes = projections = gaps = explanations = assessed = executions = releases = receipts = pages = turns = peakHeap = 0;
	await inspector.post("HeapProfiler.startSampling", { samplingInterval: 4096,
		includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	const start = performance.now(), before = process.cpuUsage();
	for (let i = 0; i < rounds; i++) await run(count);
	const cpu = process.cpuUsage(before), wallMs = performance.now() - start;
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	assert.equal(receipts, rounds * count);
	assert.equal(executions, receipts);
	assert.equal(pages, receipts * 2);
	assert.equal(releases, receipts);
	assert.equal(gaps, distinct || mixed ? 0 : rounds);
	assert.equal(explanations, explain ? receipts : 0);
	assert.equal(assessed, track ? receipts : 0);
	assert.equal(turns, receipts + rounds);
	const sites = new Map<string, number>();
	let bytes = 0;
	function visit(node: typeof profile.head) {
		bytes += node.selfSize;
		const name = node.callFrame.functionName || "(anonymous)";
		sites.set(name, (sites.get(name) ?? 0) + node.selfSize);
		if (node.children) for (const child of node.children) visit(child);
	}
	visit(profile.head);
	return { rounds, count, mixed, distinct, executions, receipts, pages, releases, turns, gaps, explanations, assessed, contextBytes, projections, cpuMs: (cpu.user + cpu.system) / 1000,
		wallMs, sampledPerCheck: bytes / receipts, top: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 5) };
}
inspector.connect();
try {
	for (let i = 0; i < 3; i++) await run(capacity);
	const initialHeap = await collect();
	const report = await measure();
	const retainedHeap = await collect();
	for (const ref of refs) assert.equal(ref.deref(), undefined);
	console.log(JSON.stringify({ base: currentCommit(), node: process.version, ...report, initialHeap, peakHeap,
		retainedHeap, samples, peakRSSKiB: process.resourceUsage().maxRSS, releasedRefs: refs.length }));
} finally {
	inspector.disconnect();
}
