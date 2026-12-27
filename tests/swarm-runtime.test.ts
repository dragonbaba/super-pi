import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { SubprocessWorker, type Member } from "../packages/coding-agent/src/core/swarm/backend.ts";
import type { WorkerGrant } from "../packages/coding-agent/src/core/swarm/host.ts";
import { workerApis } from "../packages/coding-agent/src/core/swarm/protocol.ts";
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
				assert.deepEqual(await worker.submit("post"), { status: "failed", failure: "transient",
					diagnostic: { transport: "sse", maxRetries: 0, httpStatus: 502 } });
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
