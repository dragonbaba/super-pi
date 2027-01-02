import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, AssistantMessageEvent } from "../packages/ai/src/types.ts";
import { Agent } from "../packages/agent/src/agent.ts";
import type { AgentEvent } from "../packages/agent/src/types.ts";

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

class AssistantFixtureStream implements AsyncIterable<AssistantMessageEvent> {
	private readonly count: number;
	private readonly onYield: () => void;
	private finalMessage: AssistantMessage | undefined;

	constructor(count: number, onYield: () => void = () => {}) {
		this.count = count;
		this.onYield = onYield;
	}

	async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		const text = { type: "text" as const, text: "" };
		const message = {
			role: "assistant" as const,
			content: [text],
			api: "benchmark",
			provider: "benchmark",
			model: "benchmark",
			usage: EMPTY_USAGE,
			stopReason: "stop" as const,
			timestamp: 0,
		} as AssistantMessage;
		yield { type: "start", partial: message };
		yield { type: "text_start", contentIndex: 0, partial: message };
		for (let sequence = 0; sequence < this.count; sequence++) {
			text.text += "x";
			this.onYield();
			yield { type: "text_delta", contentIndex: 0, delta: "x", partial: message };
		}
		yield { type: "text_end", contentIndex: 0, content: text.text, partial: message };
		this.finalMessage = message;
		yield { type: "done", reason: "stop", message };
	}

	async result(): Promise<AssistantMessage> {
		if (!this.finalMessage) throw new Error("stream not complete");
		return this.finalMessage;
	}
}

class AbortFixtureStream implements AsyncIterable<AssistantMessageEvent> {
	private readonly signal: AbortSignal;
	private readonly onWaiting: () => void;
	private readonly message: AssistantMessage;

	constructor(signal: AbortSignal, onWaiting: () => void) {
		this.signal = signal;
		this.onWaiting = onWaiting;
		this.message = {
			role: "assistant",
			content: [{ type: "text", text: "x" }],
			api: "benchmark",
			provider: "benchmark",
			model: "benchmark",
			usage: EMPTY_USAGE,
			stopReason: "aborted",
			timestamp: 0,
		} as AssistantMessage;
	}

	async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		yield { type: "start", partial: this.message };
		yield { type: "text_start", contentIndex: 0, partial: this.message };
		yield { type: "text_delta", contentIndex: 0, delta: "x", partial: this.message };
		this.onWaiting();
		if (!this.signal.aborted) {
			await new Promise<void>((resolve) => this.signal.addEventListener("abort", () => resolve(), { once: true }));
		}
	}

	async result(): Promise<AssistantMessage> {
		return this.message;
	}
}

class MutableAssistantFixtureStream implements AsyncIterable<AssistantMessageEvent> {
	private readonly providerGate: Promise<void>;
	private readonly onWaiting: () => void;
	private finalMessage: AssistantMessage | undefined;

	constructor(providerGate: Promise<void>, onWaiting: () => void) {
		this.providerGate = providerGate;
		this.onWaiting = onWaiting;
	}

	async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
		const text = { type: "text" as const, text: "before" };
		const message = {
			role: "assistant" as const,
			content: [text],
			api: "benchmark",
			provider: "benchmark",
			model: "benchmark",
			usage: EMPTY_USAGE,
			stopReason: "stop" as const,
			timestamp: 0,
		} as AssistantMessage;
		yield { type: "start", partial: message };
		yield { type: "text_start", contentIndex: 0, partial: message };
		yield { type: "text_delta", contentIndex: 0, delta: "before", partial: message };
		this.onWaiting();
		await this.providerGate;
		text.text = "after";
		yield { type: "text_delta", contentIndex: 0, delta: "after", partial: message };
		this.finalMessage = message;
		yield { type: "done", reason: "stop", message };
	}

	async result(): Promise<AssistantMessage> {
		if (!this.finalMessage) throw new Error("stream not complete");
		return this.finalMessage;
	}
}

test("parallel listener failure cancels siblings and joins the run before reusing a call ID", async () => {
	let release!: () => void;
	const siblingGate = new Promise<void>((resolve) => { release = resolve; });
	let markAborted!: () => void;
	const aborted = new Promise<void>((resolve) => { markAborted = resolve; });
	const signals: AbortSignal[] = [];
	const ends: AbortSignal[] = [];
	let turn = 0;
	const agent = new Agent({
		initialState: { tools: [{
			name: "probe", label: "probe", description: "fixture", parameters: { type: "object", properties: {} } as never,
			async execute(id, _args, signal) {
				if (id === "shared") {
					signals.push(signal!);
					if (signals.length === 1) {
						signal!.addEventListener("abort", markAborted, { once: true });
						await siblingGate;
					}
				}
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		}] },
		streamFn: () => {
			const ids = ++turn === 1 ? ["fast", "shared"] : turn === 2 ? ["shared"] : [];
			return {
				async *[Symbol.asyncIterator]() { yield { type: "done" }; },
				result: () => ({ role: "assistant", stopReason: ids.length ? "toolUse" : "stop",
					content: ids.map(id => ({ type: "toolCall", id, name: "probe", arguments: {} })) }),
			} as never;
		},
	});
	agent.subscribe((event, signal) => {
		if (event.type !== "tool_execution_end") return;
		if (event.toolCallId === "fast") throw new Error("critical failure");
		ends.push(signal);
	});
	const running = agent.prompt("first");
	await aborted;
	await new Promise<void>(resolve => setImmediate(resolve));
	try {
		assert.equal(agent.state.isStreaming, true);
		assert.ok(agent.state.pendingToolCalls.has("shared"));
		await assert.rejects(agent.prompt("overlap"), /processing|streaming/i);
	} finally {
		release();
		await running;
	}
	assert.equal(agent.state.messages.at(-1)?.role, "assistant");
	assert.equal((agent.state.messages.at(-1) as AssistantMessage).stopReason, "error");
	await agent.prompt("next");
	assert.equal(ends.length, 2);
	assert.equal(ends[0], signals[0]);
	assert.equal(ends[1], signals[1]);
	assert.notEqual(signals[0], signals[1]);
	assert.equal(agent.state.pendingToolCalls.size, 0);
});

test("a rejecting terminal subscriber does not replay agent_end or append a failure turn", async () => {
	const agent = new Agent({ streamFn: () => new AssistantFixtureStream(1) as never });
	const events: string[] = [];
	agent.subscribe(event => { if (event.type === "agent_end") events.push("first"); });
	agent.subscribe(async event => {
		if (event.type === "agent_end" && events.length === 1) throw Error("terminal failure");
	});
	agent.subscribe(event => { if (event.type === "agent_end") events.push("last"); });
	await assert.rejects(agent.prompt("first"), /terminal failure/);
	assert.deepEqual(events, ["first", "last"]);
	assert.equal(agent.state.messages.length, 2);
	assert.equal(agent.state.isStreaming, false);
	await agent.prompt("next");
	assert.deepEqual(events, ["first", "last", "first", "last"]);
	assert.equal(agent.state.messages.length, 4);
});

test("failed lifecycle notifications always offer one terminal event and preserve the first error", async () => {
	for (const point of ["message_start", "message_end", "turn_end"] as const) {
		const agent = new Agent({ streamFn: () => new AssistantFixtureStream(1) as never });
		const original = new Error(point);
		let failed = false, ends = 0, turns = 0;
		const stopFailing = agent.subscribe(event => {
			if (event.type === "turn_end") turns++;
			if (event.type === point && event.message.role === "assistant") {
				if (failed) throw Error("secondary failure");
				failed = true;
				throw original;
			}
			if (event.type === "agent_end") throw Error("terminal cleanup failure");
		});
		agent.subscribe(event => { if (event.type === "agent_end") ends++; });
		await assert.rejects(agent.prompt("first"), error => error === original);
		assert.equal(ends, 1);
		assert.equal(agent.state.isStreaming, false);
		if (point === "turn_end") {
			assert.equal(turns, 1);
			assert.equal(agent.state.messages.length, 2);
		}
		stopFailing();
		await agent.prompt("next");
		assert.equal(ends, 2);
		assert.equal(agent.state.isStreaming, false);
	}
});

test("failure notification cannot mask a provider error or strand the next request", async () => {
	const original = new Error("provider failure");
	let first = true, ends = 0;
	const agent = new Agent({ streamFn: () => {
		if (first) throw original;
		return new AssistantFixtureStream(1) as never;
	} });
	agent.subscribe(event => {
		if (first && event.type === "message_end" && event.message.role === "assistant") throw Error("error reporting failed");
	});
	agent.subscribe(event => { if (event.type === "agent_end") ends++; });
	await assert.rejects(agent.prompt("first"), error => error === original);
	assert.equal(ends, 1);
	first = false;
	await agent.prompt("second");
	assert.equal(ends, 2);
	assert.equal(agent.state.isStreaming, false);
});

for (const point of ["agent_start", "turn_start", "message_start", "message_end", "success"] as const) {
	test(`continued input is delivered once across ${point}`, async () => {
		for (const queue of ["steer", "followUp"] as const) {
			const requests: unknown[][] = [];
			const agent = new Agent({
				steeringMode: "all", followUpMode: "all",
				streamFn: (_model, context) => {
					requests.push(context.messages.slice());
					return new AssistantFixtureStream(1) as never;
				},
			});
			await agent.prompt("seed");
			const explicit = queue === "steer";
			if (explicit) agent.state.messages.push({ role: "user", content: "prior", timestamp: 1 });
			const before = agent.state.messages.length;
			const batch = [2, 3, 4].map(timestamp => ({ role: "user" as const, content: String(timestamp), timestamp }));
			for (const message of batch) agent[queue](message);
			const first = Error(point);
			const order: string[] = [], persisted: unknown[] = [];
			let ends = 0;
			const remove = agent.subscribe(event => {
				if (event.type === point && (!("message" in event) || event.message === batch[1])) throw first;
				if (point !== "success" && !explicit && event.type === "agent_end") throw Error("secondary");
			});
			agent.subscribe(event => {
				order.push(event.type);
				if (event.type === "message_end" && event.message.role === "user") persisted.push(event.message);
				if (event.type === "agent_end") ends++;
			});
			const run = explicit ? agent.continue(true) : agent.continue();
			if (point === "success") await run;
			else await assert.rejects(run, error => error === first);
			await agent.waitForIdle();
			assert.equal(agent.state.isStreaming, false);
			assert.equal(agent.state.streamingMessage, undefined);
			assert.equal(ends, 1);
			assert.equal(agent.hasQueuedMessages(), false);
			assert.equal(agent.state.messages.length, before + batch.length + Number(point === "success"));
			assert.equal(persisted.length, batch.length);
			for (const [i, message] of batch.entries()) {
				assert.equal(agent.state.messages[before + i], message);
				assert.equal(persisted[i], message);
			}
			remove();
			if (point !== "success") {
				assert.deepEqual(order.slice(-7), ["message_start", "message_end", "message_start", "message_end", "message_start", "message_end", "agent_end"]);
			}
			if (point === "success") {
				assert.deepEqual(order.slice(0, 8), ["agent_start", "turn_start", "message_start", "message_end", "message_start", "message_end", "message_start", "message_end"]);
			} else {
				assert.equal(requests.length, 1);
				await agent.continue();
				assert.equal(ends, 2);
			}
			assert.equal(requests.length, 2);
			assert.deepEqual(requests[1].slice(before), batch);
			assert.equal(persisted.length, batch.length);
		}
	});
}

test("cancellation keeps unadmitted steering and follow-ups for explicit continuation", async () => {
	for (const phase of ["tool", "turn", "followUp"] as const) {
		let requests = 0, executed = 0, starts = 0;
		const queued = { role: "user" as const, content: "queued", timestamp: 2 };
		const agent = new Agent({
			initialState: { tools: [{
				name: "probe", label: "probe", description: "probe", parameters: { type: "object", properties: {} } as never,
				async execute() { executed++; return { content: [{ type: "text", text: "ok" }], details: {} }; },
			}] },
			streamFn: () => {
				if (++requests > 1 || phase !== "tool") return new AssistantFixtureStream(1) as never;
				return {
					async *[Symbol.asyncIterator]() { yield { type: "done" }; },
					result: () => ({ role: "assistant", stopReason: "toolUse",
						content: ["one", "two"].map(id => ({ type: "toolCall", id, name: "probe", arguments: {} })) }),
				} as never;
			},
		});
		agent.subscribe(event => {
			if (event.type === "turn_start" && ++starts === 2 && phase !== "tool") agent.abort();
			if (requests !== 1) return;
			if (phase === "tool" && event.type === "tool_execution_start" && event.toolCallId === "one") {
				agent.steer(queued);
				agent.abort();
			} else if (phase !== "tool" && event.type === "turn_end" && starts === 1) {
				if (phase === "turn") agent.steer(queued);
				else agent.followUp(queued);
			}
		});
		await agent.prompt("first");
		assert.equal(executed, 0);
		assert.equal(requests, 1);
		assert.equal(agent.hasQueuedMessages(), true, phase);
		const last = agent.state.messages.at(-1);
		assert.equal(last?.role === "assistant" && last.stopReason, "aborted");
		assert.equal(agent.state.messages.includes(queued), false);
		await agent.continue(true);
		assert.equal(requests, 2);
		assert.equal(agent.hasQueuedMessages(), false);
		assert.equal(agent.state.messages.filter(message => message === queued).length, 1);
	}
});

test("observer delivery coalesces repeated assistant updates and preserves the final boundary", async () => {
	// One pending slot must be overwritten repeatedly; throughput is measured by bench:stream.
	let snapshots = 0;
	const order: string[] = [];
	const agent = new Agent({
		streamFn: () => new AssistantFixtureStream(1025) as never,
		eventInstrumentation: { onAssistantSnapshot: () => { snapshots++; } },
	});
	agent.subscribeObserver((event) => {
		if (event.type === "message_update") {
			const firstContent = (event.message as AssistantMessage).content[0];
			order.push(`update:${firstContent?.type === "text" ? firstContent.text.length : -1}`);
		}
		if (event.type === "message_end") order.push("end");
	}, { minIntervalMs: 60_000 });

	await agent.prompt("benchmark");
	assert.deepEqual(order.slice(-2), ["update:1025", "end"]);
	assert.ok(order.filter((entry) => entry.startsWith("update:")).length <= 2);
	assert.ok(snapshots <= 2);
	assert.equal(agent.eventDeliveryStats.maxPendingKeys, 1);
	await agent.waitForIdle();
});

test("legacy subscribe remains awaited and receives every assistant update", async () => {
	let updates = 0;
	const agent = new Agent({ streamFn: () => new AssistantFixtureStream(20) as never });
	agent.subscribe(async (event) => { if (event.type === "message_update") updates++; });
	await agent.prompt("benchmark");
	assert.equal(updates, 22);
});

test("assistant observers receive a deeply frozen flush-time snapshot isolated from provider mutation", async () => {
	let releaseProvider = () => {};
	const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
	let markProviderWaiting = () => {};
	const providerWaiting = new Promise<void>((resolve) => { markProviderWaiting = resolve; });
	let markObserved = () => {};
	const observed = new Promise<void>((resolve) => { markObserved = resolve; });
	let captured: Extract<AgentEvent, { type: "message_update" }> | undefined;
	const agent = new Agent({
		streamFn: () => new MutableAssistantFixtureStream(providerGate, markProviderWaiting) as never,
	});
	agent.subscribeObserver((event) => {
		if (event.type !== "message_update" || captured) return;
		captured = event;
		markObserved();
	}, { minIntervalMs: 0 });

	const prompt = agent.prompt("snapshot fixture");
	await providerWaiting;
	await observed;
	assert.ok(captured);
	const capturedContent = (captured.message as AssistantMessage).content[0];
	assert.equal(capturedContent?.type === "text" ? capturedContent.text : undefined, "before");
	assert.equal(Object.isFrozen(captured), true);
	assert.equal(Object.isFrozen(captured.message), true);
	assert.equal(Object.isFrozen((captured.message as AssistantMessage).content), true);
	assert.equal(Object.isFrozen(capturedContent), true);
	assert.equal(Object.isFrozen(captured.assistantMessageEvent), true);
	assert.throws(() => {
		if (capturedContent?.type === "text") capturedContent.text = "observer mutation";
	}, TypeError);

	releaseProvider();
	await prompt;
	assert.equal(capturedContent?.type === "text" ? capturedContent.text : undefined, "before");
});

test("a slow observer does not stop provider consumption but final settlement awaits it", async () => {
	let produced = 0;
	let releaseObserver = () => {};
	let markStarted = () => {};
	const observerStarted = new Promise<void>((resolve) => { markStarted = resolve; });
	const observerGate = new Promise<void>((resolve) => { releaseObserver = resolve; });
	const agent = new Agent({ streamFn: () => new AssistantFixtureStream(10_000, () => { produced++; }) as never });
	agent.subscribeObserver(async (event) => {
		if (event.type !== "message_update") return;
		markStarted();
		await observerGate;
	}, { minIntervalMs: 60_000 });

	const prompt = agent.prompt("benchmark");
	await observerStarted;
	assert.equal(produced, 10_000);
	assert.equal(agent.state.isStreaming, true);
	releaseObserver();
	await prompt;
	assert.equal(agent.state.isStreaming, false);
});

test("latest state does not leak across agent runs", async () => {
	const lengths: number[] = [];
	const runLengths = [7, 3];
	let run = 0;
	const agent = new Agent({ streamFn: () => new AssistantFixtureStream(runLengths[run++]!) as never });
	agent.subscribeObserver((event) => {
		if (event.type !== "message_update") return;
		const content = (event.message as AssistantMessage).content[0];
		if (content?.type === "text") lengths.push(content.text.length);
	}, { minIntervalMs: 60_000 });

	await agent.prompt("first");
	await agent.prompt("second");

	assert.deepEqual(lengths.slice(-2), [7, 3]);
	assert.equal(agent.eventDeliveryStats.pendingKeys, 0);
});

test("one large message snapshot carries bounded metadata for every changed tool", async () => {
	const toolCounts = [16, 8, 4, 2, 1];
	for (const toolCount of toolCounts) {
		let snapshots = 0;
		let deliveries = 0;
		let pendingMetadataHwm = 0;
		let pendingMetadata = -1;
		let captured: AgentEvent | undefined;
		const agent = new Agent({
			streamFn: (() => { throw new Error("unused"); }) as never,
			eventInstrumentation: {
				onAssistantSnapshot: () => { snapshots++; },
				onPendingToolMetadata(pending): void {
					pendingMetadata = pending;
					if (pending > pendingMetadataHwm) pendingMetadataHwm = pending;
				},
			},
		});
		(agent as unknown as { activeRun: unknown }).activeRun = {
			promise: Promise.resolve(),
			resolve(): void {},
			abortController: new AbortController(),
		};
		agent.subscribeObserver((event) => {
			if (event.type !== "message_update") return;
			deliveries++;
			captured = event;
		}, { minIntervalMs: 60_000 });

		const content: Array<Record<string, unknown>> = [{ type: "text", text: "x".repeat(64 * 1024) }];
		for (let index = 0; index < toolCount; index++) {
			content.push({
				type: "toolCall",
				id: `tool-${index}`,
				name: "fixture",
				arguments: { value: `${index}:`.padEnd(4 * 1024, "x") },
				partialArgs: `generation-${index}`,
			});
		}
		const message = {
			role: "assistant",
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			content,
			timestamp: 0,
		};
		const processEvent = (event: unknown): Promise<void> =>
			(agent as unknown as { processEvents(event: unknown): Promise<void> }).processEvents(event);
		for (let index = 0; index < toolCount; index++) {
			await processEvent({
				type: "message_update",
				message,
				assistantMessageEvent: {
					type: "toolcall_delta",
					contentIndex: index + 1,
					delta: `generation-${index}`,
					partial: message,
				},
			});
		}
		await (agent as unknown as { eventDelivery: { flushAllLatest(): Promise<void> } }).eventDelivery.flushAllLatest();

		const changedTools = (captured as AgentEvent & {
			changedToolUpdates?: ReadonlyArray<{ toolCallId: string; contentIndex: number }>;
		} | undefined)?.changedToolUpdates;
		assert.equal(snapshots, 1, `${toolCount} tools cloned the full message more than once`);
		assert.equal(deliveries, 1, `${toolCount} tools produced more than one observer delivery`);
		assert.equal(changedTools?.length, toolCount);
		assert.deepEqual(changedTools?.map((entry) => entry.toolCallId),
			Array.from({ length: toolCount }, (_, index) => `tool-${index}`));
		assert.equal(Object.isFrozen(changedTools), true);
		assert.equal(Object.isFrozen(changedTools?.[0]), true);
		assert.equal(pendingMetadataHwm, toolCount);
		assert.equal(pendingMetadata, 0);
		assert.equal(agent.eventDeliveryStats.maxPendingKeys, 1);
		assert.equal(agent.eventDeliveryStats.pendingKeys, 0);
		await (agent as unknown as { eventDelivery: { dispose(): Promise<void> } }).eventDelivery.dispose();
	}
});

test("tool ends remain sticky when a text update is the final event in the flush", async () => {
	let captured: Extract<AgentEvent, { type: "message_update" }> | undefined;
	const agent = new Agent({ streamFn: (() => { throw new Error("unused"); }) as never });
	(agent as unknown as { activeRun: unknown }).activeRun = {
		promise: Promise.resolve(),
		resolve(): void {},
		abortController: new AbortController(),
	};
	agent.subscribeObserver((event) => {
		if (event.type === "message_update") captured = event;
	}, { minIntervalMs: 60_000 });
	const message = {
		role: "assistant",
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		content: [
			{ type: "text", text: "done" },
			{ type: "toolCall", id: "tool-a", name: "a", arguments: {} },
			{ type: "toolCall", id: "tool-b", name: "b", arguments: {} },
		],
		timestamp: 0,
	};
	const processEvent = (assistantMessageEvent: unknown): Promise<void> =>
		(agent as unknown as { processEvents(event: unknown): Promise<void> }).processEvents({
			type: "message_update",
			message,
			assistantMessageEvent,
		});
	await processEvent({ type: "toolcall_start", contentIndex: 1, partial: message });
	await processEvent({ type: "toolcall_delta", contentIndex: 1, delta: "a", partial: message, toolArgsGeneration: 1 });
	await processEvent({ type: "toolcall_end", contentIndex: 1, toolCall: message.content[1], partial: message });
	await processEvent({ type: "toolcall_end", contentIndex: 2, toolCall: message.content[2], partial: message });
	await processEvent({ type: "text_delta", contentIndex: 0, delta: "done", partial: message });
	await (agent as unknown as { eventDelivery: { flushAllLatest(): Promise<void> } }).eventDelivery.flushAllLatest();

	assert.equal(captured?.assistantMessageEvent.type, "text_delta");
	assert.deepEqual(captured?.changedToolUpdates?.map((update) => ({
		id: update.toolCallId,
		phase: update.phase,
		finalized: update.finalized,
	})), [
		{ id: "tool-a", phase: "end", finalized: true },
		{ id: "tool-b", phase: "end", finalized: true },
	]);
	assert.equal(agent.eventDeliveryStats.received, 5);
	assert.equal(agent.eventDeliveryStats.coalesced, 4);
	assert.equal(agent.eventDeliveryStats.delivered, 1);
	await (agent as unknown as { eventDelivery: { dispose(): Promise<void> } }).eventDelivery.dispose();
});

test("Agent releases pending message metadata on final observer unsubscribe and snapshot failure", async () => {
	const agent = new Agent({ streamFn: (() => { throw new Error("unused"); }) as never });
	(agent as unknown as { activeRun: unknown }).activeRun = {
		promise: Promise.resolve(),
		resolve(): void {},
		abortController: new AbortController(),
	};
	const unsubscribe = agent.subscribeObserver(() => {}, { minIntervalMs: 60_000 });
	const message = {
		role: "assistant",
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		content: [{ type: "toolCall", id: "tool-a", name: "a", arguments: {}, partialArgs: "a" }],
		timestamp: 0,
	};
	const processEvent = (value: unknown): Promise<void> => (
		agent as unknown as { processEvents(event: unknown): Promise<void> }
	).processEvents(value);
	await processEvent({
		type: "message_update",
		message,
		assistantMessageEvent: {
			type: "toolcall_delta",
			contentIndex: 0,
			delta: "a",
			partial: message,
			toolArgsGeneration: 1,
		},
	});
	assert.equal((agent as unknown as { pendingChangedToolUpdates: Map<string, unknown> }).pendingChangedToolUpdates.size, 1);
	unsubscribe();
	assert.equal((agent as unknown as { pendingChangedToolUpdates: Map<string, unknown> }).pendingChangedToolUpdates.size, 0);

	const diagnostics: unknown[] = [];
	const snapshotFailureAgent = new Agent({
		streamFn: (() => { throw new Error("unused"); }) as never,
		onEventDeliveryDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
	});
	(snapshotFailureAgent as unknown as { activeRun: unknown }).activeRun = {
		promise: Promise.resolve(),
		resolve(): void {},
		abortController: new AbortController(),
	};
	snapshotFailureAgent.subscribeObserver(() => {}, { minIntervalMs: 60_000 });
	const uncloneableMessage = {
		...message,
		content: [{
			type: "toolCall",
			id: "tool-b",
			name: "b",
			arguments: { uncloneable(): void {} },
			partialArgs: "b",
		}],
	};
	await (snapshotFailureAgent as unknown as { processEvents(event: unknown): Promise<void> }).processEvents({
		type: "message_update",
		message: uncloneableMessage,
		assistantMessageEvent: {
			type: "toolcall_delta",
			contentIndex: 0,
			delta: "b",
			partial: uncloneableMessage,
			toolArgsGeneration: 1,
		},
	});
	await (snapshotFailureAgent as unknown as { eventDelivery: { flushAllLatest(): Promise<void> } })
		.eventDelivery.flushAllLatest();
	assert.equal(diagnostics.length, 1);
	assert.equal(
		(snapshotFailureAgent as unknown as { pendingChangedToolUpdates: Map<string, unknown> })
			.pendingChangedToolUpdates.size,
		0,
	);
});

test("abort flushes the final latest update and leaves no stale pending delivery", async () => {
	let markWaiting = () => {};
	const waiting = new Promise<void>((resolve) => { markWaiting = resolve; });
	const order: string[] = [];
	const agent = new Agent({
		streamFn: (_model, _context, options) => {
			if (!options?.signal) throw new Error("abort fixture requires an active signal");
			return new AbortFixtureStream(options.signal, markWaiting) as never;
		},
	});
	agent.subscribeObserver((event) => {
		if (event.type === "message_update") order.push("update");
		if (event.type === "message_end") order.push("end");
	}, { minIntervalMs: 60_000 });

	const prompt = agent.prompt("abort fixture");
	await waiting;
	agent.abort();
	await prompt;

	assert.deepEqual(order.slice(-2), ["update", "end"]);
	assert.equal(agent.eventDeliveryStats.pendingKeys, 0);
	assert.equal((agent as unknown as { pendingMessageUpdateEvent?: unknown }).pendingMessageUpdateEvent, undefined);
	assert.equal((agent as unknown as { pendingChangedToolUpdates: Map<string, unknown> }).pendingChangedToolUpdates.size, 0);
	const delivered = order.length;
	await Promise.resolve();
	assert.equal(order.length, delivered);
});
