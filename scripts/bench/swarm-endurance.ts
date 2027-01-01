// Opt in after an offline build. Two compiled readers use the parent tools and a loopback provider.
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../../packages/coding-agent/src/core/compaction/utils.ts";
import { modelIdentity, saveSwarmPool } from "../../packages/coding-agent/src/core/swarm/pool.ts";
import { BOARD_RECORDS, Pending } from "../../packages/coding-agent/src/core/swarm/protocol.ts";
import { ALPHA_MODEL, alphaModelRuntime, alphaSession } from "../../tests/helpers/alpha-session.ts";
import { alphaMessage, finalStream } from "../../tests/helpers/alpha-stream.ts";
import { currentCommit } from "./benchmark.ts";

if (!globalThis.gc) throw Error("Run with --expose-gc");
// Five fills of the board plus eight more batches. Only this mode forces GC at milestones.
const turnover = process.argv.includes("--turnover");
const batchesPerBoard = Math.ceil(BOARD_RECORDS / 2);
const pairs = batchesPerBoard * (turnover ? 5 : 1) + 8;
const soak = process.argv.includes("--two-hours");
const sampling = { source: "coordinator_rss", durationMs: soak ? 7_200_000 : 15_000,
	intervalMs: soak ? 1000 : 100, maxGapMs: 3000, warmupMs: soak ? 15_000 : 500 };
const done = new Pending<void>();
// Completion can precede the last callbacks during drain. A settled promise cannot record a late error.
let failure: Error | undefined;
function fail(error: unknown) {
	failure ??= error instanceof Error ? error : Error(String(error));
	done.reject(failure);
}
let calls = 0, reads = 0, handoffs = 0, notices = 0, compactions = 0, restores = 0;
let batch = 0, invocation = 0, observationId = "", started = 0;
const checkpoints: object[] = [];
const retired: WeakRef<object>[] = [];
const base = currentCommit();
const condition = "independent-review-open";
const proof = "fixture-parent-evidence";

const server = createServer(async (request, response) => {
	try {
		let body = "";
		for await (const chunk of request) body += chunk;
		const last = JSON.parse(body).messages.at(-1);
		const initial = last.role !== "tool";
		const id = ++calls;
		if (initial) {
			// Space the same workload over the entire observation. No polling or provider heartbeat.
			if (soak) await delay(Math.max(0, started + sampling.warmupMs + (batch - 1) * sampling.durationMs / pairs - performance.now()));
		} else {
			assert.ok(JSON.stringify(last.content).includes(proof));
			reads++;
		}
		const delta = initial ? { tool_calls: [{ index: 0, id: "read-" + id, type: "function",
			function: { name: "read", arguments: JSON.stringify({ path: "proof.txt" }) } }] } : { content: "read complete" };
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end("data: " + JSON.stringify({ id: "step-" + id, choices: [{ index: 0, delta,
			finish_reason: initial ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
	} catch (e) { response.destroy(); fail(e); }
});

type Action = Record<string, unknown>;
type Reply = { rootSourceId: number; nextObservationId: string; nextSpawnId?: string; workerId: string;
	reason: string; exit: string; text: string; accepted: { workerId: string; name: string }[] };
let firstAccepted: Reply["accepted"] | undefined;
function* scenario(recordTurnover: () => void): Generator<Action, void, Reply> {
	const initial = yield { action: "status" };
	observationId = initial.nextObservationId;
	const sourceId = initial.rootSourceId;
	yield { action: "track", criterion: { sourceId, name: condition, kind: "stable_candidate" } };
	started = performance.now();
	yield { action: "observe", sourceId, observationId, sampling };
	let next = initial.nextSpawnId;
	while (batch < pairs) {
		batch++;
		const members = ["a", "b"].map(side => ({ name: side + batch, route: "local", capability: "observer",
			visibility: "shared", brief: "Read proof.txt", scope: "proof.txt", charter: "inspect",
			deliverable: "report", stopCondition: "done" }));
		const spawn = { action: "spawn", requestId: next ?? "batch-" + batch, members };
		// The first tool result goes to session history before quiet and may be compacted away.
		yield spawn;
		const retry = yield spawn;
		assert.equal(retry.reason, "already_accepted");
		assert.equal(retry.accepted.length, members.length);
		assert.deepEqual(retry.accepted, firstAccepted, "Retry changed the original member identities");
		for (const address of retry.accepted) {
			const report = yield { action: "read", name: address.name };
			assert.equal(report.workerId, address.workerId);
			assert.equal(report.exit, "completed");
			assert.equal(report.text, "read complete");
		}
		if (turnover && batch % batchesPerBoard === 0) recordTurnover();
		next = retry.nextSpawnId;
	}
}

let steps: ReturnType<typeof scenario> | undefined;
let journal: Awaited<ReturnType<typeof alphaSession>>["sessionManager"] | undefined;
let waiting = false, finished = false;
function reply(action?: Action) {
	const message = alphaMessage(action ? [{ type: "toolCall", id: "control-" + ++invocation, name: "swarm", arguments: action }]
		: [{ type: "text", text: "acknowledged" }]);
	message.timestamp = Date.now();
	// Simulated provider usage drives the real automatic compaction path, including progress after each summary.
	message.usage.input = message.usage.totalTokens = action && waiting && batch % 5 === 0 ? 123_000 : 8192;
	if (action) message.stopReason = "toolUse";
	return finalStream(message);
}
const runtime = alphaModelRuntime((_, context) => {
	if (context.systemPrompt === SUMMARIZATION_SYSTEM_PROMPT)
		return finalStream(alphaMessage([{ type: "text", text: "Keep proof.txt read-only and review pending." }]));
	try {
		const last = context.messages.at(-1)!;
		assert.ok(Array.isArray(last.content) && last.content[0].type === "text");
		const text = last.content[0].text;
		if (last.role === "user" && invocation) {
			const index = text.lastIndexOf('{"source":"host"');
			if (text.includes("Restore the plan after compaction")) {
				assert.ok(text.includes(condition) && text.includes("read evidence"));
				restores++;
			}
			if (index < 0) return reply();
			let advance = false;
			for (const event of JSON.parse(text.slice(index)).reasons) {
				if (event.kind === "observation") {
					assert.equal(event.id, observationId);
					assert.equal(++notices, 1);
				} else {
					assert.equal(event.kind, "quiet");
					assert.equal(++handoffs, batch);
					advance = true;
				}
			}
			if (finished && notices) done.resolve();
			if (!advance) return reply();
			waiting = false;
			if (batch === 1 || batch % 50 === 0 || batch === pairs) {
				const { rss, heapUsed } = process.memoryUsage();
				const point = { batch, reads, handoffs, compactions, elapsedMs: Math.round(performance.now() - started),
					messages: context.messages.length,
					contextBytes: Buffer.byteLength(JSON.stringify(context.messages)), rss, heapUsed, cpu: process.cpuUsage() };
				checkpoints.push(point);
				console.error(JSON.stringify(point));
			}
		}
		if (last.role === "toolResult") assert.ok(!last.isError, text.slice(0, 160));
		assert.ok(steps);
		const step = steps.next(last.role === "toolResult" ? JSON.parse(text) : undefined!);
		if (step.done) {
			finished = true;
			if (notices) done.resolve();
			return reply();
		}
		waiting = step.value.action === "spawn" && handoffs < batch;
		if (waiting) firstAccepted = undefined;
		return reply(step.value);
	} catch (e) { fail(e); return reply(); }
});

async function run() {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, api: "openai-completions" as const, id: "worker", provider: "openai",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const available = runtime.getAvailableSnapshot;
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ runtime, permissionMode: "host-write", mediaReader: true,
		settings: { compaction: { enabled: true, keepRecentTokens: 512 }, retry: { enabled: false } } });
	const timer = setTimeout(() => fail(Error("Missing handoff at batch " + batch)), sampling.durationMs + (turnover ? 900_000 : 180_000));
	try {
		writeFileSync(join(f.root, "proof.txt"), proof);
		saveSwarmPool(join(f.root, "agent"), [{ id: "local", identity: modelIdentity(model), allowedUses: ["observer"],
			allowedThinking: ["off"], maxConcurrent: 2 }]);
		await f.mode.init();
		const team = await f.session.enableInteractiveSwarm();
		if (turnover) journal = f.sessionManager;
		const rotations: object[] = [];
		steps = scenario(() => {
			const archived = team.summary().archived ?? 0;
			const retained = team.names().length;
			const entries = f.sessionManager.getEntryCount();
			assert.equal(retained, BOARD_RECORDS);
			assert.equal(archived, batch * 2 - retained);
			assert.equal(reads, batch * 2);
			assert.equal(team.resident, 0);
			globalThis.gc!();
			const { heapUsed, rss } = process.memoryUsage();
			const point = { batch, reads, retained, archived, entries, heapUsed, rss, cpu: process.cpuUsage() };
			rotations.push(point);
			console.error(JSON.stringify(point));
		});
		retired.push(new WeakRef(team), new WeakRef(team.observations));
		f.session.subscribe(event => {
			if (waiting && event.type === "message_end" && event.message.role === "toolResult" &&
				event.message.toolCallId === "control-" + invocation) {
				try {
					const part = event.message.content[0];
					assert.ok(!event.message.isError && part?.type === "text");
					assert.equal(firstAccepted, undefined);
					firstAccepted = JSON.parse(part.text).accepted;
					assert.ok(Array.isArray(firstAccepted));
				} catch (e) { fail(e); }
			}
			if (event.type === "compaction_end" && event.result) compactions++;
			if (event.type === "agent_end") {
				const last = event.messages.at(-1);
				if (last?.role === "assistant" && last.stopReason === "error") fail(Error(last.errorMessage));
			}
		});
		await Promise.all([f.session.prompt("read evidence"), done.promise]);
		await f.session.waitForIdle();
		await team.waitForIdle();
		await team.wake.drain();
		const report = team.observations.read(observationId);
		assert.equal(report.processId, process.pid);
		assert.equal(report.state, "collected", report.reason);
		assert.equal(report.assessment, "review_required");
		assert.equal(handoffs, pairs);
		assert.equal(calls, 4 * pairs);
		assert.equal(reads, 2 * pairs);
		assert.equal(compactions, Math.floor(pairs / 5));
		assert.equal(restores, compactions);
		assert.equal(team.resident, 0);
		assert.equal(team.wake.hasPending, false);
		assert.equal(team.names().length, BOARD_RECORDS);
		assert.equal(team.completion().total, 1);
		assert.equal(team.completion().covered, 0);
		assert.equal(report.applicability, "sampled_process_only");
		assert.ok(report.elapsedMs >= sampling.durationMs);
		assert.ok(report.largestGapMs <= sampling.maxGapMs);
		const archived = team.summary().archived;
		assert.equal(archived, reads - BOARD_RECORDS);
		await f.session.stopSwarm();
		assert.equal(team.observations.active, false);
		const fresh = await f.session.enableInteractiveSwarm();
		assert.equal(fresh.names().length, 0);
		assert.equal(fresh.observations.latest(), undefined);
		await f.session.stopSwarm();
		return { base, node: process.version, pid: process.pid, calls, reads,
			handoffs, compactions, restores, notices, samples: report.samples, elapsedMs: report.elapsedMs,
			largestGapMs: report.largestGapMs, firstBytes: report.firstBytes, lastBytes: report.lastBytes,
			peakBytes: report.peakBytes, writes: f.sink.writes, archived,
			heapBeforeRelease: process.memoryUsage().heapUsed, checkpoints, rotations };
	} finally {
		clearTimeout(timer);
		// Even an exhausted generator retains its parameters, including the sampling callback.
		steps = undefined;
		firstAccepted = undefined;
		await f.release();
		runtime.getAvailableSnapshot = available;
	}
}

try {
	const report = await run();
	for (let i = 0; i < 4; i++) { await delay(0); globalThis.gc(); }
	for (const ref of retired) assert.ok(!ref.deref(), "Stopped team retained");
	// Separate the session's append-only history from the stopped team's retention.
	const heapWithJournal = journal ? process.memoryUsage().heapUsed : undefined;
	if (journal) {
		const history = new WeakRef(journal);
		journal = undefined;
		for (let i = 0; i < 4; i++) { await delay(0); globalThis.gc(); }
		assert.ok(!history.deref(), "Session journal retained");
	}
	if (failure) throw failure;
	assert.equal(notices, 1);
	console.log("\n" + JSON.stringify({ ...report, heapWithJournal, heapAfterRelease: process.memoryUsage().heapUsed }));
} finally { server.close(); server.closeAllConnections(); }
