import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { SubprocessWorker } from "../../packages/coding-agent/dist/core/swarm/backend.js";
import { createOwnedTaskFixture } from "../../tests/helpers/owned-task-fixture.ts";
import { Host } from "./native-swarm/backend.mjs";
import { highResolution, windowsMeter } from "./native-swarm/metrics.mjs";
import { answer, collect, Feed, fixture, model, now, receipt, rounds } from "./native-swarm/workload.mjs";

const owned = createOwnedTaskFixture("swarm-r1-");
let reads = 0, answers = 0;
const route = { ...model };
const server = createServer(async (req, res) => {
	let text = "";
	for await (const chunk of req) text += chunk;
	const last = JSON.parse(text).messages.at(-1);
	const follow = last.role === "tool";
	if (follow) {
		assert.ok(last.content.includes(receipt));
		answers++;
	}
	const response = follow ? answer() : new Feed("read_" + ++reads, "read", 0).response();
	res.writeHead(200, { "content-type": "text/event-stream" });
	for await (const bytes of response.body) res.write(bytes);
	res.end();
});

// Sampled runs only. Handles are short lived and opened only for our live children.
async function windowsCpu() {
	const { default: koffi } = await import("koffi");
	const kernel = koffi.load("kernel32.dll");
	const open = kernel.func("void * __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)");
	const times = kernel.func("int __stdcall GetProcessTimes(void *h, void *start, void *end, void *kernel, void *user)");
	const close = kernel.func("int __stdcall CloseHandle(void *h)");
	const created = Buffer.alloc(8), ended = Buffer.alloc(8), system = Buffer.alloc(8), user = Buffer.alloc(8);
	return pid => {
		const handle = open(0x1000, 0, pid);
		if (!handle) throw Error("Worker CPU unavailable");
		try {
			if (!times(handle, created, ended, system, user)) throw Error("Worker times unavailable");
			return Number(system.readBigUInt64LE() + user.readBigUInt64LE()) / 10_000;
		} finally { close(handle); }
	};
}

async function run(n, meter, cpu) {
	await collect();
	let auth = 0, usages = 0, losses = 0;
	const host = new Host(owned.root);
	const events = { spawned(pid) { meter?.join(pid); }, lost() { losses++; }, board() { throw Error("unexpected board"); } };
	const workers = [];
	for (let i = 0; i < n; i++) {
		const grant = { workerId: "r1-" + i, signal: host.boundary.signal, model: route,
			async open() { return host.owner(i); },
			assertCurrent() { host.boundary.assertCurrent(); },
			async requestAuth() { auth++; return { apiKey: "offline" }; },
			recordUsage() { usages++; },
		};
		workers.push(new SubprocessWorker(grant, { name: grant.workerId, visibility: "blind",
			thinkingLevel: "off", charter: "review", scope: fixture, deliverable: "receipt", stopCondition: "done" }, events));
	}
	let memory, ready, totalCpuMs, first = Infinity, tool = Infinity, reply = Infinity, all = 0;
	const read = host.tools.get("read"), execute = read.execute;
	read.execute = async (...args) => {
		const result = await execute(...args);
		tool = Math.min(tool, now() - start);
		return result;
	};
	const baseline = meter?.begin(), parent = cpu && process.cpuUsage(), start = now();
	try {
		try {
			await Promise.all(workers.map(async worker => {
				await worker.start();
				const ms = now() - start;
				first = Math.min(first, ms);
				all = Math.max(all, ms);
				const result = await worker.submit("inspect");
				assert.deepEqual(result, { status: "done", text: "complete" });
				reply = Math.min(reply, now() - start);
			}));
			ready = now() - start;
		} finally { memory = meter?.end(); }
		if (meter) {
			assert.equal(memory.processes, n + 1);
			const delta = process.cpuUsage(parent);
			totalCpuMs = (delta.user + delta.system) / 1000;
			for (const worker of workers) totalCpuMs += cpu(worker.pid);
		}
		assert.ok(Number.isFinite(tool) && tool <= reply);
		assert.equal(host.authorized, n);
		assert.equal(host.executed, n);
		assert.equal(auth, 2 * n);
		assert.equal(usages, 2 * n);
		const pids = workers.map(worker => worker.pid);
		assert.equal(new Set(pids).size, n);
		for (const result of await Promise.all(workers.map(worker => worker.submit("again"))))
			assert.deepEqual(result, { status: "done", text: "complete" });
		assert.deepEqual(workers.map(worker => worker.pid), pids);
		assert.equal(host.executed, 2 * n);
		assert.equal(auth, 4 * n);
		assert.equal(usages, 4 * n);
		assert.equal(losses, 0);
		return { n, first, all, tool, reply, round: ready, auth, usages, baseline, memory, totalCpuMs };
	} finally {
		await Promise.all(workers.map(worker => worker.close()));
		await host.boundary.dispose();
	}
}

const release = await highResolution();
try {
	await writeFile(join(owned.root, fixture), receipt);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	route.baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
	const meter = process.platform === "win32" && process.arch === "x64" ? await windowsMeter() : undefined;
	const cpu = meter && await windowsCpu();
	const output = [];
	for (let i = 0; i < rounds; i++) {
		for (const n of i % 2 ? [4, 1] : [1, 4]) {
			output.push(await run(n));
			if (meter) output.push(await run(n, meter, cpu));
		}
	}
	assert.equal(reads, answers);
	assert.equal(reads, rounds * 5 * (meter ? 4 : 2));
	console.log(JSON.stringify({ reads, answers, node: process.version, output }));
} finally {
	server.close();
	server.closeAllConnections();
	release();
	owned.cleanup();
}
