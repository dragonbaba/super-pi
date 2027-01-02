import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import type { HeadlessCaptureTerminal } from "../../tests/helpers/headless-capture-terminal.ts";
import { writeFileSync } from "node:fs";
import { constants, performance, PerformanceObserver, type PerformanceEntry } from "node:perf_hooks";
import type { AssistantMessage } from "@super-pi/ai/compat";
import { Agent } from "../../packages/agent/src/agent.ts";
import { AgentSession } from "../../packages/coding-agent/src/core/agent-session.ts";
import {
	createInteractiveTuiReference,
	InteractiveMode,
} from "../../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import {
	AssistantMessageComponent,
	type AssistantMessageAllocationMetrics,
} from "../../packages/coding-agent/src/modes/interactive/components/assistant-message.ts";
import { ToolExecutionComponent } from "../../packages/coding-agent/src/modes/interactive/components/tool-execution.ts";
import { createMermaidMarkdownTransformer } from "../../packages/coding-agent/src/modes/interactive/components/mermaid.ts";
import { getMarkdownTheme, initTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { RetainedContainer } from "../../packages/tui/src/components/retained-item.ts";
import type { Terminal } from "../../packages/tui/src/terminal.ts";
import type { TUI } from "../../packages/tui/src/tui.ts";
import { TuiAltScreen } from "../../packages/tui/src/tui-alt-screen.ts";
import { currentCommit, readIntegerOption } from "./benchmark.ts";

interface SamplingNode {
	callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
	selfSize: number;
	children?: SamplingNode[];
}
interface PerformanceGcEntry extends PerformanceEntry { detail?: { kind?: number } }
interface AllocationSite { bytes: number; functionName: string; url: string; line: number; column: number }
const samplingInterval = readIntegerOption("--sampling-interval", 8_192);
const instrumentComponents = process.argv.includes("--instrument-components");
function readStringOption(name: string): string | undefined {
	const index = process.argv.indexOf(name);
	return index < 0 ? undefined : process.argv[index + 1];
}
type BenchEvent = { type: string; [key: string]: unknown };
type ModeHarness = { handleEvent(event: BenchEvent): void | Promise<void> };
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
type AgentHarness = {
	activeRun: { abortController: AbortController };
	eventDelivery: {
		publishLatest(key: string, event: BenchEvent): void;
		flushLatest(key: string): Promise<void>;
		stats: { received: number; coalesced: number; delivered: number };
	};
};

let activeMode: ModeHarness | undefined;
let activeObserverSession: SessionHarness;
function deliverSessionEvent(event: BenchEvent): void | Promise<void> { return activeMode!.handleEvent(event); }
function deliverObserverEvent(event: BenchEvent): void { activeObserverSession._handleAgentObserverEvent(event); }
function publishNoopExtensionObserver(): void {}
function failOnListenerRejection(error: unknown): never { throw error; }
function throwUnusedStream(): never { throw new Error("stream function is not used by the real-leaf benchmark"); }

class NoopTerminal implements Terminal {
	readonly kittyProtocolActive = false;
	columns = 120;
	rows = 40;
	private frameWriteCompletion: ((generation: number, error?: Error) => void) | undefined;
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
	setFrameWriteCompletionListener(listener: ((generation: number, error?: Error) => void) | undefined): void {
		this.frameWriteCompletion = listener;
	}
	writeFrame(_data: string, generation: number): void { this.frameWriteCompletion?.(generation); }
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
	paintedRows(): number { return (this as unknown as { previousScreen: string[] }).previousScreen.length; }
	requestRenderCalls = 0;
	override requestRender(force = false): void {
		this.requestRenderCalls++;
		super.requestRender(force);
	}
}

function createSession(mode: ModeHarness): SessionHarness {
	activeMode = mode;
	const session = Object.create(AgentSession.prototype) as SessionHarness;
	session._eventListeners = [{
		listener: deliverSessionEvent,
		criticalAgentEnd: false,
		observeRejection: failOnListenerRejection,
	}];
	session._extensionObserverDelivery = { publishLatest: publishNoopExtensionObserver };
	return session;
}

function createObserverAgent(session: SessionHarness): {
	delivery: AgentHarness["eventDelivery"];
	unsubscribe: () => void;
} {
	activeObserverSession = session;
	const agent = new Agent({ streamFn: throwUnusedStream as never });
	const harness = agent as unknown as AgentHarness;
	harness.activeRun = { abortController: new AbortController() };
	const unsubscribe = agent.subscribeObserver(deliverObserverEvent as never, { minIntervalMs: 0 });
	return { delivery: harness.eventDelivery, unsubscribe };
}

function allocationSites(head: SamplingNode): { sampledBytes: number; top: AllocationSite[] } {
	const sites = new Map<string, AllocationSite>();
	let sampledBytes = 0;
	const pending = [head];
	while (pending.length > 0) {
		const node = pending.pop()!;
		if (node.selfSize > 0) {
			sampledBytes += node.selfSize;
			const frame = node.callFrame;
			const key = `${frame.url}\0${frame.lineNumber}\0${frame.columnNumber}\0${frame.functionName}`;
			const existing = sites.get(key);
			if (existing) existing.bytes += node.selfSize;
			else sites.set(key, {
				bytes: node.selfSize,
				functionName: frame.functionName || "(anonymous)",
				url: frame.url,
				line: frame.lineNumber + 1,
				column: frame.columnNumber + 1,
			});
		}
		if (node.children) for (const child of node.children) pending.push(child);
	}
	return { sampledBytes, top: [...sites.values()].sort((left, right) => right.bytes - left.bytes).slice(0, 20) };
}

function percentile(sorted: readonly number[], ratio: number): number {
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1))] ?? 0;
}

async function profileUpdates(
	name: string,
	updates: number,
	warmup: number,
	update: (index: number) => void,
	metrics: () => Record<string, unknown>,
): Promise<unknown> {
	for (let index = 0; index < warmup; index++) update(index);
	globalThis.gc!();
	globalThis.gc!();
	const heapBefore = process.memoryUsage().heapUsed;
	let minorGcCount = 0;
	let majorGcCount = 0;
	let totalGcDurationMs = 0;
	const gcObserver = new PerformanceObserver((list) => {
		for (const rawEntry of list.getEntries()) {
			const entry = rawEntry as PerformanceGcEntry;
			totalGcDurationMs += entry.duration;
			if (entry.detail?.kind === constants.NODE_PERFORMANCE_GC_MINOR) minorGcCount++;
			else if (entry.detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR) majorGcCount++;
		}
	});
	gcObserver.observe({ entryTypes: ["gc"] });
	const inspector = new Session();
	inspector.connect();
	await inspector.post("HeapProfiler.enable");
	await inspector.post("HeapProfiler.startSampling", {
		samplingInterval,
		includeObjectsCollectedByMajorGC: true,
		includeObjectsCollectedByMinorGC: true,
	});
	const batchSize = 100;
	const durations = new Array<number>(Math.ceil(updates / batchSize));
	let completed = 0;
	let sampledPeakHeap = heapBefore;
	const startCpu = process.cpuUsage();
	for (let batch = 0; completed < updates; batch++) {
		const count = Math.min(batchSize, updates - completed);
		const started = performance.now();
		for (let offset = 0; offset < count; offset++) update(completed + offset + warmup);
		durations[batch] = (performance.now() - started) / count;
		completed += count;
		sampledPeakHeap = Math.max(sampledPeakHeap, process.memoryUsage().heapUsed);
	}
	const cpu = process.cpuUsage(startCpu);
	const stopped = await inspector.post("HeapProfiler.stopSampling");
	await inspector.post("HeapProfiler.disable");
	inspector.disconnect();
	await new Promise<void>((resolve) => setTimeout(resolve, 50));
	gcObserver.disconnect();
	const heapAfter = process.memoryUsage().heapUsed;
	globalThis.gc!();
	globalThis.gc!();
	const controlledGcAfter = process.memoryUsage().heapUsed;
	const sampled = allocationSites(stopped.profile.head as SamplingNode);
	const sortedDurations = durations.slice().sort((left, right) => left - right);
	return {
		name,
		updates,
		warmup,
		metrics: {
			processCpuMicros: cpu.user + cpu.system,
			sampledPeakHeap,
			cpuP50MsPerUpdate: percentile(sortedDurations, 0.5),
			cpuP95MsPerUpdate: percentile(sortedDurations, 0.95),
			sampledAllocationBytes: sampled.sampledBytes,
			sampledAllocationBytesPerUpdate: sampled.sampledBytes / updates,
			minorGcCount,
			majorGcCount,
			totalGcDurationMs,
			heapBefore,
			heapAfter,
			controlledGcAfter,
			controlledGcHeapDeltaBytes: controlledGcAfter - heapBefore,
			...metrics(),
		},
		topAllocationSites: sampled.top,
	};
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

function resetAssistantMetrics(metrics: AssistantMessageAllocationMetrics): void {
	metrics.updateContentCalls = 0;
	metrics.contentScans = 0;
	metrics.slotRecordObjects = 0;
	metrics.markdownInstances = 0;
	metrics.spacerInstances = 0;
	metrics.textInstances = 0;
	metrics.currentSpacers = 0;
	metrics.spacerHwm = 0;
}

function createSpacerLifecycleMessage(count: number, stopReason: AssistantMessage["stopReason"] = "pending"): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (count > 0) {
		for (let index = 1; index < count; index++) {
			content.push({ type: "thinking", thinking: `thinking-${index}` });
			content.push({ type: "text", text: `text-${index}` });
		}
		if (count === 1) content.push({ type: "text", text: "single" });
	}
	return { role: "assistant", content, stopReason, timestamp: 0 } as AssistantMessage;
}

function createRenderer(terminal: Terminal): { renderer: InstrumentedAltScreen; reference: TUI; transcript: RetainedContainer } {
	const renderer = new InstrumentedAltScreen(terminal, false, undefined, { mouse: false });
	renderer.start();
	const transcript = new RetainedContainer();
	renderer.addChild(transcript);
	const reference = createInteractiveTuiReference(() => renderer);
	return { renderer, reference, transcript };
}

function getMarkdownStats(component: AssistantMessageComponent): { parserTokenCount: number; incrementalReuseCount: number } {
	const slots = (component as unknown as { streamingMarkdownSlots: Map<number, { markdown: {
		getLastParserTokenCount?: () => number;
		getLastIncrementalReuseCount?: () => number;
	} }> }).streamingMarkdownSlots;
	let parserTokenCount = 0;
	let incrementalReuseCount = 0;
	for (const slot of slots.values()) {
		parserTokenCount += slot.markdown.getLastParserTokenCount?.() ?? 0;
		incrementalReuseCount += slot.markdown.getLastIncrementalReuseCount?.() ?? 0;
	}
	return { parserTokenCount, incrementalReuseCount };
}

async function measureAssistantFixture(
	name: string,
	updates: number,
	warmup: number,
	contentForUpdate: (index: number) => AssistantMessage["content"],
	capture?: HeadlessCaptureTerminal,
): Promise<unknown> {
	const { renderer, reference, transcript } = createRenderer(capture ?? new NoopTerminal());
	const metrics = createAssistantMetrics();
	let modeReads = 0;
	const transformers = assistantTransform === "none" ? [] : [createMermaidMarkdownTransformer({
		getMode: () => { modeReads++; return assistantTransform === "off" ? "off" : "streaming"; }, theme,
	})];
	let extensionCalls = 0;
	if (assistantTransform === "dynamic") transformers.push(markdown => { extensionCalls++; return markdown; });
	const component = new AssistantMessageComponent(
		undefined,
		false,
		getMarkdownTheme(),
		"Thinking...",
		1,
		transformers,
		instrumentComponents ? metrics : undefined,
	);
	const retained = transcript.addRetainedChild(component, { id: "assistant", version: 0 });
	const toolComponent = new ToolExecutionComponent("allocation-tool", "mixed-tool", {}, {}, undefined, reference, process.cwd());
	const interactive = Object.create(InteractiveMode.prototype) as ModeHarness & Record<string, unknown>;
	Object.assign(interactive, {
		isInitialized: true,
		footer: { invalidate(): void {} },
		streamingComponent: component,
		streamingMessage: undefined,
		streamingItem: retained,
		streamingItemVersion: 0,
		pendingTools: new Map([["mixed-tool", toolComponent]]),
		streamedToolIds: new Set(["mixed-tool"]),
		deferredReadExecutions: new Map(),
		deferredReadPlaceholders: new Map(),
		chatContainer: transcript,
		ui: reference,
	});
	const session = createSession(interactive);
	const update = (index: number): void => {
		const message = {
			role: "assistant",
			content: contentForUpdate(index),
			stopReason: "pending",
			timestamp: index,
		} as AssistantMessage;
		session._emit({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "", partial: message },
		});
		renderer.renderNow();
	};
	if (capture) {
		try {
			return await verifyFrameSequence(capture, update, warmup, updates);
		} finally {
			activeMode = undefined;
			await renderer.dispose({ preserveScreen: true });
		}
	}
	const observerAgent = createObserverAgent(session);
	for (let index = 0; index < warmup; index++) update(index);
	const allocationMetricsAvailable = metrics.updateContentCalls > 0;
	resetAssistantMetrics(metrics);
	modeReads = 0;
	extensionCalls = 0;
	renderer.requestRenderCalls = 0;
	const result = await profileUpdates(name, updates, 0, update, () => ({
		assistantTransform,
		modeReads,
		extensionCalls,
		updateContentCalls: metrics.updateContentCalls,
		contentScans: metrics.contentScans,
		slotRecordObjects: metrics.slotRecordObjects,
		markdownInstancesCreated: metrics.markdownInstances,
		spacerInstancesCreated: metrics.spacerInstances,
		textInstancesCreated: metrics.textInstances,
		currentSpacers: metrics.currentSpacers,
		spacerHwm: metrics.spacerHwm,
		requestRenderCalls: renderer.requestRenderCalls,
		allocationMetricsAvailable,
		...getMarkdownStats(component),
	}));
	const observerStatsBefore = observerAgent.delivery.stats;
	for (let index = 0; index < updates; index++) {
		const message = {
			role: "assistant",
			content: contentForUpdate(index + updates + warmup),
			stopReason: "pending",
			timestamp: index,
		} as AssistantMessage;
		observerAgent.delivery.publishLatest("message", {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "", partial: message },
		});
	}
	await observerAgent.delivery.flushLatest("message");
	const observerStatsAfter = observerAgent.delivery.stats;
	observerAgent.unsubscribe();
	if (renderer.paintedRows() === 0) throw new Error("benchmark renderer never painted a frame");
	await renderer.dispose({ preserveScreen: true });
	return {
		...(result as Record<string, unknown>),
		warmup,
		fullObserverChain: {
			rawUpdates: observerStatsAfter.received - observerStatsBefore.received,
			coalescedUpdates: observerStatsAfter.coalesced - observerStatsBefore.coalesced,
			deliveries: observerStatsAfter.delivered - observerStatsBefore.delivered,
			productionSnapshot: true,
			productionAgentSessionBridge: true,
			productionInteractiveModeHandler: true,
		},
	};
}

async function verifyFrameSequence(
	capture: HeadlessCaptureTerminal,
	update: (index: number) => void,
	warmup: number,
	updates: number,
): Promise<{ framesReceived: number; framesVerified: number }> {
	const expected = ["", " first", "", " one", " second", "", " two", " third", "", ""];
	let framesVerified = 0;
	for (let frame = 0; frame < warmup + updates; frame++) {
		const warming = frame < warmup;
		const index = warming ? frame : frame - warmup;
		const label = `${warming ? "warmup" : "measured"} frame ${index + 1} (terminal frame ${frame + 1})`;
		update(index);
		// Apply the incremental write to the same terminal before issuing the next update.
		await capture.flush();
		assert.equal(capture.framesReceived, frame + 1, `${label}: frame count`);
		expected[9] = ` 尾部-${index & 7}`;
		const visible = capture.viewportLines().map(line => line.trimEnd());
		while (visible.at(-1) === "") visible.pop();
		assert.deepEqual(visible, expected, `${label}: visible output`);
		framesVerified++;
	}
	return { framesReceived: capture.framesReceived, framesVerified };
}

if (typeof globalThis.gc !== "function") throw new Error("tui-real-leaf-allocations requires --expose-gc");
initTheme("dark");
const updates = readIntegerOption("--updates", 20_000);
const warmup = readIntegerOption("--warmup", 5_000);
const structuralUpdates = readIntegerOption("--structural-updates", 100_000);
const selectedAssistantFixture = readStringOption("--assistant-fixture");
const assistantTransform = readStringOption("--assistant-transform") ?? "none";
if (!["none", "off", "streaming", "dynamic"].includes(assistantTransform)) {
	throw new Error("Choose --assistant-transform none, off, streaming or dynamic");
}
const validAssistantFixtures = new Set([
	"plain-streaming-text",
	"append-growing-markdown",
	"code-block-json",
	"cjk-emoji",
	"thinking-block",
	"text-toolcall-mixed",
	"alternating-tail",
]);
if (selectedAssistantFixture && !validAssistantFixtures.has(selectedAssistantFixture)) {
	throw new Error(`Unknown --assistant-fixture: ${selectedAssistantFixture}`);
}
let growingMarkdown = "";
const assistantResults: unknown[] = [];
if (!selectedAssistantFixture || selectedAssistantFixture === "plain-streaming-text") {
	assistantResults.push(await measureAssistantFixture("plain-streaming-text", updates, warmup, (index) => [
		{ type: "text", text: `plain-${index & 7}` },
	]));
}
if (!selectedAssistantFixture || selectedAssistantFixture === "append-growing-markdown") {
	assistantResults.push(await measureAssistantFixture("append-growing-markdown", updates, warmup, () => {
		growingMarkdown = growingMarkdown.length >= 4096 ? "# x" : `${growingMarkdown}x`;
		return [{ type: "text", text: growingMarkdown }];
	}));
}
if (!selectedAssistantFixture || selectedAssistantFixture === "code-block-json") {
	assistantResults.push(await measureAssistantFixture("code-block-json", updates, warmup, (index) => [
		{ type: "text", text: `\`\`\`json\n{\"value\":${index & 15}}\n\`\`\`` },
	]));
}
if (!selectedAssistantFixture || selectedAssistantFixture === "cjk-emoji") {
	assistantResults.push(await measureAssistantFixture("cjk-emoji", updates, warmup, (index) => [
		{ type: "text", text: `中文🙂e\u0301-${index & 7}` },
	]));
}
if (!selectedAssistantFixture || selectedAssistantFixture === "thinking-block") {
	assistantResults.push(await measureAssistantFixture("thinking-block", updates, warmup, (index) => [
		{ type: "thinking", thinking: `thinking-${index & 7}` },
	]));
}
function alternatingTail(index: number): AssistantMessage["content"] {
	return [
		{ type: "thinking", thinking: "first" }, { type: "text", text: "**one**" },
		{ type: "thinking", thinking: "second" }, { type: "text", text: "two" },
		{ type: "thinking", thinking: "third" }, { type: "text", text: `尾部-${index & 7}` },
	];
}
if (selectedAssistantFixture === "alternating-tail") {
	assistantResults.push(await measureAssistantFixture("alternating-tail", updates, warmup, alternatingTail));
}
if (!selectedAssistantFixture || selectedAssistantFixture === "text-toolcall-mixed") {
	assistantResults.push(await measureAssistantFixture("text-toolcall-mixed", updates, warmup, (index) => [
		{ type: "text", text: `text-${index & 7}` },
		{ type: "toolCall", id: "mixed-tool", name: "allocation-tool", arguments: { value: index & 7 } },
	]));
}

const structuralAssistantMetrics = createAssistantMetrics();
const structuralAssistant = new AssistantMessageComponent(
	undefined,
	false,
	getMarkdownTheme(),
	"Thinking...",
	1,
	[],
	structuralAssistantMetrics,
);
const structuralMessage = {
	role: "assistant",
	content: [{ type: "text", text: "constant" }],
	timestamp: 0,
} as AssistantMessage;
structuralAssistant.updateContent(structuralMessage, true);
const structuralState = structuralAssistant as unknown as {
	contentContainer: { children: unknown[] };
	streamingMarkdownSlots: Map<number, unknown>;
	nextStreamingMarkdownSlots: Map<number, unknown>;
};
const structuralChildren = structuralState.contentContainer.children;
const firstStreamingMap = structuralState.streamingMarkdownSlots;
const secondStreamingMap = structuralState.nextStreamingMarkdownSlots;
let childrenIdentityStable = true;
let mapIdentitiesStable = true;
resetAssistantMetrics(structuralAssistantMetrics);
const structuralStarted = performance.now();
for (let index = 0; index < structuralUpdates; index++) {
	structuralAssistant.updateContent(structuralMessage, true);
	if (structuralState.contentContainer.children !== structuralChildren) childrenIdentityStable = false;
	if (
		(structuralState.streamingMarkdownSlots !== firstStreamingMap && structuralState.streamingMarkdownSlots !== secondStreamingMap) ||
		(structuralState.nextStreamingMarkdownSlots !== firstStreamingMap && structuralState.nextStreamingMarkdownSlots !== secondStreamingMap)
	) {
		mapIdentitiesStable = false;
	}
}
const structuralElapsedMs = performance.now() - structuralStarted;

const spacerLifecycleMetrics = createAssistantMetrics();
const spacerLifecycleAssistant = new AssistantMessageComponent(
	undefined,
	false,
	getMarkdownTheme(),
	"Thinking...",
	1,
	[],
	spacerLifecycleMetrics,
);
spacerLifecycleAssistant.updateContent(createSpacerLifecycleMessage(1), true);
spacerLifecycleAssistant.updateContent(createSpacerLifecycleMessage(1_000), true);
spacerLifecycleAssistant.updateContent(createSpacerLifecycleMessage(2), true);
const spacersAfterShrink = spacerLifecycleMetrics.currentSpacers;
spacerLifecycleAssistant.updateContent(createSpacerLifecycleMessage(0, "stop"), false);

// Run the exact update sequence again on a fresh emulator only after all performance measurements.
if (process.argv.includes("--verify-output")) {
	assert.equal(selectedAssistantFixture, "alternating-tail", "--verify-output requires --assistant-fixture alternating-tail");
	const { HeadlessCaptureTerminal } = await import("../../tests/helpers/headless-capture-terminal.ts");
	const capture = new HeadlessCaptureTerminal(120, 40);
	try {
		Object.assign(assistantResults[0] as object,
			await measureAssistantFixture("alternating-tail", updates, warmup, alternatingTail, capture));
	} finally {
		capture.dispose();
	}
}

const output = `${JSON.stringify({
	schemaVersion: 1,
	benchmark: "tui-assistant-leaf-allocations",
	commit: currentCommit(),
	node: process.version,
	platform: process.platform,
	arch: process.arch,
	samplingInterval,
	structuralGate: {
		updates: structuralUpdates,
		updateContentCalls: structuralAssistantMetrics.updateContentCalls,
		slotRecordObjects: structuralAssistantMetrics.slotRecordObjects,
		markdownInstancesCreated: structuralAssistantMetrics.markdownInstances,
		spacerInstancesCreated: structuralAssistantMetrics.spacerInstances,
		textInstancesCreated: structuralAssistantMetrics.textInstances,
		elapsedMs: structuralElapsedMs,
		mapIdentityCount: mapIdentitiesStable ? 2 : -1,
		childrenIdentityStable,
	},
	spacerLifecycle: {
		currentSpacers: spacerLifecycleMetrics.currentSpacers,
		spacerHwm: spacerLifecycleMetrics.spacerHwm,
		spacersAfterShrink,
		spacersAfterFinal: spacerLifecycleMetrics.currentSpacers,
	},
	fixtures: [		{
			name: "production-assistant-markdown-stream",
			coverage: {
				productionAgentSessionEmit: true,
				productionInteractiveModeHandler: true,
				fullRuntimeConstruction: false,
				realStableReference: true,
				realAssistantComponent: true,
				realMarkdown: true,
				realViewport: true,
				realFrameQueue: true,
			},
			results: assistantResults,
		},
	],
}, null, 2)}\n`;
const outputPath = readStringOption("--output");
if (outputPath) writeFileSync(outputPath, output, "utf8");
else process.stdout.write(output);
