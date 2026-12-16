import assert from "node:assert/strict";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { AssistantMessageEventStream } from "../../packages/ai/src/utils/event-stream.ts";
import type { AgentSession } from "../../packages/coding-agent/src/core/agent-session.ts";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.ts";
import { setTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { alphaSession } from "../../tests/helpers/alpha-session.ts";
import { alphaMessage, finalStream } from "../../tests/helpers/alpha-stream.ts";
import { benchmarkInputsModified, currentCommit, readIntegerOption } from "./benchmark.ts";

assert.ok(globalThis.gc && process.env.ALPHA_SANITIZED_HEAP_FIXTURE === "1", "run scripts/alpha-bench.mjs retention");
const cycles = readIntegerOption("--cycles", 10);
const items = readIntegerOption("--items", 1000);
assert.ok(cycles <= 100, "retain at most 100 cycles of stage samples");
const start = process.cpuUsage();
let peak = 0;
const stages: number[][] = [];
const results = { cancellations: 0, completions: 0, reloads: 0, weak: 0, highWater: 0 };

function sample(): void { peak = Math.max(peak, process.memoryUsage().heapUsed); }
async function collect(): Promise<number> {
	sample();
	for (let i = 0; i < 4; i++) { await tick(); globalThis.gc!(); }
	return process.memoryUsage().heapUsed;
}
function released(refs: WeakRef<object>[], phase: string) {
	for (let i = 0; i < refs.length; i++) assert.equal(refs[i]!.deref() === undefined, true, phase + " owner " + i);
	results.weak += refs.length;
}
async function history(manager: SessionManager) {
	for (let i = 0; i < items; i++) {
		manager.appendMessage(alphaMessage([
			{ type: "thinking", thinking: "思考，看看【边界】。" + i },
			{ type: "text", text: "## 记录 " + i + "\n\n- **屏幕**、分支与中文。\n- `alpha` " + i },
		]));
	}
}

async function cancelAndRecover(session: AgentSession, f: Fixture, stage: number[]) {
	const ready = Promise.withResolvers<void>();
	let calls = 0;
	session.agent.streamFunction = (_model, _request, options) => {
		calls++;
		if (calls === 2) return finalStream(alphaMessage([{ type: "text", text: "next request completed" }]));
		assert.equal(calls, 1);
		const stream = new AssistantMessageEventStream();
		const text = "增长中的回答，中文标点。".repeat(2500);
		const partial = alphaMessage([{ type: "text", text }]);
		stream.push({ type: "start", partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
		options!.signal!.addEventListener("abort", () => {
			partial.stopReason = "aborted";
			stream.push({ type: "error", reason: "aborted", error: partial });
		}, { once: true });
		ready.resolve();
		return stream;
	};
	const pending = session.prompt("fixture cancellation");
	await Promise.race([ready.promise, pending.then(() => assert.fail("stream did not start"))]);
	const deadline = performance.now() + 5000;
	while (!f.internal.streamingMessage?.content[0]?.text && performance.now() < deadline) await tick();
	assert.equal(f.internal.streamingMessage?.content[0]?.text?.length, "增长中的回答，中文标点。".length * 2500);
	const loader = new WeakRef(f.internal.activeStatusIndicator);
	await flush(f);
	await session.abort();
	await pending;
	const aborted = session.messages.at(-1);
	assert.ok(aborted?.role === "assistant" && aborted.stopReason === "aborted");
	await flush(f);
	assert.equal(f.internal.streamingMessage, undefined);
	assert.equal(f.internal.activeStatusIndicator, undefined);
	stage.push(await collect());
	released([loader], "abort");
	results.cancellations++;
	await session.prompt("fixture recovery");
	const final = session.messages.at(-1);
	assert.ok(final?.role === "assistant" && final.stopReason === "stop");
	assert.equal(calls, 2);
	assert.deepEqual(final.content, [{ type: "text", text: "next request completed" }]);
	results.completions++;
}

type Fixture = Awaited<ReturnType<typeof alphaSession>>;
async function flush(f: Fixture) {
	f.internal.renderer.renderNow();
	await f.internal.renderer.flushTerminalFrames();
	const metrics = f.internal.renderInstrumentation.snapshot();
	results.highWater = Math.max(results.highWater, metrics.terminalFrameQueueHighWaterMark);
	assert.ok(results.highWater <= 2);
	assert.equal(metrics.activeFrameUtf8Bytes, 0);
	assert.equal(metrics.pendingFrameUtf8Bytes, 0);
	sample();
}
function sampleView(f: Fixture) {
	const chat = f.internal.chatContainer;
	const refs: WeakRef<object>[] = [];
	assert.ok(chat.getRetainedStats().retainedItems >= items);
	for (const index of [0, Math.floor(items / 2), items - 1]) {
		const component = chat.children[index];
		refs.push(new WeakRef(component), new WeakRef(chat.getRetainedItem(component)));
	}
	return refs;
}
async function exercise(f: Fixture, stage: number[]) {
	assert.equal((await f.runtime.newSession({ setup: history })).cancelled, false);
	const session = f.runtime.session;
	assert.equal(session.messages.length, items);
	await flush(f);
	const themed = new WeakRef(f.internal.chatContainer.getRetainedItem(
		f.internal.chatContainer.children[items - 1],
	).cachedLines);
	stage.push(await collect());
	assert.ok(setTheme("light").success);
	await flush(f);
	assert.ok(setTheme("dark").success);
	await flush(f);
	stage.push(await collect());
	released([themed], "theme");
	await cancelAndRecover(session, f, stage);
	await flush(f);
	assert.equal(f.internal.streamingMessage, undefined);
	assert.equal(f.internal.activeStatusIndicator, undefined);
	stage.push(await collect());
	const old = sampleView(f);
	old.push(new WeakRef(session.extensionRunner));
	await f.internal.handleReloadCommand();
	await flush(f);
	assert.notEqual(old.at(-1)!.deref(), session.extensionRunner);
	assert.equal(f.internal.renderer.focusedComponent === f.internal.editor, true);
	results.reloads++;
	stage.push(await collect());
	released(old, "reload");
	const replaced = sampleView(f);
	replaced.push(new WeakRef(session), new WeakRef(session.sessionManager),
		new WeakRef(session.messages), new WeakRef(session.messages[0]!), new WeakRef(session.extensionRunner));
	assert.equal((await f.runtime.newSession()).cancelled, false);
	await flush(f);
	assert.equal(f.runtime.session.messages.length, 0);
	assert.equal(f.internal.chatContainer.getRetainedStats().retainedItems, 0);
	return replaced;
}
async function resume(f: Fixture) {
	const saved = SessionManager.create(f.root, join(f.root, "resume-fixture"));
	saved.appendMessage(alphaMessage([{ type: "text", text: "resume fixture" }]));
	const file = saved.getSessionFile();
	assert.ok(file);
	const empty = new WeakRef(f.runtime.session);
	assert.equal((await f.runtime.switchSession(file)).cancelled, false);
	await flush(f);
	const session = f.runtime.session;
	assert.equal(session.sessionManager.getSessionId(), saved.getSessionId());
	assert.equal(session.messages.length, 1);
	const refs = [empty, new WeakRef(session), new WeakRef(session.sessionManager), new WeakRef(session.messages[0]!)];
	assert.equal((await f.runtime.newSession()).cancelled, false);
	await flush(f);
	assert.equal(f.runtime.session.messages.length, 0);
	return refs;
}
async function run() {
	const f = await alphaSession({ allowReplacements: true, g2: false,
		settings: { compaction: { enabled: false }, retry: { enabled: false } } });
	try {
		assert.equal(await f.mode.init(), true);
		await f.internal.loadInitializationHighlightLanguages();
		f.internal.showError = () => assert.fail("unexpected error reported by interactive mode");
		for (let i = 0; i < cycles; i++) {
			const stage: number[] = [];
			const replaced = await exercise(f, stage);
			stage.push(await collect());
			released(replaced, "replacement");
			stages.push(stage);
		}
		const resumed = await resume(f);
		await collect();
		released(resumed, "resume");
		return [new WeakRef(f.mode), new WeakRef(f.runtime), new WeakRef(f.internal.renderer), new WeakRef(f.terminal)];
	} finally { await f.release(); }
}
const final = await run();
const disposed = await collect();
released(final, "disposal");
const cpu = process.cpuUsage(start);
console.log(JSON.stringify({
	commit: currentCommit(), modifiedInputs: benchmarkInputsModified(), cycles, items, ...results, peak,
	stageNames: ["loaded", "theme", "aborted", "recovery", "reload", "empty"], stages, disposed,
	cpuMs: (cpu.user + cpu.system) / 1000,
}));
