import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { utimesSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { SubprocessWorker, type Member } from "../packages/coding-agent/src/core/swarm/backend.ts";
import type { WorkerGrant } from "../packages/coding-agent/src/core/swarm/host.ts";
import { Pending, SLOW_RESPONSE_MS, workerApis } from "../packages/coding-agent/src/core/swarm/protocol.ts";
import { SwarmTeam } from "../packages/coding-agent/src/core/swarm/team.ts";
import { launchWorker, selectWorkerRuntime, workerBinary, workerRuntime, workerStamp } from "../packages/coding-agent/src/core/swarm/worker-runtime.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

const member: Member = { name: "reader", workerId: "id-reader" as Member["workerId"], visibility: "shared",
	capability: "observer", brief: "read", charter: "review", scope: "file", route: "route", thinkingLevel: "off",
	tools: [], commands: "none", deliverable: "report", stopCondition: "done" };

test("invalid runtime cannot reserve a team slot and explicit Node bypasses AOT", async () => {
	const previous = process.env.SP_SWARM_RUNTIME;
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 });
	try {
		process.env.SP_SWARM_RUNTIME = "./custom-worker";
		const signal = new AbortController().signal;
		const grant = { workerId: member.workerId, signal, model: { api: workerApis[0] } } as WorkerGrant;
		assert.throws(() => team.accept({ members: [member], signal, teamId: "one", generation: 1, bindings: [],
			root: { canonical: "fixture", device: 1n, inode: 1n } }, [grant]), /SP_SWARM_RUNTIME/);
		assert.equal(team.size, 0);
		assert.equal(team.resident, 0);
		process.env.SP_SWARM_RUNTIME = "node";
		assert.equal(workerRuntime(), "node");
	} finally {
		if (previous === undefined) delete process.env.SP_SWARM_RUNTIME;
		else process.env.SP_SWARM_RUNTIME = previous;
		await team.drain();
	}
});

test("automatic selection requires a verified binary matching both files and explicit AOT fails closed", t => {
	const owned = createOwnedTaskFixture("swarm-runtime-");
	t.after(() => owned.cleanup());
	const entry = pathToFileURL(join(owned.root, "worker.js"));
	const binary = join(owned.root, "worker.exe");
	writeFileSync(entry, "fixture");
	const mode = (value?: string) => selectWorkerRuntime(value, entry, binary);
	function unavailable() {
		assert.equal(mode(), "node");
		assert.equal(mode("auto"), "node");
		assert.throws(() => mode("bun-aot"), /build:offline/);
	}
	unavailable();
	writeFileSync(binary, "", { mode: 0o755 });
	assert.throws(() => workerStamp(entry, binary));
	writeFileSync(binary, "fixture");
	utimesSync(entry, 100, 100);
	unavailable();
	writeFileSync(binary + ".ready", workerStamp(entry, binary));
	assert.equal(mode(), "bun-aot");
	assert.equal(mode("auto"), "bun-aot");
	assert.equal(mode("bun-aot"), "bun-aot");
	assert.equal(mode("node"), "node");
	utimesSync(entry, 200, 200);
	unavailable();
	writeFileSync(binary + ".ready", workerStamp(entry, binary));
	assert.equal(mode(), "bun-aot");
	writeFileSync(binary, "partial artifact");
	unavailable();
	utimesSync(binary, 50, 50);
	assert.throws(() => workerStamp(entry, binary));
});

test("the selected executable uses IPC and exits cleanly on stop", { timeout: 15_000 }, async t => {
	const proc = launchWorker();
	const exit = once(proc, "close");
	const kill = () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); };
	t.signal.addEventListener("abort", kill, { once: true });
	try {
		assert.equal(proc.spawnfile, workerRuntime() === "bun-aot" ? workerBinary : process.execPath);
		assert.ok(proc.connected);
		proc.send({ op: "stop" });
		assert.deepEqual(await exit, [0, null]);
	} finally {
		t.signal.removeEventListener("abort", kill);
		kill();
	}
});

for (const scenario of ["slow requests", "socket reset", "ready reset", "ready 503"]) test(scenario + " after a tool keeps the same worker and prior results for explicit resume", { timeout: 20000 }, async t => {
	const ready = scenario.startsWith("ready");
	const owned = createOwnedTaskFixture("swarm-response-");
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 2 });
	const replies = [new Pending<ServerResponse>(), new Pending<ServerResponse>(), new Pending<ServerResponse>()];
	const requests: string[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const data of req) body += data;
		if (requests.length !== 1 || scenario !== "ready 503") res.writeHead(200, { "content-type": "text/event-stream" });
		replies[requests.push(body) - 1].resolve(res);
	});
	t.after(async () => { server.close(); server.closeAllConnections(); await team.drain(); owned.cleanup(); });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const arm = globalThis.setTimeout;
	let warn: (() => void) | undefined;
	t.mock.method(globalThis, "setTimeout", (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
		const timer = arm(callback, ms, ...args);
		if (ms === SLOW_RESPONSE_MS && callback.name === "slowResponse") warn = () => { clearTimeout(timer); callback(); };
		return timer;
	});
	let boots = 0, usage = 0;
	const grant = { workerId: member.workerId, signal: t.signal, maxConcurrent: 1, assertCurrent: () => team.assertLease(member.workerId),
		model: { api: "openai-completions", id: "test-model", provider: "fixture", baseUrl: "http://127.0.0.1:" + address.port,
			input: ["text"], contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
		async open() { boots++; return { profile: { mode: "read-only", cwd: owned.root }, descriptors: [], dispose() {} }; },
		async requestAuth() { return { apiKey: "offline-fixture" }; }, recordUsage() { usage++; },
	} as unknown as WorkerGrant;
	function frame(delta: object, finish: string | null): string {
		return "data: " + JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";
	}
	const done = "data: [DONE]\n\n";
	team.accept({ members: [member], signal: t.signal, teamId: "session", generation: 1, bindings: [],
		root: { canonical: owned.root, device: 1n, inode: 1n } }, [grant]);
	const first = await replies[0].promise;
	assert.ok(warn);
	warn();
	const old = team.status("reader").response!;
	assert.equal(old.phase, "awaiting");
	assert.ok(old.requestId);
	assert.equal(team.activity.slow, 1);
	first.end(frame({ tool_calls: [{ index: 0, id: "completed-1", type: "function",
		function: { name: "board_post", arguments: JSON.stringify({ to: "coordinator", kind: "note", text: "sent once", wait: ready }) } }] }, "tool_calls") + done);
	const second = await replies[1].promise;
	assert.equal(usage, 1);
	assert.equal(team.activity.slow, 0);
	assert.equal(team.wake.hasPending, false);
	assert.throws(() => team.stopRequest("reader", old.requestId!), /No matching/);
	let staleId = old.requestId;
	if (ready) {
		if (scenario === "ready 503") second.writeHead(503).end("unavailable");
		else second.socket!.resetAndDestroy();
	} else {
		warn();
		const resumed = team.status("reader").response!.requestId!;
		assert.notEqual(resumed, old.requestId);
		second.write(frame({ content: "incomplete-text" }, null));
		while (team.status("reader").response?.phase !== "streaming") await delay(5, undefined, { signal: t.signal });
		assert.equal(team.activity.slow, 0);
		assert.equal(team.wake.hasPending, false);
		warn();
		const stalled = team.status("reader").response!;
		assert.equal(stalled.phase, "stalled");
		staleId = stalled.requestId!;
		assert.equal(team.activity.rows.get(member.workerId)?.stalled, true);
		assert.throws(() => team.stopRequest("reader", resumed), /No matching/);
		if (scenario === "socket reset") second.socket!.resetAndDestroy();
		else {
			team.stopRequest("reader", staleId);
			team.stopRequest("reader", staleId);
			assert.equal(team.status("reader").response?.phase, "stopping");
		}
	}
	await team.waitForIdle();
	const handoff = team.status("reader");
	assert.equal(handoff.state, "waiting", JSON.stringify(handoff));
	if (scenario !== "slow requests") {
		assert.match(handoff.issue!, scenario === "ready 503" ? /HTTP 503/ : /ECONNRESET|UND_ERR_SOCKET|EPIPE/);
		assert.equal(handoff.diagnostic?.phase, ready ? "after-ready-note" : "after-tools");
		assert.deepEqual(team.inspect("reader").diagnostic, handoff.diagnostic);
		if (ready) assert.match(handoff.issue!, /note delivered/i);
		assert.equal(handoff.failure, "transient");
		assert.equal(team.summary().failed, 0);
	}
	assert.equal(handoff.reason, "blocked");
	assert.equal(handoff.response, undefined);
	assert.equal(team.activity.slow, 0);
	assert.equal(requests.length, 2);
	team.decide("resume", "reader", handoff.blockerId!, "Continue from completed work");
	const third = await replies[2].promise;
	assert.equal(team.status("reader").diagnostic, undefined);
	assert.equal(team.status("reader").issue, undefined);
	assert.throws(() => team.stopRequest("reader", staleId), /No matching/);
	assert.match(requests[2], /completed-1/);
	assert.doesNotMatch(requests[2], /incomplete-text/);
	third.end(frame({ content: "done" }, "stop") + done);
	await team.waitForIdle();
	assert.equal(boots, 1);
	assert.equal(team.status("reader").state, "completed");
	assert.equal(team.activity.slow, 0);
	assert.equal(requests.length, 3);
	assert.equal(JSON.parse(team.read()).messages.filter((m: { text: string }) => m.text === "sent once").length, 1);
});

test("all adapters boot, a failed follow-up never replays a post, and cancellation drains the next worker",
	{ timeout: 45_000 }, async t => {
	const owned = createOwnedTaskFixture("swarm-transport-");
	let requests = 0, posts = 0, disposed = 0, lost = 0, auth = 0;
	const server = createServer((req, res) => {
		req.resume();
		if (++requests === 1) {
			const call = { index: 0, id: "once", type: "function", function: { name: "board_post",
				arguments: JSON.stringify({ to: "coordinator", kind: "note", text: "一次" }) } };
			const data = { id: "fixture", choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] };
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n");
		} else if (requests === 2) {
			res.writeHead(502).end("private error");
		}
	});
	t.after(() => { server.close(); server.closeAllConnections(); owned.cleanup(); });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const baseUrl = "http://127.0.0.1:" + address.port;
	const signal = t.signal;
	const listeners = getEventListeners(signal, "abort").length;
	for (const [index, api] of [...workerApis, workerApis[0]].entries()) {
		const grant = { workerId: member.workerId, signal, assertCurrent() {},
			model: { api, id: "fixture", provider: "fixture", baseUrl, input: ["text"], contextWindow: 128000, maxTokens: 1024,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			async open() { return { profile: { mode: "host-write", cwd: owned.root }, descriptors: [], dispose() { disposed++; } }; },
			async requestAuth() { auth++; return { apiKey: "offline-fixture" }; }, recordUsage() {},
		} as unknown as WorkerGrant;
		const worker = new SubprocessWorker(grant, member, {
			board(_id, action) {
				assert.equal(action.op, "post");
				assert.equal(action.post.text, "一次");
				posts++;
				return "ok";
			},
			lost() { lost++; },
		});
		try {
			await worker.start();
			assert.ok(worker.pid);
			if (index === 0) {
				assert.deepEqual(await worker.submit("post"), { status: "failed", failure: "transient", resumable: true,
					diagnostic: { transport: "sse", maxRetries: 0, httpStatus: 502, phase: "after-tools" } });
				assert.equal(requests, 2);
			} else if (index === workerApis.length) {
				const incoming = once(server, "request", { signal });
				const stopped = assert.rejects(worker.submit("cancel"), /disconnected or stopped/);
				await Promise.race([incoming, stopped]);
				worker.cancel();
				await stopped;
			}
		} finally {
			await worker.close();
			assert.equal(worker.pid, undefined);
			assert.equal(disposed, index + 1);
			assert.equal(getEventListeners(signal, "abort").length, listeners);
		}
	}
	assert.deepEqual({ posts, requests, auth, lost }, { posts: 1, requests: 3, auth: 3, lost: 0 });
});
