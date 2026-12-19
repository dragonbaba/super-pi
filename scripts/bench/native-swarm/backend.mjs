import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { Agent } from "../../../packages/agent/src/agent.ts";
import { SessionExecutionBoundary } from "../../../packages/coding-agent/src/core/execution-boundary.ts";
import { SubagentExecution, SubagentExecutionServer } from "../../../packages/coding-agent/src/core/files/subagent-execution.ts";
import { SubagentScheduler } from "../../../packages/coding-agent/src/core/tasks/scheduler.ts";
import { WorkerLoop } from "./worker.mjs";
import { collect, fixture, flags, longTag } from "./workload.mjs";

// Benchmark only. A task profile, schema validation, protected-path checks and
// delegated dispatch all run in the parent. No worker opens the fixture itself.
export class Host {
	boundary = new SessionExecutionBoundary();
	scheduler = new SubagentScheduler({ maxConcurrent: 4, maxTasks: 16 });
	authorized = 0;
	executed = 0;
	writes = 0;
	denied = 0;
	waiting = Promise.withResolvers();
	approval = Promise.withResolvers();
	entered = Promise.withResolvers();
	constructor(root, writable = false) {
		this.root = root;
		this.scope = { canonicalCwd: root, allowMutation: writable, sharedParentScope: true };
		const tools = (writable ? ["write"] : ["read"]).map(name => ({
			name, label: name, description: "Synthetic fixture only",
			parameters: Type.Object({ path: Type.String(), tag: Type.String() }),
			execute: async (_id, args, signal) => {
				this.executed++;
				assert.equal(args.path, join(root, fixture));
				if (name === "write") {
					this.entered.resolve();
					if (!signal.aborted) await new Promise(resolveAbort => signal.addEventListener("abort", resolveAbort, { once: true }));
					signal.throwIfAborted();
					this.writes++;
					throw Error("stale write");
				}
				const value = args.tag === "large" ? "x".repeat(1024 * 1024) : await readFile(args.path, { signal, encoding: "utf8" });
				return { content: [{ type: "text", text: value }] };
			},
		}));
		this.tools = new Map(tools.map(t => [t.name, t]));
		this.parent = new Agent({ initialState: { tools }, streamFn() { throw Error("No parent inference"); },
			beforeToolCall: async ({ args, parentToolCallId }) => {
				assert.ok(parentToolCallId);
				this.authorized++;
				assert.equal(resolve(args.path), join(root, fixture));
				if (args.tag === "deny") {
					if (this.authorized === this.approvalsAt) this.waiting.resolve();
					await this.approval.promise;
					this.denied++;
					return { block: true, reason: "fixture denial" };
				}
				if (args.tag.length > 128) assert.ok(args.tag === longTag);
			},
		});
	}
	owner(index) {
		const generation = this.boundary.generation;
		return new SubagentExecution(this.parent, this.tools, this.tools, {
			profile: { mode: "host-write", workspace: this.root, cwd: this.root, directories: [],
				writable: this.scope.allowMutation, generation },
			agentDir: this.root, toolCallId: "bench-" + index, tools: [...this.tools.keys()],
			signal: this.boundary.signal, assertCurrent: () => this.boundary.assertCurrent(generation),
		});
	}
}

// WorkerBackend contract. The benchmark control plane permits one in-flight
// operation per owner. Cancellation can always bypass the control queue.
export class WorkerBackend {
	constructor(host, index) {
		this.owner = host.owner(index);
		this.index = index;
	}
	pending = undefined;
	submit(kind, start) {
		assert.ok(!this.pending);
		const run = this.call("submit", kind, start);
		this.pending = run;
		return run.finally(() => { this.pending = undefined; });
	}
	snapshot() { return this.call("snapshot"); }
	async drain() { await this.pending; }
}

export class InProcess extends WorkerBackend {
	async start(fail) {
		if (fail) throw Error("fixture initialization failure");
		const tools = this.owner.descriptors.map(d => ({ ...d, execute: async (_id, args, signal) => {
			signal?.throwIfAborted();
			const cancel = () => this.owner.cancelRequest();
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				const result = await this.owner.execute(d.name, args);
				return { content: result.content, details: result.details, isError: result.isError };
			} finally { signal?.removeEventListener("abort", cancel); }
		} }));
		this.loop = new WorkerLoop(tools, this.index);
	}
	async call(op, ...args) { return this.loop[op](...args); }
	abort() { this.loop?.abort(); }
	async close(trace) {
		const ref = this.loop && new WeakRef(this.loop.agent);
		this.loop?.close();
		this.loop = undefined;
		await this.owner.dispose();
		if (trace) await collect();
		return { retained: trace && ref?.deref() ? 1 : 0 };
	}
}

export class PersistentSubprocess extends WorkerBackend {
	constructor(host, index, meter) {
		super(host, index);
		this.meter = meter;
	}
	onReply = packet => {
		if (typeof packet === "string") return;
		const pending = this.request;
		if (!pending) return; // Failure can race a reply already queued on IPC.
		this.request = undefined;
		if (packet.error) pending.reject(new Error(packet.error));
		else pending.resolve(packet.value);
	};
	fail = reason => {
		if (this.failure) return;
		this.failure = new Error(String(reason));
		this.request?.reject(this.failure);
		this.request = undefined;
		this.terminate();
	};
	terminate = () => {
		const child = this.proc;
		if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGKILL");
	};
	disconnected = () => {
		if (!this.closing) this.fail("worker IPC disconnected");
	};
	async start(fail) {
		const child = this.proc = fork(new URL("./worker.mjs", import.meta.url), [], {
			execArgv: flags, windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
		});
		this.exit = new Promise(resolveExit => child.once("close", (code, signal) => {
			if (this.request) this.fail("worker exited during request");
			resolveExit({ code, signal });
		}));
		child.on("error", this.fail);
		child.on("message", this.onReply);
		child.once("disconnect", this.disconnected);
		this.meter?.join(child.pid);
		this.server = new SubagentExecutionServer(this.owner);
		this.server.attach(child, this.fail);
		assert.equal(await this.call("start", this.index, fail, !!this.meter), child.pid);
	}
	call(op, ...args) {
		if (this.failure) return Promise.reject(this.failure);
		assert.ok(!this.request && this.proc.connected);
		const pending = this.request = Promise.withResolvers();
		this.proc.send({ op, args }, error => { if (error) this.fail(error); });
		return pending.promise;
	}
	abort() { if (!this.failure && this.proc?.connected) this.proc.send({ op: "abort" }); }
	async close(trace) {
		const child = this.proc;
		if (!child) { await this.owner.dispose(); return { retained: 0 }; }
		this.closing = true;
		const timer = setTimeout(this.terminate, 5000).unref();
		try {
			const data = await this.call("close", trace);
			const { code } = await this.exit;
			assert.equal(code, 0);
			return data;
		} finally {
			this.terminate();
			await this.exit;
			clearTimeout(timer);
			child.off("disconnect", this.disconnected);
			child.off("message", this.onReply);
			child.off("error", this.fail);
			if (this.server) await this.server.dispose();
			else await this.owner.dispose(); // Sampling setup may fail before attach.
		}
	}
}

export function team(kind, count, host, meter) {
	const Backend = kind === "A" ? InProcess : PersistentSubprocess;
	return Array.from({ length: count }, (_, i) => new Backend(host, i, meter));
}

export async function shutdown(host, workers, trace = false) {
	for (const w of workers) w.abort();
	host.approval.resolve();
	await Promise.allSettled(workers.map(w => w.drain()));
	const exits = await Promise.allSettled(workers.map(w => w.close(trace)));
	host.scheduler.dispose();
	await host.boundary.dispose();
	for (const exit of exits) {
		if (exit.status === "rejected") throw exit.reason;
		assert.equal(exit.value.retained, 0);
	}
}
