import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Session as InspectorSession } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import { CLI_EXTENSION_HOST_POLICY } from "../packages/coding-agent/src/core/extension-host-policy.ts";
import type { ModelRegistry } from "../packages/coding-agent/src/core/model-registry.ts";
import { createEventBus } from "../packages/coding-agent/src/core/event-bus.ts";
import {
	createExtensionRuntime,
	ExtensionHookTimeoutError,
	ExtensionRunner,
	loadExtensionFromFactory,
} from "../packages/coding-agent/src/core/extensions/index.ts";
import { emitProjectTrustEvent } from "../packages/coding-agent/src/core/extensions/runner.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { ProjectTrustStore } from "../packages/coding-agent/src/core/trust-manager.ts";
import { createMainProjectTrustResolver } from "../packages/coding-agent/src/main.ts";
import { FakeScheduler } from "./helpers/runtime-instrumentation.ts";

const cwd = "D:/workspace";

async function createRunner(
	factory: Parameters<typeof loadExtensionFromFactory>[0],
	options: ConstructorParameters<typeof ExtensionRunner>[5] = {},
) {
	const runtime = createExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, cwd, createEventBus(), runtime);
	return new ExtensionRunner(
		[extension],
		runtime,
		cwd,
		SessionManager.inMemory(cwd),
		{} as ModelRegistry,
		options,
	);
}

test("legacy on handlers remain serial and awaited by default", async () => {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const calls: string[] = [];
	const runner = await createRunner((pi) => {
		pi.on("message_update", async () => {
			calls.push("first-start");
			await gate;
			calls.push("first-end");
		});
		pi.on("message_update", async () => {
			calls.push("second");
		});
	});

	const emitted = runner.emit({
		type: "message_update",
		message: { role: "assistant", content: [] },
		assistantMessageEvent: { type: "text_delta", delta: "x" },
	} as never);
	await Promise.resolve();
	assert.deepEqual(calls, ["first-start"]);
	release();
	await emitted;
	assert.deepEqual(calls, ["first-start", "first-end", "second"]);
});

test("transform timeout can fail open while preserving handler order", async () => {
	const scheduler = new FakeScheduler();
	const calls: string[] = [];
	const runner = await createRunner(
		(pi) => {
			pi.on("message_end", async () => {
				calls.push("timed-out");
				await new Promise(() => {});
			});
			pi.on("message_end", (event) => {
				calls.push("replacement");
				return { message: { ...event.message, content: [{ type: "text", text: "replacement" }] } };
			});
		},
		{
			scheduler,
			hookTimeouts: { transform: { timeoutMs: 100, onTimeout: "fail-open" } },
		},
	);

	const resultPromise = runner.emitMessageEnd({
		type: "message_end",
		message: { role: "assistant", content: [] },
	} as never);
	scheduler.advanceBy(100);
	const result = await resultPromise;

	assert.deepEqual(calls, ["timed-out", "replacement"]);
	const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
	assert.equal(content?.[0]?.type, "text");
	assert.equal(content?.[0]?.text, "replacement");
	assert.equal(runner.hookDeliveryStats.timeouts, 1);
});

test("configured safety hook timeout is fail-closed", async () => {
	const scheduler = new FakeScheduler();
	const runner = await createRunner(
		(pi) => {
			pi.on("tool_call", async () => await new Promise(() => {}));
		},
		{ scheduler, hookTimeouts: { safety: { timeoutMs: 100 } } },
	);

	const resultPromise = runner.emitToolCall({
		type: "tool_call",
		toolName: "read",
		toolCallId: "tool-1",
		input: {},
	});
	scheduler.advanceBy(100);
	await assert.rejects(resultPromise, ExtensionHookTimeoutError);
	assert.equal(runner.hookDeliveryStats.timeouts, 1);
});

test("manual quit confirmation waits for the user beyond the safety hook deadline", async () => {
	const scheduler = new FakeScheduler();
	let answer!: (result: { cancel: boolean }) => void;
	const selection = new Promise<{ cancel: boolean }>(resolve => { answer = resolve; });
	const runner = await createRunner(pi => {
		pi.on("session_before_shutdown", () => selection);
	}, { scheduler, hookTimeouts: CLI_EXTENSION_HOST_POLICY.hookTimeouts });
	const pending = runner.emit({ type: "session_before_shutdown", signal: new AbortController().signal });
	scheduler.advanceBy(60_000);
	await Promise.resolve();
	assert.equal(runner.hookDeliveryStats.timeouts, 0);
	answer({ cancel: true });
	assert.deepEqual(await pending, { cancel: true });
});

test("native compaction execution outlives the CLI veto deadline and remains owned until settlement", async () => {
	const scheduler = new FakeScheduler();
	let release!: () => void, settled = false, drained = false;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const result = { compaction: { summary: "native summary", firstKeptEntryId: "kept", tokensBefore: 100 } };
	const runner = await createRunner(pi => {
		assert.ok(pi.registerCompactionStrategy);
		pi.registerCompactionStrategy({ id: "slow-native", prepare: () => async () => { await gate; return result; } });
	}, { ...CLI_EXTENSION_HOST_POLICY, scheduler });
	const pending = runner.emit({ type: "session_before_compact", signal: new AbortController().signal } as never)
		.then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
	try {
		await tick(); scheduler.advanceBy(60_000); await tick();
		assert.equal(settled, false, "the strategy is the compaction operation, not a bounded veto hook");
		assert.equal(runner.hookDeliveryStats.timeouts, 0);
		const drain = runner.drainExecution().then(() => { drained = true; });
		await tick(); assert.equal(drained, false, "drain must join the real operation");
		release(); assert.deepEqual(await pending, { value: result }); await drain;
		assert.equal(scheduler.pendingTasks, 0);
	} finally { release(); await pending; await runner.drainExecution(); }
});

test("legacy compact veto keeps its CLI fail-closed deadline before native strategy execution", async () => {
	const scheduler = new FakeScheduler(); let release!: () => void, executions = 0;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const runner = await createRunner(pi => {
		pi.on("session_before_compact", async () => { await gate; });
		assert.ok(pi.registerCompactionStrategy);
		pi.registerCompactionStrategy({ id: "never-selected", prepare: () => () => { executions++; return undefined; } });
	}, { ...CLI_EXTENSION_HOST_POLICY, scheduler });
	const pending = runner.emit({ type: "session_before_compact", signal: new AbortController().signal } as never);
	const rejected = assert.rejects(pending, ExtensionHookTimeoutError);
	try {
		scheduler.advanceBy(30_000); await rejected;
		assert.equal(executions, 0); assert.equal(runner.hookDeliveryStats.timeouts, 1);
	} finally { release(); await rejected; await runner.drainExecution(); }
});

test("cancelled native compaction rejects a late result while drain waits for actual settlement", async () => {
	const scheduler = new FakeScheduler(), controller = new AbortController();
	let release!: () => void, drained = false;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const runner = await createRunner(pi => {
		assert.ok(pi.registerCompactionStrategy);
		pi.registerCompactionStrategy({ id: "cancel-native", prepare: () => async () => {
			await gate; return { compaction: { summary: "late", firstKeptEntryId: "kept", tokensBefore: 100 } };
		} });
	}, { ...CLI_EXTENSION_HOST_POLICY, scheduler });
	const pending = runner.emit({ type: "session_before_compact", signal: controller.signal } as never);
	const rejected = assert.rejects(pending, /abort/i);
	try {
		await tick(); controller.abort();
		const drain = runner.drainExecution().then(() => { drained = true; });
		await tick(); assert.equal(drained, false);
		release(); await rejected; await drain;
		assert.equal(runner.hookDeliveryStats.timeouts, 0);
	} finally { release(); await rejected; await runner.drainExecution(); }
});

test("a fail-closed tool_execution_end timeout still reaches later handlers and reports the first timeout", async () => {
	const scheduler = new FakeScheduler();
	const calls: string[] = [];
	const runner = await createRunner(
		(pi) => {
			pi.on("tool_execution_end", async () => { calls.push("first"); await new Promise(() => {}); });
			pi.on("tool_execution_end", () => { calls.push("cleanup"); });
			pi.on("tool_execution_end", async () => { calls.push("third"); await new Promise(() => {}); });
			pi.on("turn_end", async () => { calls.push("turn"); await new Promise(() => {}); });
			pi.on("turn_end", () => { calls.push("turn-later"); });
		},
		{ scheduler, hookTimeouts: { lifecycle: { timeoutMs: 100, onTimeout: "fail-closed" } } },
	);

	const ended = runner.emit({ type: "tool_execution_end", toolCallId: "tool-1", toolName: "read", result: {}, isError: false });
	scheduler.advanceBy(100);
	await new Promise(setImmediate);
	scheduler.advanceBy(100);
	await assert.rejects(ended, ExtensionHookTimeoutError);
	assert.deepEqual(calls, ["first", "cleanup", "third"]);
	assert.equal(runner.hookDeliveryStats.timeouts, 2);

	// Other lifecycle events keep stopping at the first fail-closed timeout.
	const turn = runner.emit({ type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] } as never);
	scheduler.advanceBy(100);
	await assert.rejects(turn, ExtensionHookTimeoutError);
	assert.deepEqual(calls.slice(3), ["turn"]);
});

for (const method of ["select", "input", "confirm"] as const) test(`project_trust suspends its machine deadline during human ${method}`, async () => {
    const runtime = createExtensionRuntime(), scheduler = new FakeScheduler();
    let answer!: (value: any) => void;
    const show = () => new Promise<any>(resolve => { answer = resolve; });
    const extension = await loadExtensionFromFactory(pi => {
        pi.on("project_trust", async (_event, ctx) => {
            if (method === "select") await ctx.ui.select("Trust?", ["yes", "no"]);
            else if (method === "input") await ctx.ui.input("Trust?");
            else await ctx.ui.confirm("Trust?", "Allow project resources");
            return { trusted: "yes" };
        });
    }, cwd, createEventBus(), runtime);
    let settled = false;
    const pending = emitProjectTrustEvent({ extensions: [extension], errors: [], runtime }, { type: "project_trust", cwd },
        { cwd, mode: "tui", hasUI: true, ui: { select: show, input: show, confirm: show, notify() {} } },
        { scheduler, hookTimeouts: { safety: { timeoutMs: 100 } } }).finally(() => { settled = true; });
    scheduler.advanceBy(24 * 60 * 60 * 1000); await tick();
    assert.equal(settled, false, "machine work deadlines must not decide a human trust prompt");
    answer(method === "confirm" ? true : "yes");
    const outcome = await pending;
    assert.equal(outcome.result?.trusted, "yes"); assert.deepEqual(outcome.errors, []);
    assert.equal(scheduler.highWaterMark.current, 0);
});

test("project_trust resumes its remaining machine deadline after a human answer", async () => {
    const runtime = createExtensionRuntime(), scheduler = new FakeScheduler();
    let answer!: () => void, shown!: () => void;
    const visible = new Promise<void>(resolve => { shown = resolve; });
    const extension = await loadExtensionFromFactory(pi => {
        pi.on("project_trust", async (_event, ctx) => {
            scheduler.advanceBy(20);
            await ctx.ui.confirm("Trust?", "Allow project resources");
            await new Promise(() => {});
            return { trusted: "yes" };
        });
    }, cwd, createEventBus(), runtime);
    let settled = false;
    const pending = emitProjectTrustEvent({ extensions: [extension], errors: [], runtime }, { type: "project_trust", cwd },
        { cwd, mode: "tui", hasUI: true, ui: { confirm: () => { shown(); return new Promise<boolean>(resolve => { answer = () => resolve(true); }); } } } as never,
        { scheduler, hookTimeouts: { safety: { timeoutMs: 100 } } }).finally(() => { settled = true; });
    await visible; scheduler.advanceBy(24 * 60 * 60 * 1000); answer(); await tick();
    scheduler.advanceBy(79); await tick(); assert.equal(settled, false);
    scheduler.advanceBy(1);
    const outcome = await pending;
    assert.equal(outcome.result?.trusted, "no"); assert.match(outcome.errors[0]?.error ?? "", /timed out after 100ms/);
    assert.equal(scheduler.highWaterMark.current, 0);
});

test("project_trust uses the safety timeout, fails closed, and ignores a late allow result", async () => {
	const scheduler = new FakeScheduler();
	let releaseLate = () => {};
	const late = new Promise<void>((resolve) => { releaseLate = resolve; });
	let fallbackCalls = 0, dialogCalls = 0;
	const runtime = createExtensionRuntime();
	const extension = await loadExtensionFromFactory((pi) => {
		pi.on("project_trust", async (_event, ctx) => {
			await late;
			await ctx.ui.confirm("Trust?", "Allow project resources");
			return { trusted: "yes" };
		});
		pi.on("project_trust", () => {
			fallbackCalls++;
			return { trusted: "yes" };
		});
	}, cwd, createEventBus(), runtime);
	const context = { cwd, mode: "tui", hasUI: true, ui: { confirm: async () => { dialogCalls++; return true; } } } as never;
	const resultPromise = emitProjectTrustEvent(
		{ extensions: [extension], errors: [], runtime },
		{ type: "project_trust", cwd },
		context,
		{ scheduler, hookTimeouts: { safety: { timeoutMs: 100 } } },
	);

	scheduler.advanceBy(100);
	const outcome = await resultPromise;
	assert.equal(outcome.result?.trusted, "no");
	assert.equal(outcome.errors.length, 1);
	assert.match(outcome.errors[0]?.error ?? "", /timed out after 100ms/);
	assert.equal(fallbackCalls, 0);
	releaseLate();
	await Promise.resolve();
	await Promise.resolve();
	assert.equal(outcome.result?.trusted, "no");
	assert.equal(dialogCalls, 0, "expired machine work cannot open a late approval dialog");
	const next = await emitProjectTrustEvent({ extensions: [extension], errors: [], runtime },
		{ type: "project_trust", cwd }, context, { scheduler, hookTimeouts: { safety: { timeoutMs: 100 } } });
	assert.equal(next.result?.trusted, "yes"); assert.equal(dialogCalls, 1);
	assert.equal(scheduler.highWaterMark.current, 0);
});

test("main runtime project trust callback applies the shared CLI safety timeout", async () => {
	const root = mkdtempSync(join(tmpdir(), "super-pi-main-trust-timeout-"));
	try {
		const projectCwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(join(projectCwd, ".sp", "extensions"), { recursive: true });
		const scheduler = new FakeScheduler();
		const runtime = createExtensionRuntime();
		const extension = await loadExtensionFromFactory((pi) => {
			pi.on("project_trust", async () => await new Promise(() => {}));
		}, projectCwd, createEventBus(), runtime);
		const diagnostics: string[] = [];
		let resolved: boolean | undefined;
		const extensionRunnerOptions = { ...CLI_EXTENSION_HOST_POLICY, scheduler };
		const resolveProjectTrust = createMainProjectTrustResolver({
			cwd: projectCwd,
			trustStore: new ProjectTrustStore(agentDir),
			defaultProjectTrust: "ask",
			projectTrustContext: { cwd: projectCwd, mode: "print", hasUI: false, ui: {} } as never,
			extensionRunnerOptions,
			onExtensionError: (message) => diagnostics.push(message),
			onResolved: (trusted) => { resolved = trusted; },
		});

		const resultPromise = resolveProjectTrust({ extensionsResult: { extensions: [extension], errors: [], runtime } });
		scheduler.advanceBy(CLI_EXTENSION_HOST_POLICY.hookTimeouts.safety.timeoutMs);
		const trusted = await resultPromise;

		assert.equal(trusted, false);
		assert.equal(resolved, false);
		assert.equal(scheduler.pendingTasks, 0);
		assert.equal(diagnostics.length, 1);
		assert.match(diagnostics[0] ?? "", /project_trust error:.*timed out after 30000ms/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a late transform result is ignored after a fail-open timeout and transition waits for actual cleanup", async t => {
	const profiler = new InspectorSession(); profiler.connect(); t.after(() => profiler.disconnect());
	const refs: WeakRef<object>[] = [];
	await profiler.post("HeapProfiler.startSampling", { samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	async function exercise() {
	const scheduler = new FakeScheduler();
	let releaseLate = () => {};
	const late = new Promise<void>((resolve) => { releaseLate = resolve; });
	const runner = await createRunner(
		(pi) => {
			pi.on("message_end", async (event, ctx) => {
				refs.push(new WeakRef(ctx));
				await late;
				return { message: { ...event.message, content: [{ type: "text", text: "late" }] } };
			});
			pi.on("message_end", (event) => ({
				message: { ...event.message, content: [{ type: "text", text: "accepted" }] },
			}));
		},
		{ scheduler, hookTimeouts: { transform: { timeoutMs: 100, onTimeout: "fail-open" } } },
	);
	const resultPromise = runner.emitMessageEnd({
		type: "message_end",
		message: { role: "assistant", content: [] },
	} as never);
	scheduler.advanceBy(100);
	const result = await resultPromise as { content: Array<{ type: string; text: string }> };
	assert.equal(result.content[0]?.text, "accepted");
	const owned = runner as unknown as { runtime: ReturnType<typeof createExtensionRuntime>; actualHooks: number; hooksIdle?: Promise<void>; finishHooks?: () => void };
	const boundary = owned.runtime.executionBoundary;
	let published = false;
	const transition = boundary.transition(() => { published = true; });
	try {
		await tick(); assert.equal(published, false); assert.equal(owned.actualHooks, 1);
	} finally { releaseLate(); await transition; }
	assert.equal(result.content[0]?.text, "accepted"); assert.equal(published, true);
	assert.equal(owned.actualHooks, 0); assert.equal(owned.hooksIdle, undefined); assert.equal(owned.finishHooks, undefined);
	refs.push(new WeakRef(runner), new WeakRef(owned.runtime), new WeakRef(boundary));
	await boundary.dispose();
	}
	await exercise();
	const { profile } = await profiler.post("HeapProfiler.stopSampling");
	let sampled = 0; const nodes = [profile.head]; while (nodes.length) { const node = nodes.pop()!; sampled += node.selfSize; for (const child of node.children) nodes.push(child); }
	for (let i = 0; i < 3; i++) { await tick(); await profiler.post("HeapProfiler.collectGarbage"); }
	assert.equal(refs.filter(ref => ref.deref()).length, 0); assert.ok(sampled < 4 * 1024 * 1024);
	t.diagnostic(JSON.stringify({ actualHooks: 2, timeout: 1, pendingHooks: 0, releasedReferences: refs.length, sampledBytes: sampled }));
});

test("hook timeout configuration rejects non-finite and negative durations", async () => {
	for (const timeoutMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
		await assert.rejects(
			createRunner(() => {}, { hookTimeouts: { safety: { timeoutMs } } }),
			RangeError,
		);
	}
});

test("AgentSession routes high-frequency display events through subscribeObserver", async () => {
	const source = await import("node:fs/promises").then((fs) =>
		fs.readFile(new URL("../packages/coding-agent/src/core/agent-session.ts", import.meta.url), "utf8"),
	);
	assert.match(source, /agent\.subscribeObserver\(this\._handleAgentObserverEvent/);
	assert.match(source, /_extensionObserverDelivery\.publishLatest\(key, event\)/);
	assert.match(source, /_extensionObserverDelivery\.flushAllLatest\(\)/);
	assert.match(source, /this\._emit\(event\);[\s\S]*_extensionObserverDelivery\.publishLatest/);
	assert.match(source, /hasObservers\(event\.type\)/);
	assert.doesNotMatch(source, /agent\.subscribe\(this\._handleAgentEvent\);/);
});

test("tool call selections reject malformed dialog kinds and preserve explicit questions", async () => {
	const kinds: unknown[] = [];
	const runner = await createRunner(pi => {
		pi.on("tool_call", async (_event, ctx) => {
			for (const kind of [undefined, "", "custom", "question", "permission"]) {
				await ctx.ui.select("Operation", ["allow", "deny"], { kind: kind as never });
			}
		});
	});
	runner.setUIContext({ ...runner.getUIContext(), select: async (_title, _values, opts) => {
		kinds.push(opts?.kind);
		return "deny";
	} }, "tui");
	await runner.emitToolCall({ type: "tool_call", toolName: "read", toolCallId: "one", input: {} });
	assert.deepEqual(kinds, ["permission", "permission", "permission", "question", "permission"]);
});
