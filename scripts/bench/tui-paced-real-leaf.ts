import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Session } from "node:inspector/promises";
import { constants, performance, PerformanceObserver, type PerformanceEntry } from "node:perf_hooks";
import type { AssistantMessage } from "@super-pi/ai/compat";
import { Agent } from "../../packages/agent/src/agent.ts";
import {
	EventDeliveryDispatcher,
	type EventDeliveryScheduler,
} from "../../packages/agent/src/event-delivery.ts";
import { AgentSession } from "../../packages/coding-agent/src/core/agent-session.ts";
import {
	AssistantMessageComponent,
	type AssistantMessageAllocationMetrics,
} from "../../packages/coding-agent/src/modes/interactive/components/assistant-message.ts";
import {
	createInteractiveTuiReference,
	InteractiveMode,
} from "../../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { RetainedContainer } from "../../packages/tui/src/components/retained-item.ts";
import { TuiRenderInstrumentation } from "../../packages/tui/src/render-instrumentation.ts";
import type { Terminal } from "../../packages/tui/src/terminal.ts";
import { Text } from "../../packages/tui/src/components/text.ts";
import type { TUI } from "../../packages/tui/src/tui.ts";
import { TuiAltScreen } from "../../packages/tui/src/tui-alt-screen.ts";
import { TypeScriptPaintQueue } from "../../packages/coding-agent/src/modes/interactive/components/typescript-paint.ts";
import { allocationSites, distribution } from "./tui-baseline-metrics.ts";
import { benchmarkInputsModified, currentCommit, readIntegerOption } from "./benchmark.ts";

type BenchEvent = { type: string; [key: string]: unknown };
type SessionHarness = {
	_eventListeners: Array<{
		listener: (event: BenchEvent) => void | Promise<void>;
		criticalAgentEnd: boolean;
		observeRejection: (error: unknown) => void;
	}>;
	_emit(event: BenchEvent): void;
	_handleAgentObserverEvent(event: BenchEvent): void;
	_extensionObserverDelivery: { publishLatest(key: string, event: BenchEvent): void };
};
type SnapshotAgentHarness = {
	activeRun: { abortController: AbortController };
	eventDelivery: EventDeliveryDispatcher<BenchEvent, string>;
	snapshotObserverEvent(event: BenchEvent): BenchEvent;
};
type GcEntry = PerformanceEntry & { detail?: { kind?: number } };

const RAW_PER_DELIVERY = 20;
let activeSession: SessionHarness;
let activeSnapshotAgent: SnapshotAgentHarness;
let snapshotCount = 0;
let builtInListenerPromises = 0;

function throwUnusedStream(): never { throw new Error("stream is not used by the paced real-leaf benchmark"); }
function publishNoopExtensionObserver(): void {}
function failOnListenerRejection(error: unknown): never { throw error; }
function deliverPacedObserverEvent(event: BenchEvent): void {
	activeSession._handleAgentObserverEvent(event);
}
function deliverPacedSessionEvent(event: BenchEvent): void {
	const result = activeMode.handleEvent(event);
	if (result && typeof (result as Promise<void>).then === "function") builtInListenerPromises++;
}
function snapshotPacedEvent(event: BenchEvent): BenchEvent {
	snapshotCount++;
	return activeSnapshotAgent.snapshotObserverEvent(event);
}

let activeMode: { handleEvent(event: BenchEvent): void | Promise<void> };

class SingleTaskScheduler implements EventDeliveryScheduler {
	private currentTime = 0;
	private callback: ((context: unknown, generation: number) => void) | undefined;
	private context: unknown;
	private generation = 0;
	private firstCallback: ((context: unknown, generation: number) => void) | undefined;
	private handle = 0;
	legacyScheduleCalls = 0;
	callbackIdentities = 0;

	now(): number { return this.currentTime; }
	schedule(_callback: () => void): never {
		this.legacyScheduleCalls++;
		throw new Error("paced scheduler must use scheduleWithContext");
	}
	scheduleWithContext(
		callback: (context: unknown, generation: number) => void,
		_delayMs: number,
		context: unknown,
		generation: number,
	): number {
		if (this.callback) throw new Error("paced scheduler only permits one pending task");
		this.callback = callback;
		this.context = context;
		this.generation = generation;
		if (!this.firstCallback) {
			this.firstCallback = callback;
			this.callbackIdentities = 1;
		} else if (this.firstCallback !== callback) {
			this.callbackIdentities++;
		}
		return ++this.handle;
	}
	cancel(handle: unknown): void {
		if (handle !== this.handle) return;
		this.callback = undefined;
		this.context = undefined;
		this.generation = 0;
	}
	advanceBy(durationMs: number): void {
		this.currentTime += durationMs;
		const callback = this.callback;
		const context = this.context;
		const generation = this.generation;
		this.callback = undefined;
		this.context = undefined;
		this.generation = 0;
		if (callback) callback(context, generation);
	}
	get pendingTasks(): number { return this.callback ? 1 : 0; }
}

class NoopTerminal implements Terminal {
	readonly kittyProtocolActive = false;
	columns = 120;
	rows = 40;
	frameWrites = 0;
	private completion: ((generation: number, error?: Error) => void) | undefined;
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
	setFrameWriteCompletionListener(listener: ((generation: number, error?: Error) => void) | undefined): void {
		this.completion = listener;
	}
	writeFrame(_data: string, generation: number): void {
		this.frameWrites++;
		this.completion?.(generation);
	}
	cancelFrameWrite(): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
}

class InstrumentedAltScreen extends TuiAltScreen {
	/** Rows in the last painted frame; 0 means the renderer never painted. */
	paintedRows(): number { return (this as unknown as { previousScreen: string[] }).previousScreen.length; }
	requestRenderCalls = 0;
	doRenderCalls = 0;
	override requestRender(force = false): void {
		this.requestRenderCalls++;
		super.requestRender(force);
	}
	protected override doRender(): void {
		this.doRenderCalls++;
		super.doRender();
	}
}

function createAssistantMetrics(): AssistantMessageAllocationMetrics {
	return {
		updateContentCalls: 0,
		contentScans: 0,
		slotRecordObjects: 0,
		markdownInstances: 0,
		spacerInstances: 0,
		textInstances: 0,
		currentSpacers: 0,
		spacerHwm: 0,
	};
}

function resetMetrics(metrics: AssistantMessageAllocationMetrics): void {
	for (const key of Object.keys(metrics) as Array<keyof typeof metrics>) metrics[key] = 0;
}

function createRenderer(historyItems: number): {
	renderer: InstrumentedAltScreen;
	reference: TUI;
	transcript: RetainedContainer;
	instrumentation: TuiRenderInstrumentation;
	terminal: NoopTerminal;
} {
	const terminal = new NoopTerminal();
	const renderer = new InstrumentedAltScreen(terminal, false, undefined, { mouse: false });
	renderer.start();
	const instrumentation = new TuiRenderInstrumentation();
	const transcript = new RetainedContainer({ instrumentation });
	for (let index = 0; index < historyItems; index++) {
		transcript.addRetainedChild(new Text(`history-${index}`, 0, 0), {
			id: `history-${index}`,
			version: 1,
			completed: true,
		});
	}
	renderer.setRenderInstrumentation(instrumentation);
	renderer.addChild(transcript);
	return {
		renderer,
		reference: createInteractiveTuiReference(() => renderer),
		transcript,
		instrumentation,
		terminal,
	};
}

function createSession(mode: { handleEvent(event: BenchEvent): void | Promise<void> }): SessionHarness {
	activeMode = mode;
	const session = Object.create(AgentSession.prototype) as SessionHarness;
	session._eventListeners = [{
		listener: deliverPacedSessionEvent,
		criticalAgentEnd: false,
		observeRejection: failOnListenerRejection,
	}];
	session._extensionObserverDelivery = { publishLatest: publishNoopExtensionObserver };
	return session;
}

function createDelivery(session: SessionHarness, scheduler: SingleTaskScheduler): EventDeliveryDispatcher<BenchEvent, string> {
	activeSession = session;
	const agent = new Agent({ streamFn: throwUnusedStream as never });
	const harness = agent as unknown as SnapshotAgentHarness;
	const delivery = new EventDeliveryDispatcher<BenchEvent, string>({
		scheduler,
		defaultMinIntervalMs: 16,
		snapshotLatest: snapshotPacedEvent,
	});
	harness.activeRun = { abortController: new AbortController() };
	harness.eventDelivery = delivery;
	activeSnapshotAgent = harness;
	delivery.subscribe(deliverPacedObserverEvent, { delivery: "latest", minIntervalMs: 16 });
	return delivery;
}

async function profilePaced(
	name: string,
	deliveries: number,
	warmupDeliveries: number,
	runDelivery: (firstRawIndex: number) => Promise<void>,
	beginMeasured: () => void,
	metrics: () => Record<string, unknown>,
): Promise<Record<string, unknown>> {
	for (let index = 0; index < warmupDeliveries; index++) await runDelivery(-((warmupDeliveries - index) * RAW_PER_DELIVERY));
	beginMeasured();
	globalThis.gc!();
	globalThis.gc!();
	let minorGcCount = 0;
	let majorGcCount = 0;
	let totalGcDurationMs = 0;
	const gcObserver = new PerformanceObserver((list) => {
		for (const rawEntry of list.getEntries()) {
			const entry = rawEntry as GcEntry;
			totalGcDurationMs += entry.duration;
			if (entry.detail?.kind === constants.NODE_PERFORMANCE_GC_MINOR) minorGcCount++;
			else if (entry.detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR) majorGcCount++;
		}
	});
	gcObserver.observe({ entryTypes: ["gc"] });
	const inspector = timingOnly ? undefined : new Session();
	inspector?.connect();
	await inspector?.post("HeapProfiler.enable");
	await inspector?.post("HeapProfiler.startSampling", {
		samplingInterval,
		includeObjectsCollectedByMajorGC: true,
		includeObjectsCollectedByMinorGC: true,
	});
	const durations = new Array<number>(deliveries);
	const cpuStart = process.cpuUsage();
	let observedPeakHeapBytes = process.memoryUsage().heapUsed;
	for (let delivery = 0; delivery < deliveries; delivery++) {
		const started = performance.now();
		await runDelivery(delivery * RAW_PER_DELIVERY);
		durations[delivery] = performance.now() - started;
		if ((delivery + 1) % 25 === 0 || delivery === deliveries - 1) {
			observedPeakHeapBytes = Math.max(observedPeakHeapBytes, process.memoryUsage().heapUsed);
		}
	}
	const cpu = process.cpuUsage(cpuStart);
	const stopped = await inspector?.post("HeapProfiler.stopSampling");
	await inspector?.post("HeapProfiler.disable");
	inspector?.disconnect();
	await new Promise<void>((resolve) => setTimeout(resolve, 50));
	gcObserver.disconnect();
	const sampled = stopped && allocationSites(stopped.profile.head);
	const delivery = distribution(durations);
	return {
		name,
		rawUpdates: deliveries * RAW_PER_DELIVERY,
		actualDeliveries: deliveries,
		metrics: {
			delivery,
			processCpuMs: (cpu.user + cpu.system) / 1000,
			observedPeakHeapBytes,
			cpuP50MsPerDelivery: delivery.p50Ms,
			cpuP95MsPerDelivery: delivery.p95Ms,
			cpuP50MsPerRawUpdate: delivery.p50Ms / RAW_PER_DELIVERY,
			cpuP95MsPerRawUpdate: delivery.p95Ms / RAW_PER_DELIVERY,
			sampledAllocationBytes: sampled?.sampledBytes ?? null,
			sampledAllocationBytesPerRawUpdate: sampled ? sampled.sampledBytes / (deliveries * RAW_PER_DELIVERY) : null,
			sampledAllocationBytesPerDelivery: sampled ? sampled.sampledBytes / deliveries : null,
			minorGcCount,
			majorGcCount,
			totalGcDurationMs,
			...metrics(),
		},
		topAllocationSites: sampled?.top ?? [],
	};
}

async function measureAssistant(
	name: string,
	scenario: "replacement" | "thinking" | "prose" | "code" | "mixed" | "painted" | "dense" | "table",
	historyItems: number,
	deliveries: number,
	warmupDeliveries: number,
): Promise<Record<string, unknown>> {
	const { renderer, reference, transcript, instrumentation, terminal } = createRenderer(historyItems);
	const metrics = createAssistantMetrics();
	const component = new AssistantMessageComponent(undefined, false, getMarkdownTheme(), "Thinking...", 1, [], metrics);
	component.enableCodePaint(new TypeScriptPaintQueue(), publishNoopExtensionObserver);
	const retained = transcript.addRetainedChild(component, { id: "paced-assistant", version: 0 });
	const mode = Object.create(InteractiveMode.prototype) as { handleEvent(event: BenchEvent): void } & Record<string, unknown>;
	Object.assign(mode, {
		isInitialized: true,
		footer: { invalidate(): void {} },
		streamingComponent: component,
		streamingItem: retained,
		streamingItemVersion: 0,
		pendingTools: new Map(),
		streamedToolIds: new Set(),
		deferredReadExecutions: new Map(),
		deferredReadPlaceholders: new Map(),
		chatContainer: transcript,
		ui: reference,
	});
	const session = createSession(mode);
	const scheduler = new SingleTaskScheduler();
	const delivery = createDelivery(session, scheduler);
	renderer.renderNow();
	resetMetrics(metrics);
	instrumentation.reset();
	renderer.requestRenderCalls = 0;
	renderer.doRenderCalls = 0;
	terminal.frameWrites = 0;
	let statsBefore = delivery.stats;
	let snapshotsBefore = snapshotCount;
	let promisesBefore = builtInListenerPromises;
	let finalSentinel = "";
	const thinking = scenario === "thinking";
	const code = scenario === "code" || scenario === "mixed" || scenario === "painted";
	const growing = scenario === "prose" || scenario === "dense" || scenario === "table" || code;
	const opening = (scenario === "code" ? "" : "Here is the implementation:\n\n") +
		(scenario === "painted" ? "```js\n" : "```ts\n");
	let body = "";
	const deliveryTimes = growing && timingOnly ? new Float64Array(deliveries) : undefined;
	const renderTimes = growing && timingOnly ? new Float64Array(deliveries) : undefined;
	const runDelivery = async (firstRawIndex: number): Promise<void> => {
		if (firstRawIndex === 0) body = "";
		for (let offset = 0; offset < RAW_PER_DELIVERY; offset++) {
			const index = firstRawIndex + offset;
			finalSentinel = `${thinking ? "thinking" : "assistant"}-${index}`;
			let delta = "";
			if (growing) {
				delta = code ? `// ${finalSentinel}\n` : `${finalSentinel} 中文 `;
				if (scenario === "dense") delta = `这是**中文**测试 \`${finalSentinel}\` 说明。\n`;
				if (scenario === "table") {
					delta = (body.length === 0 ? "| 项目 | 结果 |\n| --- | --- |\n" : "") + `| ${finalSentinel} | 中文 |\n`;
				}
				if (code && body.length === 0) delta = opening + delta;
				body += delta;
			}
			const message = {
				role: "assistant",
				content: thinking
					? [{ type: "thinking", thinking: finalSentinel }]
					: [{ type: "text", text: growing ? body : finalSentinel }],
				timestamp: index,
			} as AssistantMessage;
			if (growing) message.stopReason = "pending";
			delivery.publishLatest("message", {
				type: "message_update",
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
			});
		}
		const start = deliveryTimes && firstRawIndex >= 0 ? performance.now() : 0;
		scheduler.advanceBy(16);
		await delivery.flushLatest("message");
		const delivered = start ? performance.now() : 0;
		renderer.renderNow();
		if (deliveryTimes && renderTimes && firstRawIndex >= 0) {
			const index = firstRawIndex / RAW_PER_DELIVERY;
			renderTimes[index] = performance.now() - delivered;
			deliveryTimes[index] = delivered - start;
		}
	};
	const result = await profilePaced(name, deliveries, warmupDeliveries, runDelivery, () => {
		resetMetrics(metrics);
		instrumentation.reset();
		renderer.requestRenderCalls = 0;
		renderer.doRenderCalls = 0;
		terminal.frameWrites = 0;
		statsBefore = delivery.stats;
		snapshotsBefore = snapshotCount;
		promisesBefore = builtInListenerPromises;
	}, () => {
		const stats = delivery.stats;
		const render = instrumentation.snapshot();
		const rendered = component.render(120).join("\n");
		assert.ok(rendered.includes(finalSentinel), "missing final update");
		if (growing) {
			const oracle = new AssistantMessageComponent({
				role: "assistant", content: [{ type: "text", text: body }], stopReason: "stop",
			} as AssistantMessage, false, scenario === "code" || scenario === "mixed" ? { ...getMarkdownTheme(), highlightCode: source => source.split("\n") } : getMarkdownTheme(), "Thinking...", 1);
			assert.equal(rendered, oracle.render(120).join("\n"), "growing stream must match a fresh render");
			assert.equal(stats.delivered - statsBefore.delivered, deliveries);
			assert.equal(metrics.updateContentCalls, deliveries);
		}
		return {
			historyItems,
			...(growing && { sourceCodeUnits: body.length }),
			...(deliveryTimes && renderTimes && {
				render: distribution(Array.from(renderTimes)),
				renderWindows: Array.from({ length: Math.ceil(deliveries / 25) }, (_, i) => ({
					firstFrame: i * 25 + 1, ...distribution(Array.from(renderTimes.subarray(i * 25, i * 25 + 25))),
				})),
				dispatchAndFlushP95Ms: deliveryTimes.sort()[Math.ceil(deliveries * 0.95) - 1],
				renderToSynchronousSinkP95Ms: renderTimes.sort()[Math.ceil(deliveries * 0.95) - 1],
			}),
			coalescedUpdates: stats.coalesced - statsBefore.coalesced,
			deliveries: stats.delivered - statsBefore.delivered,
			snapshotCount: snapshotCount - snapshotsBefore,
			updateContentCalls: metrics.updateContentCalls,
			requestRenderCalls: renderer.requestRenderCalls,
			doRenderCalls: renderer.doRenderCalls,
			frameWrites: terminal.frameWrites,
			activeItemRenders: render.activeItemRenders,
			completedItemRenders: render.completedItemRenders,
			viewportItemVisits: render.viewportItemVisits,
			builtInListenerPromises: builtInListenerPromises - promisesBefore,
			finalSentinelCorrect: rendered.includes(finalSentinel) ? 1 : 0,
			finalHash: createHash("sha256").update(rendered).digest("hex"),
			legacyScheduleCalls: scheduler.legacyScheduleCalls,
			schedulerCallbackIdentities: scheduler.callbackIdentities,
			schedulerPendingTasks: scheduler.pendingTasks,
		};
	});
	if (scheduler.legacyScheduleCalls !== 0) throw new Error(`${name}: legacy scheduler path was used`);
	if (scheduler.callbackIdentities !== 1) {
		throw new Error(`${name}: expected one context-aware scheduler callback identity`);
	}
	if (scheduler.pendingTasks !== 0) throw new Error(`${name}: scheduler retained a pending task after flush`);
	await renderer.flushTerminalFrames();
	await delivery.dispose();
	if (renderer.paintedRows() === 0) throw new Error("benchmark renderer never painted a frame");
	await renderer.dispose({ preserveScreen: true });
	return result;
}

if (typeof globalThis.gc !== "function") throw new Error("tui-paced-real-leaf requires --expose-gc");
initTheme("dark");
const samplingInterval = readIntegerOption("--sampling-interval", 8_192);
const timingOnly = process.argv.includes("--timing-only");
const painted = process.argv.includes("--painted");
const shapeIndex = process.argv.indexOf("--shape");
const shape = shapeIndex === -1 ? undefined : process.argv[shapeIndex + 1];
if (shapeIndex !== -1 && (painted || process.argv.includes("--growing") || !shape)) {
	throw new Error("Use --shape prose|dense|table without --growing or --painted");
}
if (shape !== undefined && shape !== "prose" && shape !== "dense" && shape !== "table") throw new Error("Unknown --shape");
const growing = Boolean(shape) || painted || process.argv.includes("--growing");
const deliveries = readIntegerOption("--deliveries", growing ? 100 : 1_000);
const warmupDeliveries = readIntegerOption("--warmup-deliveries", growing ? 10 : 100);
const historyItems = readIntegerOption("--history-items", 5_000);
const fixtures = shape ? [
	await measureAssistant(`growing-${shape}`, shape, historyItems, deliveries, warmupDeliveries),
] : painted ? [
	await measureAssistant("prose-and-highlighted-js", "painted", historyItems, deliveries, warmupDeliveries),
] : growing ? [
	await measureAssistant("growing-prose", "prose", historyItems, deliveries, warmupDeliveries),
	await measureAssistant("growing-code", "code", historyItems, deliveries, warmupDeliveries),
	await measureAssistant("prose-and-code", "mixed", historyItems, deliveries, warmupDeliveries),
] : [
	await measureAssistant("assistant-plain-text", "replacement", historyItems, deliveries, warmupDeliveries),
	await measureAssistant("assistant-thinking", "thinking", historyItems, deliveries, warmupDeliveries),
];

process.stdout.write(`${JSON.stringify({
	schemaVersion: 1,
	benchmark: "tui-paced-assistant-leaf",
	allocationSampling: !timingOnly,
	commit: currentCommit(),
	modifiedInputs: benchmarkInputsModified(),
	node: process.version,
	platform: process.platform,
	arch: process.arch,
	rawPerDelivery: RAW_PER_DELIVERY,
	deliveries,
	historyItems,
	fixtures,
}, null, 2)}\n`);
