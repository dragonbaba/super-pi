import assert from "node:assert/strict";
import test from "node:test";
import { RELEASE_COMPONENT_RENDER_CACHE } from "../packages/tui/src/component-cache.ts";
import {
	RetainedContainer,
	RetainedItem,
	type RetainedRenderContext,
} from "../packages/tui/src/components/retained-item.ts";
import { TuiRenderInstrumentation } from "../packages/tui/src/render-instrumentation.ts";
import type { Component } from "../packages/tui/src/tui.ts";
import { Image } from "../packages/tui/src/components/image.ts";
import { registerKittyImageMetadata, setCapabilities, setCellDimensions } from "../packages/tui/src/terminal-image.ts";
import { TuiAltScreen } from "../packages/tui/src/tui-alt-screen.ts";
import { FakeTerminal } from "./helpers/runtime-instrumentation.ts";

class MutableLine implements Component {
	renderCalls = 0;
	invalidations = 0;
	value: string;

	constructor(value: string) {
		this.value = value;
	}

	render(width: number): string[] {
		this.renderCalls++;
		return [`${this.value}:${width}`];
	}

	invalidate(): void {
		this.invalidations++;
	}
}

interface RawRetainedViewportRecord {
	component: Component;
	kittySpanLines?: readonly string[];
}

interface RawRetainedContainer {
	viewportRecords: RawRetainedViewportRecord[];
}

function passthrough(value: string): string {
	return value;
}

test("active snapshots update changed rows only, including reused component arrays and cropped images", () => {
	registerKittyImageMetadata({ imageId: 7704, columns: 4, rows: 3, widthPx: 40, heightPx: 30 });
	const image = "\x1b_Ga=T,i=7704,r=3;data\x1b\\";
	const rows = ["first", "second", "", "", "last"];
	const transcript = new RetainedContainer();
	const item = transcript.addRetainedChild({ render: () => rows, invalidate() {} }, { id: "live", version: 0 });
	assert.equal(transcript.renderViewportTail(40, 3).leadingKittyImage, undefined);
	const raw = item as unknown as { activeLineSnapshot: string[] };
	const writes: string[] = [];
	raw.activeLineSnapshot = new Proxy(raw.activeLineSnapshot, {
		set(target, key, value) {
			if (key !== "length") writes.push(String(key));
			return Reflect.set(target, key, value);
		},
	});
	rows[1] = image;
	item.advanceVersion();
	assert.deepEqual(transcript.renderViewportTail(40, 3).leadingKittyImage, { line: image, absoluteRow: 1 });
	assert.deepEqual(writes, ["1"]);
	rows[1] = "replaced";
	rows.push("more");
	item.advanceVersion();
	assert.equal(transcript.renderViewportTail(40, 3).leadingKittyImage, undefined);
	assert.deepEqual(raw.activeLineSnapshot, rows);
	rows.length = 2;
	item.advanceVersion();
	transcript.renderViewportTail(40, 3);
	assert.deepEqual(raw.activeLineSnapshot, rows);
	transcript[RELEASE_COMPONENT_RENDER_CACHE]();
	assert.equal(item.activeSnapshotLineCount, 0);
});

test("stable viewport skips traversal of empty prepared records", t => {
	const transcript = new RetainedContainer();
	transcript.addRetainedChild(new MutableLine("stable"), { id: "stable", version: 1, completed: true });
	const expected = transcript.renderViewportTail(80, 1).lines;
	const { preparedViewportRecords } = transcript as unknown as { preparedViewportRecords: Set<unknown> };
	assert.equal(preparedViewportRecords.size, 0);
	const iterate = t.mock.method(preparedViewportRecords, Symbol.iterator);
	const clear = t.mock.method(preparedViewportRecords, "clear");
	for (let frame = 0; frame < 10; frame++) {
		assert.deepEqual(transcript.renderViewportTail(80, 1).lines, expected);
	}
	assert.equal(iterate.mock.callCount(), 0);
	assert.equal(clear.mock.callCount(), 0);
	assert.equal(transcript.getRetainedLifecycleReferenceCounts().preparedLineReferences, 0);
});

test("active updates do not rerender 5,000 completed transcript items", () => {
	const instrumentation = new TuiRenderInstrumentation();
	const transcript = new RetainedContainer({ instrumentation });
	for (let index = 0; index < 5_000; index++) {
		transcript.addRetainedChild(new MutableLine(`history-${index}`), {
			id: `history-${index}`,
			version: 1,
			completed: true,
		});
	}
	const activeComponent = new MutableLine("active-0");
	const active = transcript.addRetainedChild(activeComponent, {
		id: "active",
		version: 0,
		completed: false,
	});

	assert.equal(transcript.render(120).length, 5_001);
	instrumentation.reset();
	activeComponent.value = "active-1";
	active.updateVersion(1);
	assert.equal(transcript.render(120).at(-1), "active-1:120");

	assert.deepEqual(instrumentation.snapshot(), {
		rootRenders: 0,
		transcriptItemRenders: 1,
		completedItemRenders: 0,
		activeItemRenders: 1,
		generatedLines: 0,
		visibleLines: 0,
		overlayRenders: 0,
		overlayComposedLines: 0,
		overlayStringRepeatCalls: 0,
		overlayStringRepeatBytes: 0,
		selectionRowsVisited: 0,
		selectionComposedLines: 0,
		terminalDiffLines: 0,
		terminalBytes: 0,
		pendingRenderRequestHighWaterMark: 0,
		terminalFrameQueueHighWaterMark: 0,
		terminalActiveWriteHighWaterMark: 0,
		terminalPendingFrameHighWaterMark: 0,
		terminalFramesReplaced: 0,
		terminalFrameWriteErrors: 0,
		physicalTerminalFrameWrites: 0,
		frameStringsGenerated: 0,
		frameStringUtf8BytesGenerated: 0,
		maximumFrameUtf8Bytes: 0,
		activeFrameUtf8Bytes: 0,
		pendingFrameUtf8Bytes: 0,
		retainedCacheHits: 5_000,
		retainedCacheMisses: 0,
		viewportItemVisits: 0,
		viewportLineArrays: 0,
		viewportComposedLines: 0,
		viewportCopiedLines: 0,
		viewportTargetHeightLookupProbes: 0,
		viewportBlockLookupProbes: 0,
		mutationEventWrites: 1,
		fullHistoryFallbacks: 0,
		cursorScannedLines: 0,
		altLayoutNodesVisited: 0,
		altLayoutBoxObjects: 0,
		altLayoutRectObjects: 0,
		altLayoutClipObjects: 0,
		altLayoutRenderCacheLookupProbes: 0,
		altLayoutRenderCacheRecordCount: 0,
		altLayoutRenderCacheIndexActivations: 0,
		altLayoutRenderCacheWidthVariantBypasses: 0,
		altLayoutScreenArraysCreated: 0,
		altLayoutFullViewportArrayCopies: 0,
		altLayoutStringRepeatCalls: 0,
		altLayoutStringRepeatBytes: 0,
		altLayoutPaintBoxCalls: 0,
		altLayoutChildRenderCalls: 0,
		altLayoutFullWidthRowCacheHits: 0,
		altLayoutCachedSourceCodeUnits: 0,
		altLayoutCachedPaintedCodeUnits: 0,
		altLayoutMaximumCachedRowCodeUnits: 0,
		altLayoutRowCacheRejectedBySize: 0,
	});
});

test("retained children preserve the original component identity", () => {
	const transcript = new RetainedContainer();
	const assistant = new MutableLine("assistant");
	const retained = transcript.addRetainedChild(assistant, {
		id: "assistant",
		version: 1,
		completed: true,
	});

	assert.equal(transcript.children[0], assistant);
	assert.equal(transcript.children.indexOf(assistant), 0);
	const inserted = new MutableLine("tool");
	transcript.children.splice(transcript.children.indexOf(assistant), 0, inserted);
	assert.deepEqual(transcript.children, [inserted, assistant]);

	transcript.removeChild(assistant);
	assert.equal(retained.released, true);
	assert.deepEqual(transcript.children, [inserted]);
});

test("invalid retained metadata does not partially append the original child", () => {
	const transcript = new RetainedContainer();
	const component = new MutableLine("invalid");
	assert.throws(
		() => transcript.addRetainedChild(component, { id: "invalid", version: -1, completed: true }),
		/non-negative safe integer/,
	);
	assert.deepEqual(transcript.children, []);
	assert.equal(transcript.getRetainedStats().retainedItems, 0);
});

test("50,000 retained items preserve output while only the active renderer changes", () => {
	const instrumentation = new TuiRenderInstrumentation();
	const transcript = new RetainedContainer({ instrumentation });
	for (let index = 0; index < 50_000; index++) {
		transcript.addRetainedChild(new MutableLine(String(index)), {
			id: String(index),
			version: 1,
			completed: true,
		});
	}
	const activeComponent = new MutableLine("active-0");
	const active = transcript.addRetainedChild(activeComponent, { id: "active", version: 0 });
	const baseline = transcript.render(80);
	instrumentation.reset();
	activeComponent.value = "active-1";
	active.updateVersion(1);
	const updated = transcript.render(80);

	assert.deepEqual(updated.slice(0, -1), baseline.slice(0, -1));
	assert.equal(updated.at(-1), "active-1:80");
	assert.equal(instrumentation.snapshot().completedItemRenders, 0);
	assert.equal(instrumentation.snapshot().retainedCacheHits, 50_000);
});

test("retained cache keys cover width and presentation versions without retaining old widths", () => {
	const instrumentation = new TuiRenderInstrumentation();
	const context: RetainedRenderContext = {
		themeVersion: 1,
		rendererVersion: 1,
		expandVersion: 1,
		settingsVersion: 1,
	};
	const component = new MutableLine("stable");
	const item = new RetainedItem(component, {
		id: "stable",
		version: 7,
		completed: true,
		instrumentation,
		getContext: () => context,
	});

	assert.deepEqual(item.render(80), ["stable:80"]);
	assert.deepEqual(item.render(80), ["stable:80"]);
	assert.equal(component.renderCalls, 1);
	assert.deepEqual(item.render(100), ["stable:100"]);
	assert.equal(item.cachedWidth, 100);
	assert.equal(item.cachedLineCount, 1);

	context.themeVersion++;
	item.render(100);
	context.rendererVersion++;
	item.render(100);
	context.expandVersion++;
	item.render(100);
	context.settingsVersion++;
	item.render(100);
	assert.equal(component.renderCalls, 6);
	assert.equal(instrumentation.snapshot().retainedCacheHits, 1);
});

test("removing transient tail tools keeps measured history and releases the last height block", () => {
	const transcript = new RetainedContainer();
	for (let i = 0; i < 256; i++) transcript.addRetainedChild(new MutableLine(String(i)), { id: String(i), version: 0, completed: true });
	const baseline = transcript.renderViewportTail(80, 2);
	const original = transcript.getViewportIndexStats();
	const blocks = (transcript as any).viewportBlockHeights;
	const first = new MutableLine("first"), second = new MutableLine("second");
	const item = transcript.addRetainedChild(first, { id: "first", version: 0 });
	transcript.addRetainedChild(second, { id: "second", version: 0 });
	assert.equal(transcript.renderViewportTail(80, 2).totalHeight, baseline.totalHeight + 2);
	transcript.removeChild(second);
	assert.equal(transcript.renderViewportTail(80, 2).totalHeight, baseline.totalHeight + 1);
	item.advanceVersion();
	transcript.removeChild(first);
	assert.equal(item.released, true);
	assert.deepEqual(transcript.getViewportIndexStats(), original);
	assert.equal((transcript as any).viewportBlockHeights, blocks);
	const remaining = transcript.renderViewportTail(80, 2);
	assert.equal(remaining.measuredItems, 0);
	assert.deepEqual(remaining.lines, baseline.lines);
});

test("completion freezes logical version and removal releases retained resources", () => {
	const transcript = new RetainedContainer();
	const component = new MutableLine("active");
	const item = transcript.addRetainedChild(component, { id: "active", version: 1 });
	item.updateVersion(2);
	item.complete();
	item.render(80);
	assert.throws(() => item.updateVersion(3), /completed retained item/i);
	assert.equal(item.completedVersion, 2);
	assert.equal(item.cachedLineCount, 1);

	transcript.removeChild(component);
	assert.equal(item.released, true);
	assert.equal(item.component, undefined);
	assert.equal(item.cachedLineCount, 0);
	assert.throws(() => item.render(80), /released retained item/i);

	const another = transcript.addRetainedChild(new MutableLine("another"), {
		id: "another",
		version: 1,
		completed: true,
	});
	another.render(80);
	assert.deepEqual(transcript.getRetainedStats(), {
		retainedItems: 1,
		completedItems: 1,
		activeItems: 0,
		cachedItems: 1,
		cachedLines: 1,
		estimatedCachedBytes: 10,
	});
	transcript.clear();
	assert.equal(another.released, true);
	assert.deepEqual(transcript.getRetainedStats(), {
		retainedItems: 0,
		completedItems: 0,
		activeItems: 0,
		cachedItems: 0,
		cachedLines: 0,
		estimatedCachedBytes: 0,
	});
});

test("invalidate reaches an image component and refreshes Kitty cell-dimension output", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	setCellDimensions({ widthPx: 10, heightPx: 20 });
	try {
		const image = new Image("AA==", "image/png", { fallbackColor: (value) => value }, { maxWidthCells: 10 }, {
			widthPx: 100,
			heightPx: 100,
		});
		const transcript = new RetainedContainer();
		transcript.addRetainedChild(image, { id: "image", version: 1, completed: true });
		const initial = transcript.render(20);
		assert.equal(transcript.getContentHeight(20), initial.length);
		setCellDimensions({ widthPx: 5, heightPx: 20 });
		transcript.invalidate();
		const viewport = transcript.renderViewportTail(20, 20);
		const resized = image.render(20);
		assert.equal(viewport.totalHeight, resized.length);
		assert.deepEqual(viewport.lines, resized.slice(-20));
		assert.notEqual(resized.length, initial.length);
		assert.match(resized[0] ?? "", /^\u001b_G/);
	} finally {
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
	}
});

test("released retained viewport indexes rebuild golden without changing logical ownership", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	setCellDimensions({ widthPx: 10, heightPx: 20 });
	try {
		function createFixture(): {
			transcript: RetainedContainer;
			firstItem: RetainedItem;
			firstComponent: Component;
			activeItem: RetainedItem;
			activeComponent: MutableLine;
		} {
			const transcript = new RetainedContainer();
			const image = new Image(
				"AA==",
				"image/png",
				{ fallbackColor: passthrough },
				{ maxWidthCells: 10 },
				{ widthPx: 100, heightPx: 100 },
			);
			const firstItem = transcript.addRetainedChild(image, {
				id: "history-image",
				version: 1,
				completed: true,
			});
			for (let index = 1; index < 5_000; index++) {
				transcript.addRetainedChild(
					new MutableLine(`history-${index} \x1b[32mANSI\x1b[0m 中文 😀 e\u0301`),
					{ id: `history-${index}`, version: 1, completed: true },
				);
			}
			const activeComponent = new MutableLine("active-0");
			const activeItem = transcript.addRetainedChild(activeComponent, { id: "active", version: 1 });
			return { transcript, firstItem, firstComponent: image, activeItem, activeComponent };
		}

		const candidate = createFixture();
		const reference = createFixture();
		assert.deepEqual(candidate.transcript.renderViewportTail(120, 40), reference.transcript.renderViewportTail(120, 40));
		const oldMutation = candidate.transcript.observeViewportMutation(120);
		const raw = candidate.transcript as unknown as RawRetainedContainer;
		const oldImageLines = raw.viewportRecords[0]?.kittySpanLines;
		assert.notEqual(oldImageLines, undefined);
		const firstItemIdentity = candidate.firstItem;
		const childrenIdentity = candidate.transcript.children;

		candidate.transcript[RELEASE_COMPONENT_RENDER_CACHE]();
		assert.deepEqual(candidate.transcript.getRetainedLifecycleReferenceCounts(), {
			children: 5_001,
			retainedItems: 5_001,
			retainedComponents: 5_001,
			viewportRecords: 0,
			viewportRecordComponentReferences: 0,
			viewportRecordRetainedItemReferences: 0,
			dirtyViewportRecords: 0,
			preparedViewportRecords: 0,
			viewportBlockHeights: 0,
			preparedLineReferences: 0,
			kittyLineReferences: 0,
			viewportTotalHeight: 0,
			viewportWidthDefined: 0,
		});
		assert.equal(candidate.transcript.children, childrenIdentity);
		assert.equal(candidate.transcript.children[0], candidate.firstComponent);
		assert.equal(candidate.firstItem, firstItemIdentity);
		assert.equal(candidate.firstItem.component, candidate.firstComponent);
		assert.equal(candidate.firstItem.completedVersion, 1);
		assert.equal(candidate.firstItem.released, false);

		candidate.activeComponent.value = "active-1";
		candidate.activeItem.updateVersion(2);
		reference.activeComponent.value = "active-1";
		reference.activeItem.updateVersion(2);
		const observation = candidate.transcript.observeViewportMutation(80, oldMutation.token);
		assert.equal(observation.kind, "unsafe");
		const candidateTail = candidate.transcript.renderViewportTail(80, 40);
		const referenceTail = reference.transcript.renderViewportTail(80, 40);
		assert.deepEqual(candidateTail.lines, referenceTail.lines);
		assert.equal(candidateTail.startLine, referenceTail.startLine);
		assert.equal(candidateTail.totalHeight, referenceTail.totalHeight);
		assert.equal(candidateTail.leadingKittyImage, referenceTail.leadingKittyImage);
		const rebuilt = candidate.transcript.getRetainedLifecycleReferenceCounts();
		assert.equal(rebuilt.viewportRecords, 5_001);
		assert.equal(rebuilt.viewportRecordComponentReferences, 5_001);
		assert.equal(rebuilt.viewportRecordRetainedItemReferences, 5_001);
		assert.equal(rebuilt.preparedViewportRecords, 0);
		assert.equal(rebuilt.preparedLineReferences, 0);
		assert.notEqual(raw.viewportRecords[0]?.kittySpanLines, oldImageLines);

		candidate.transcript[RELEASE_COMPONENT_RENDER_CACHE]();
		assert.equal(candidate.transcript.getRetainedLifecycleReferenceCounts().viewportRecords, 0);
		assert.equal(candidate.transcript.getRetainedStats().retainedItems, 5_001);
		assert.equal(candidate.transcript.children.length, 5_001);
	} finally {
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		setCapabilities({ images: null, trueColor: false, hyperlinks: false });
	}
});

test("5k and 50k retained owners keep no derived viewport records after cache release", () => {
	for (const itemCount of [5_000, 50_000]) {
		const transcript = new RetainedContainer();
		for (let index = 0; index < itemCount; index++) {
			transcript.addRetainedChild(new MutableLine(`history-${index}`), {
				id: `history-${index}`,
				version: 1,
				completed: true,
			});
		}
		transcript.renderViewportTail(120, 40);
		assert.equal(transcript.getRetainedLifecycleReferenceCounts().viewportRecords, itemCount);

		transcript[RELEASE_COMPONENT_RENDER_CACHE]();
		const released = transcript.getRetainedLifecycleReferenceCounts();
		assert.equal(released.children, itemCount);
		assert.equal(released.retainedItems, itemCount);
		assert.equal(released.retainedComponents, itemCount);
		assert.equal(released.viewportRecords, 0);
		assert.equal(released.viewportRecordComponentReferences, 0);
		assert.equal(released.viewportRecordRetainedItemReferences, 0);
		assert.equal(released.dirtyViewportRecords, 0);
		assert.equal(released.preparedViewportRecords, 0);
		assert.equal(released.viewportBlockHeights, 0);
		assert.equal(released.preparedLineReferences, 0);
		assert.equal(released.kittyLineReferences, 0);
	}
});

test("10,000 active updates stay uncached until the final version is frozen", () => {
	const instrumentation = new TuiRenderInstrumentation();
	const component = new MutableLine("active-0");
	const item = new RetainedItem(component, { id: "active", version: 0, instrumentation });
	for (let version = 1; version <= 10_000; version++) {
		component.value = `active-${version}`;
		item.updateVersion(version);
		assert.equal(item.render(80)[0], `active-${version}:80`);
	}
	assert.equal(item.cachedLineCount, 0);
	assert.equal(instrumentation.snapshot().activeItemRenders, 10_000);

	item.complete();
	assert.equal(item.render(80)[0], "active-10000:80");
	assert.equal(item.render(80)[0], "active-10000:80");
	assert.equal(item.cachedLineCount, 1);
	assert.equal(instrumentation.snapshot().completedItemRenders, 1);
	assert.equal(instrumentation.snapshot().retainedCacheHits, 1);
});

test("TUI instrumentation records retained reuse, overlay, diff, bytes, and pending render requests", () => {
	const instrumentation = new TuiRenderInstrumentation();
	const transcript = new RetainedContainer({ instrumentation });
	transcript.addRetainedChild(new MutableLine("history"), { id: "history", version: 1, completed: true });
	const activeComponent = new MutableLine("active-0");
	const active = transcript.addRetainedChild(activeComponent, { id: "active", version: 0 });
	const tui = new TuiAltScreen(new FakeTerminal(80, 20), false, undefined, { mouse: false });
	tui.setRenderInstrumentation(instrumentation);
	tui.addChild(transcript);
	tui.showOverlay(new MutableLine("overlay"), { width: 20 });
	tui.start();
	try {
		instrumentation.reset();
		tui.renderNow();
		let metrics = instrumentation.snapshot();
		assert.equal(metrics.rootRenders, 1);
		// The first frame is a width change: uncached tail records keep their measured
		// lines for composition, so the active record renders once (completed: cached).
		assert.equal(metrics.transcriptItemRenders, 2);
		assert.equal(metrics.activeItemRenders, 1);
		assert.equal(metrics.overlayRenders, 1);
		assert.equal(metrics.generatedLines, 2);
		assert.equal(metrics.terminalDiffLines, 20);
		assert.ok(metrics.terminalBytes > 0);

		instrumentation.reset();
		activeComponent.value = "active-1";
		active.updateVersion(1);
		tui.requestRender();
		tui.renderNow();
		metrics = instrumentation.snapshot();
		assert.equal(metrics.completedItemRenders, 0);
		// The layout frame scope hands the measured lines to composition.
		assert.equal(metrics.activeItemRenders, 1);
		assert.equal(metrics.retainedCacheHits, 1);
		assert.equal(metrics.rootRenders, 1);
		assert.equal(metrics.overlayRenders, 1);
		assert.equal(metrics.terminalDiffLines, 1);
		assert.equal(metrics.pendingRenderRequestHighWaterMark, 1);
	} finally {
		tui.stop();
	}
});

test("instrumentation counts UTF-8 bytes, resets cleanly, and stays isolated per TUI", () => {
	const first = new TuiRenderInstrumentation();
	const second = new TuiRenderInstrumentation();
	const utf8Bytes = Buffer.byteLength("中😀", "utf8");
	first.recordTerminalFrameGenerated(utf8Bytes);
	first.recordTerminalFrame(utf8Bytes, 1);
	assert.equal(first.snapshot().terminalBytes, Buffer.byteLength("中😀", "utf8"));
	assert.equal(first.snapshot().terminalDiffLines, 1);
	assert.equal(first.snapshot().frameStringsGenerated, 1);
	assert.equal(first.snapshot().frameStringUtf8BytesGenerated, utf8Bytes);
	assert.equal(first.snapshot().maximumFrameUtf8Bytes, utf8Bytes);
	assert.equal(second.snapshot().terminalBytes, 0);
	first.reset();
	assert.equal(first.snapshot().terminalBytes, 0);
	assert.equal(first.snapshot().frameStringsGenerated, 0);
	assert.equal(second.snapshot().terminalBytes, 0);
});

test("Alt Screen instrumentation records root, overlay, diff, and UTF-8 frame bytes", () => {
	const instrumentation = new TuiRenderInstrumentation();
	const tui = new TuiAltScreen(new FakeTerminal(40, 10), false, undefined, { mouse: false });
	tui.setRenderInstrumentation(instrumentation);
	tui.addChild(new MutableLine("正文-中😀"));
	tui.showOverlay(new MutableLine("浮层-😀"), { width: 12 });
	tui.start();
	try {
		instrumentation.reset();
		tui.renderNow();
		const metrics = instrumentation.snapshot();
		assert.equal(metrics.rootRenders, 1);
		assert.equal(metrics.overlayRenders, 1);
		assert.equal(metrics.generatedLines, 1);
		assert.equal(metrics.visibleLines, 10);
		assert.equal(metrics.terminalDiffLines, 10);
		assert.ok(metrics.terminalBytes > Buffer.byteLength("正文-中😀浮层-😀", "utf8"));
	} finally {
		tui.stop();
	}
});

test("Alt Screen distinguishes generated transcript lines from its visible viewport", () => {
	const instrumentation = new TuiRenderInstrumentation();
	const transcript = new RetainedContainer({ instrumentation });
	for (let index = 0; index < 50_000; index++) {
		transcript.addRetainedChild(new MutableLine(`history-${index}`), {
			id: `history-${index}`,
			version: 1,
			completed: true,
		});
	}
	const tui = new TuiAltScreen(new FakeTerminal(120, 40), false, undefined, { mouse: false });
	tui.setRenderInstrumentation(instrumentation);
	tui.addChild(transcript);
	tui.start();
	try {
		instrumentation.reset();
		tui.renderNow();
		const metrics = instrumentation.snapshot();
		assert.ok(metrics.generatedLines > metrics.visibleLines);
		assert.equal(metrics.generatedLines, 50_000);
		assert.ok(metrics.visibleLines <= 40);
	} finally {
		tui.stop();
	}
});
