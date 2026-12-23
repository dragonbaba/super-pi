import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { SubprocessWorker } from "../../packages/coding-agent/dist/core/swarm/backend.js";
import { READY_MS } from "../../packages/coding-agent/dist/core/swarm/protocol.js";
import { workerRuntime } from "../../packages/coding-agent/dist/core/swarm/worker-runtime.js";
import { createOwnedTaskFixture } from "../../tests/helpers/owned-task-fixture.ts";
import { Host } from "./native-swarm/backend.mjs";
import { windowsMeter } from "./native-swarm/metrics.mjs";
import { fixture, model, quantiles, receipt } from "./native-swarm/workload.mjs";

const turns = 15, modes = ["node", "bun-aot"];
const chunk = "离线验证 abcdef0123456789".repeat(3), answer = chunk.repeat(32);
function frame(delta, finish_reason = null) {
	const usage = finish_reason ? { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } : undefined;
	return "data: " + JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason }], usage }) + "\n\n";
}
const done = "data: [DONE]\n\n";
const result = frame({ content: chunk }).repeat(32) + frame({}, "stop") + done;
function call(index, name, args, turn) {
	return { index, id: name + "-" + turn, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

// Each worker has a distinct model ID on one loopback server. Validate both tool receipts on the wire.
async function respond(req, res, states, path) {
	const chunks = [];
	for await (const data of req) chunks.push(data);
	const bytes = Buffer.concat(chunks);
	const body = JSON.parse(bytes.toString("utf8"));
	const state = states.get(body.model);
	state.bytes += bytes.length;
	const request = ++state.requests, turn = Math.ceil(request / 2);
	const messages = body.messages, last = messages.at(-1);
	res.setHeader("content-type", "text/event-stream");
	if (request % 2) {
		assert.equal(last.role, "user");
		assert.equal(Array.isArray(last.content) ? last.content[0].text : last.content, "task-" + turn);
		const tool_calls = [call(0, "read", { path, tag: "local" }, turn),
			call(1, "board_post", { to: "coordinator", kind: "note", text: "note-" + turn, wait: true }, turn)];
		res.end(frame({ tool_calls }, "tool_calls") + done);
	} else {
		assert.equal(messages.at(-2).tool_call_id, "read-" + turn);
		assert.ok(JSON.stringify(messages.at(-2).content).includes(receipt));
		assert.equal(last.tool_call_id, "board_post-" + turn);
		assert.ok(JSON.stringify(last.content).includes("posted-" + turn));
		res.end(result);
	}
}

function createWorker(host, baseUrl, states, index) {
	const id = "worker-" + index, signal = host.boundary.signal;
	const state = { requests: 0, bytes: 0, auth: 0, usage: 0, notes: 0, lost: 0 };
	states.set(id, state);
	return new SubprocessWorker({
		workerId: id, model: { ...model, baseUrl, id }, signal,
		assertCurrent() { signal.throwIfAborted(); },
		async open() { return host.owner(index); },
		async requestAuth() { state.auth++; return { apiKey: "offline" }; },
		recordUsage(sequence, usage) {
			assert.equal(sequence, ++state.usage);
			assert.equal(usage.input, 7);
			assert.equal(usage.output, 4);
		},
	}, { workerId: id, name: id, capability: "observer", visibility: "shared", thinkingLevel: "off", tools: ["read"], commands: "none" }, {
		board(workerId, action) {
			assert.equal(workerId, id);
			assert.deepEqual(action, { op: "post", post: { to: "coordinator", kind: "note", text: "note-" + ++state.notes } });
			return "posted-" + state.notes;
		},
		lost() { state.lost++; },
	});
}

async function run(root, mode, count, meter) {
	process.env.SP_SWARM_RUNTIME = mode;
	assert.equal(workerRuntime(), mode);
	const host = new Host(root), states = new Map(), path = join(root, fixture);
	let error, memory;
	const server = createServer((req, res) => {
		respond(req, res, states, path).catch(cause => { error ??= cause; res.destroy(); });
	});
	const workers = [];
	const timer = setTimeout(() => { for (const worker of workers) worker.cancel(); }, READY_MS * 2);
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
		for (let i = 0; i < count; i++) workers.push(createWorker(host, baseUrl, states, i));
		const start = performance.now();
		await Promise.all(workers.map(worker => worker.start()));
		const readyMs = performance.now() - start;
		meter?.begin(workers[0].pid);
		let workMs;
		try {
			for (let i = 1; i < count; i++) meter?.join(workers[i].pid);
			const ready = performance.now();
			for (let turn = 1; turn <= turns; turn++) {
				const replies = await Promise.all(workers.map(worker => worker.submit("task-" + turn)));
				if (error) throw error;
				for (const reply of replies) assert.deepEqual(reply, { status: "waiting", text: answer });
			}
			workMs = performance.now() - ready;
		} finally { memory = meter?.end(); }
		if (memory) assert.equal(memory.processes, count);
		assert.equal(host.authorized, count * turns);
		assert.equal(host.executed, count * turns);
		let bytes = 0;
		for (const state of states.values()) {
			bytes += state.bytes;
			assert.deepEqual(state, { requests: turns * 2, bytes: state.bytes, auth: turns * 2, usage: turns * 2, notes: turns, lost: 0 });
		}
		return { readyMs, workMs, bytes, ...(memory && { peakWorkingSetMiB: memory.rss / 1048576,
			peakPrivateMiB: memory.peak / 1048576, endPrivateMiB: memory.current / 1048576 }) };
	} finally {
		clearTimeout(timer);
		const closed = await Promise.allSettled(workers.map(worker => worker.close()));
		server.close();
		server.closeAllConnections();
		host.scheduler.dispose();
		await host.boundary.dispose();
		for (const item of closed) if (item.status === "rejected") throw item.reason;
		assert.ok(workers.every(worker => worker.pid === undefined));
		assert.equal(getEventListeners(host.boundary.signal, "abort").length, 0);
		assert.equal(host.boundary.participantCount, 0);
	}
}

// Keep temporary paths and alternating runtime overrides local to the benchmark thread.
// Both measured backends still launch real child processes through SubprocessWorker.
if (isMainThread) {
	const { TMP, TEMP, TMPDIR, SP_SWARM_RUNTIME } = process.env;
	const owned = createOwnedTaskFixture("bench-swarm-aot-");
	try {
		const root = owned.root;
		writeFileSync(join(root, fixture), receipt, { flag: "wx" });
		const runner = new Worker(new URL(import.meta.url), {
			workerData: root, execArgv: [], env: { ...process.env, TMP: root, TEMP: root, TMPDIR: root },
		});
		let failure;
		runner.once("error", error => { failure = error; });
		const code = await new Promise(resolve => runner.once("exit", resolve));
		if (failure) throw failure;
		assert.equal(code, 0);
	} finally {
		owned.cleanup();
		assert.equal(process.env.TMP, TMP);
		assert.equal(process.env.TEMP, TEMP);
		assert.equal(process.env.TMPDIR, TMPDIR);
		assert.equal(process.env.SP_SWARM_RUNTIME, SP_SWARM_RUNTIME);
	}
} else {
	const meter = process.platform === "win32" && process.arch === "x64" ? await windowsMeter() : undefined;
	// Keep the historical workloads comparable across scheduler configurations.
	for (const count of [1, 4]) {
		const samples = { node: [], "bun-aot": [] };
		const rounds = count === 1 ? 16 : 6;
		for (let round = 0; round < rounds; round++) {
			for (let j = 0; j < modes.length; j++) {
				const mode = modes[(round + j) % modes.length];
				const row = await run(workerData, mode, count, meter);
				samples[mode].push(row);
				assert.equal(row.bytes, samples.node[0].bytes);
			}
		}
		for (const mode of modes) {
			const rows = samples[mode], first = rows[0];
			const stats = {};
			for (const key of Object.keys(first)) if (key !== "bytes") stats[key] = quantiles(rows.map(row => row[key]));
			console.log(JSON.stringify({ mode, count, turns, rounds, first, stats }));
		}
	}
}
