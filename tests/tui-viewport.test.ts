import assert from "node:assert/strict";
import test from "node:test";
import { RetainedContainer } from "../packages/tui/src/components/retained-item.ts";
import { ScrollView } from "../packages/tui/src/components/scroll-view.ts";
import { Text } from "../packages/tui/src/components/text.ts";
import { ViewportContainer } from "../packages/tui/src/components/viewport-container.ts";
import { VStack } from "../packages/tui/src/components/v-stack.ts";
import { renderLayoutFrame } from "../packages/tui/src/layout.ts";
import { type Component, Container, CURSOR_MARKER } from "../packages/tui/src/tui.ts";
import { TuiAltScreen } from "../packages/tui/src/tui-alt-screen.ts";
import { TuiRenderInstrumentation } from "../packages/tui/src/render-instrumentation.ts";
import { isImageLine, registerKittyImageMetadata } from "../packages/tui/src/terminal-image.ts";
import { simpleWrappedHeight, stripTerminalSequences, wrapTextWithAnsi } from "../packages/tui/src/utils.ts";
import { FakeTerminal } from "./helpers/runtime-instrumentation.ts";

class LinesComponent implements Component {
	renderCalls = 0;
	readonly id: string;
	private lineCount: number;

	constructor(id: string, lineCount = 1) {
		this.id = id;
		this.lineCount = lineCount;
	}

	setLineCount(lineCount: number): void {
		this.lineCount = lineCount;
	}

	render(width: number): string[] {
		this.renderCalls++;
		const lines: string[] = [];
		for (let index = 0; index < this.lineCount; index++) lines.push(`${this.id}:${index}:${width}`);
		return lines;
	}

	invalidate(): void {}
}

class FixedLinesComponent implements Component {
	private readonly lines: string[];

	constructor(lines: string[]) {
		this.lines = lines;
	}

	render(): string[] {
		return this.lines;
	}

	invalidate(): void {}
}

function buildTranscript(itemCount: number): {
	transcript: RetainedContainer;
	items: LinesComponent[];
} {
	const transcript = new RetainedContainer();
	const items: LinesComponent[] = [];
	for (let index = 0; index < itemCount; index++) {
		const component = new LinesComponent(`history-${index}`);
		items.push(component);
		transcript.addRetainedChild(component, {
			id: `history-${index}`,
			version: 1,
			completed: true,
		});
	}
	return { transcript, items };
}

test("bottom viewport visits only enough retained items for 5k and 50k histories", () => {
	for (const itemCount of [5_000, 50_000]) {
		const { transcript, items } = buildTranscript(itemCount);
		assert.equal(transcript.getContentHeight(120), itemCount);
		for (const item of items) item.renderCalls = 0;

		const viewport = transcript.renderViewportTail(120, 40);
		assert.equal(viewport.totalHeight, itemCount);
		assert.equal(viewport.startLine, itemCount - 40);
		assert.equal(viewport.lines.length, 40);
		assert.equal(viewport.lines[0], `history-${itemCount - 40}:0:120`);
		assert.ok(viewport.visitedItems <= 80);
		assert.equal(viewport.measuredItems, 0);
		assert.equal(items.slice(0, -40).reduce((sum, item) => sum + item.renderCalls, 0), 0);
	}
});

test("historical viewport uses cumulative heights instead of walking from the first item", () => {
	const transcript = new RetainedContainer();
	for (let index = 0; index < 50_000; index++) {
		transcript.addRetainedChild(new LinesComponent(`item-${index}`, index % 7 === 0 ? 2 : 1), {
			id: `item-${index}`,
			version: 1,
			completed: true,
		});
	}
	const totalHeight = transcript.getContentHeight(80);
	const startLine = Math.floor(totalHeight / 2);
	const viewport = transcript.renderViewport(80, startLine, 30);

	assert.equal(viewport.totalHeight, totalHeight);
	assert.ok(viewport.startLine <= startLine);
	assert.ok(viewport.lines.length >= 30);
	assert.ok(viewport.visitedItems < 300);
	assert.equal(viewport.measuredItems, 0);
	assert.deepEqual(
		viewport.lines.slice(startLine - viewport.startLine, startLine - viewport.startLine + 30),
		transcript.render(80).slice(startLine, startLine + 30),
	);
});

test("append and active height changes update the height index incrementally", () => {
	const { transcript } = buildTranscript(5_000);
	assert.equal(transcript.getContentHeight(100), 5_000);

	const activeComponent = new LinesComponent("active", 1);
	const active = transcript.addRetainedChild(activeComponent, {
		id: "active",
		version: 0,
		completed: false,
	});
	let viewport = transcript.renderViewportTail(100, 20);
	assert.equal(viewport.totalHeight, 5_001);
	assert.equal(viewport.measuredItems, 1);

	activeComponent.setLineCount(4);
	active.advanceVersion();
	viewport = transcript.renderViewportTail(100, 20);
	assert.equal(viewport.totalHeight, 5_004);
	assert.equal(viewport.measuredItems, 1);
	assert.equal(viewport.lines.at(-1), "active:3:100");
	assert.ok(viewport.visitedItems <= 40);
});

test("targeted dynamic plain child invalidation refreshes height without scanning history", () => {
	const { transcript } = buildTranscript(5_000);
	const dynamic = new LinesComponent("dynamic", 1);
	transcript.addChild(dynamic);
	assert.equal(transcript.getContentHeight(100), 5_001);

	dynamic.setLineCount(5);
	assert.equal(transcript.invalidateViewportChild(dynamic), true);
	const viewport = transcript.renderViewportTail(100, 20);
	assert.equal(viewport.totalHeight, 5_005);
	assert.equal(viewport.measuredItems, 1);
	assert.equal(viewport.lines.at(-1), "dynamic:4:100");
	assert.ok(viewport.visitedItems <= 40);
});

test("presentation boundaries batch-refresh heights once, then return to incremental updates", () => {
	const context = { themeVersion: 0, rendererVersion: 0, expandVersion: 0, settingsVersion: 0 };
	const transcript = new RetainedContainer({ getContext: () => context });
	const items: LinesComponent[] = [];
	for (let index = 0; index < 5_000; index++) {
		const item = new LinesComponent(`item-${index}`);
		items.push(item);
		transcript.addRetainedChild(item, { id: `item-${index}`, version: 1, completed: true });
	}
	assert.equal(transcript.getContentHeight(100), 5_000);
	for (const item of items) item.setLineCount(2);
	context.expandVersion++;
	transcript.invalidateViewportHeights();
	let viewport = transcript.renderViewportTail(100, 20);
	assert.equal(viewport.measuredItems, 5_000);
	assert.equal(viewport.totalHeight, 10_000);

	viewport = transcript.renderViewportTail(100, 20);
	assert.equal(viewport.measuredItems, 0);
	assert.ok(viewport.visitedItems <= 40);
});

test("width changes batch-remeasure once and retain only the latest width", () => {
	const { transcript } = buildTranscript(5_000);
	assert.equal(transcript.getContentHeight(120), 5_000);

	let viewport = transcript.renderViewportTail(80, 40);
	assert.equal(viewport.measuredItems, 5_000);
	assert.equal(transcript.getRetainedStats().cachedItems, 5_000);

	viewport = transcript.renderViewportTail(80, 40);
	assert.equal(viewport.measuredItems, 0);
	assert.equal(transcript.getRetainedStats().cachedItems, 5_000);
	assert.equal(transcript.getRetainedStats().cachedLines, 5_000);
});

test("resizing plain history computes exact document height before rendering only the visible rows", () => {
	const instrumentation = new TuiRenderInstrumentation();
	const transcript = new RetainedContainer({ instrumentation });
	const reference = new Container();
	for (let i = 0; i < 600; i++) {
		const value = "│ 项目 " + i + " 这里是中文。很长的文本，检查窗口大小变化时的行号。";
		transcript.addRetainedChild(new Text(value, 1, i % 2), { id: String(i), version: 1, completed: true });
		reference.addChild(new Text(value, 1, i % 2));
	}
	transcript.getContentHeight(120);
	for (const width of [46, 44, 42, 56, 120, 46]) {
		instrumentation.reset();
		const expected = reference.render(width);
		assert.equal(transcript.getContentHeight(width), expected.length);
		assert.equal(instrumentation.snapshot().completedItemRenders, 0);
		assert.deepEqual(transcript.renderViewport(width, 211, 20).lines, expected.slice(211, 231));
		assert.deepEqual(transcript.renderViewportTail(width, 20).lines, expected.slice(-20));
		assert.ok(instrumentation.snapshot().completedItemRenders <= 40);
	}
});

test("height-only wrapping agrees with row materialization and defers ambiguous cases", () => {
	for (const text of ["a b", "A   B  ", "中文，。a か x", "│ 行。项目 12 【】", " ！한字 ABC ", "   中  x"]) {
		for (let width = 1; width < 25; width++) {
			const height = simpleWrappedHeight(text, width);
			if (height !== undefined) assert.equal(height, wrapTextWithAnsi(text, width).length, text + width);
		}
	}
	for (const text of ["\x1b[31m中", "x\tB", "x\rB", "x\nB", "　x", "e\u0301", "👩‍💻"]) {
		assert.equal(simpleWrappedHeight(text, 10), undefined);
	}
	class CustomText extends Text {
		override render(width: number): string[] {
			const lines = super.render(width);
			return width < 10 ? [...lines, "extra"] : lines;
		}
	}
	const transcript = new RetainedContainer();
	transcript.addRetainedChild(new CustomText("test", 0, 0), { id: "override", version: 1, completed: true });
	assert.equal(transcript.getContentHeight(20), 1);
	assert.equal(transcript.getContentHeight(8), 2);
});

test("returning widths reuse heights across blocks but never across presentation or content changes", () => {
	const context = { themeVersion: 0, rendererVersion: 0, expandVersion: 0, settingsVersion: 0 };
	const transcript = new RetainedContainer({ getContext: () => context });
	const items: LinesComponent[] = [];
	for (let i = 0; i < 520; i++) {
		const child = new LinesComponent(String(i), i % 3);
		items.push(child);
		transcript.addRetainedChild(child, { id: String(i), version: 0, completed: true });
	}
	const height = transcript.getContentHeight(100);
	assert.equal(transcript.getContentHeight(80), height);
	assert.equal(transcript.getContentHeight(100), height);
	assert.equal(items[250]!.renderCalls, 2);
	const view = transcript.renderViewport(100, 255, 12);
	assert.ok(view.lines.every(line => line.endsWith(":100")));
	assert.equal(transcript.getRetainedItem(items[250]!)!.cachedWidth, 80);
	items[250]!.setLineCount(9);
	transcript.invalidateRetainedChild(items[250]!);
	assert.equal(transcript.getContentHeight(80), height + 8);
	assert.equal(transcript.getContentHeight(100), height + 8);
	context.themeVersion++;
	items[250]!.setLineCount(1);
	assert.equal(transcript.getContentHeight(80), height);
	assert.equal(transcript.getContentHeight(100), height);
	items[250]!.setLineCount(3);
	transcript.invalidateViewportChild(items[250]!);
	assert.equal(transcript.getContentHeight(80), height + 2);
	assert.equal(transcript.getContentHeight(100), height + 2);
	items[250]!.setLineCount(1);
	transcript.invalidateViewportHeights();
	assert.equal(transcript.getContentHeight(80), height);
});

test("a failed resize can retry the entire height pass without using incomplete totals", () => {
	const transcript = new RetainedContainer();
	let fail = false;
	for (let i = 0; i < 4; i++) {
		const item = {
			render(width: number) {
				if (i === 2 && fail) throw Error("measurement");
				return width > 30 ? ["a"] : ["a", "b"];
			},
			invalidate() {},
		};
		transcript.addRetainedChild(item, { id: String(i), version: 0, completed: true });
	}
	assert.equal(transcript.getContentHeight(40), 4);
	fail = true;
	assert.throws(() => transcript.getContentHeight(20), /measurement/);
	fail = false;
	assert.equal(transcript.getContentHeight(20), 8);
	assert.deepEqual(transcript.renderViewportTail(20, 3).lines, ["b", "a", "b"]);
});

test("clear releases viewport index records and height blocks", () => {
	const { transcript } = buildTranscript(50_000);
	assert.equal(transcript.getContentHeight(120), 50_000);
	assert.deepEqual(transcript.getViewportIndexStats(), {
		indexedItems: 50_000,
		heightBlocks: Math.ceil(50_000 / 256),
		dirtyItems: 0,
		totalHeight: 50_000,
		width: 120,
		preparedItems: 0,
	});

	transcript.clear();
	assert.deepEqual(transcript.getViewportIndexStats(), {
		indexedItems: 0,
		heightBlocks: 0,
		dirtyItems: 0,
		totalHeight: 0,
		width: undefined,
		preparedItems: 0,
	});
});

function createGoldenDocument(retained: boolean): { document: Component; scroll: ScrollView } {
	const transcript = retained ? new RetainedContainer() : new Container();
	for (let index = 0; index < 2_000; index++) {
		const component = new LinesComponent(
			index === 1_999 ? `尾部-中😀e\u0301${CURSOR_MARKER}` : `history-${index}`,
			index % 11 === 0 ? 3 : 1,
		);
		if (transcript instanceof RetainedContainer) {
			transcript.addRetainedChild(component, { id: `item-${index}`, version: 1, completed: true });
		} else {
			transcript.addChild(component);
		}
	}
	const document = retained ? new ViewportContainer() : new Container();
	(document as Container).addChild(new LinesComponent("header", 2));
	(document as Container).addChild(transcript);
	const scroll = new ScrollView(document, { follow: "end", primary: true });
	return { document, scroll };
}

for (const indexed of [false, true]) test("width reflow keeps the same historical message and restores after clamping, indexed=" + indexed, () => {
	const document = new ViewportContainer();
	const transcript = indexed ? new RetainedContainer() : document;
	if (indexed) {
		document.addChild(new Text("header ".repeat(9), 0, 0));
		document.addChild(transcript);
	}
	for (let i = 0; i < 120; i++) transcript.addChild(new Text("m" + i + " " + "abc ".repeat(16), 0, 0));
	const view = new ScrollView(document, { follow: "end" });
	const render = (width: number, height = 10) => renderLayoutFrame(view, width, height, () => {}).lines;
	render(80);
	view.scrollTo(indexed ? 61 : 60);
	assert.match(render(80)[0], /m60 /);
	for (let i = 0; i < 3; i++) {
		view.invalidate();
		assert.match(render(40)[0], /m60 /);
		assert.match(render(80)[0], /m60 /);
	}
	render(40);
	view.scrollBy(1);
	const offset = view.scrollTop;
	render(80, 150);
	assert.equal(view.isFollowingEnd, false);
	transcript.addChild(new Text("append", 0, 0));
	render(80, 150);
	assert.equal(view.isFollowingEnd, false);
	render(40);
	assert.equal(view.scrollTop, offset);
	view.scrollToEnd();
	assert.match(render(80).at(-1)!, /append/);
	assert.equal(view.isFollowingEnd, true);
});

test("stack measurement preserves the old width and explicit scrolling overrides a temporarily clamped anchor", () => {
	const chat = new RetainedContainer();
	for (let i = 0; i < 80; i++) chat.addChild(new Text("m" + i + " " + "abc ".repeat(16), 0, 0));
	const view = new ScrollView(chat, { follow: "end" });
	const root = new VStack([{ component: view, grow: 1, shrink: 1 }]);
	const render = (width: number, height: number) => renderLayoutFrame(root, width, height, () => {}).lines;
	render(80, 10);
	view.scrollTo(65);
	assert.match(render(40, 10)[0], /m65 /);
	assert.match(render(80, 10)[0], /m65 /);
	view.scrollBy(-1);
	render(80, 20);
	assert.equal(view.isFollowingEnd, false);
	assert.match(render(80, 10)[0], /m64 /);
	render(80, 20);
	view.scrollBy(1);
	assert.equal(view.isFollowingEnd, true);
	assert.match(render(40, 10).at(-2)!, /m79 /);
});

test("replacing an equal-height tool placeholder refreshes the anchor before the next resize", () => {
	const document = new ViewportContainer();
	const chat = new RetainedContainer();
	document.addChild(chat);
	const message = (id: number) => new Text("m" + id + " " + "abc ".repeat(16), 0, 0);
	for (let i = 0; i < 120; i++) chat.addChild(message(i));
	const view = new ScrollView(document, { follow: "end" });
	const render = (width: number) => renderLayoutFrame(view, width, 10, () => {}).lines;
	render(80);
	view.scrollTo(60);
	assert.match(render(40)[0], /m60 /);
	chat.children[119] = message(120);
	chat.notifyChildrenChanged();
	assert.match(render(40)[0], /m60 /);
	assert.match(render(80)[0], /m60 /);
	assert.equal(view.isFollowingEnd, false);
	chat.addChild(message(121));
	assert.match(render(40)[0], /m60 /);
});

test("a removed transcript cannot reactivate an anchor when a different document reuses its slots", () => {
	const chat = new RetainedContainer();
	const view = new ScrollView(chat, { follow: "end" });
	const render = (width: number) => renderLayoutFrame(view, width, 5, () => {}).lines;
	for (let i = 0; i < 30; i++) chat.addChild(new Text("old" + i + " " + "a ".repeat(30), 0, 0));
	render(80);
	view.scrollTo(10);
	assert.match(render(40)[0], /old10 /);
	chat.clear();
	render(40);
	assert.equal(view.isFollowingEnd, true);
	for (let i = 0; i < 30; i++) chat.addChild(new Text("new" + i, 0, 0));
	assert.match(render(80).at(-1)!, /new29/);
});

test("fullscreen bottom and historical viewports are golden-equivalent to full layout", () => {
	const retained = createGoldenDocument(true);
	const reference = createGoldenDocument(false);
	const render = (root: Component) => renderLayoutFrame(root, 80, 25, () => {}).lines;

	assert.deepEqual(render(retained.scroll), render(reference.scroll));
	retained.scroll.scrollTo(900);
	reference.scroll.scrollTo(900);
	assert.deepEqual(render(retained.scroll), render(reference.scroll));
	retained.scroll.scrollToEnd();
	reference.scroll.scrollToEnd();
	assert.deepEqual(render(retained.scroll), render(reference.scroll));
});

test("viewport item boundaries preserve Kitty cropping when scroll starts inside an image", () => {
	registerKittyImageMetadata({ imageId: 704, columns: 4, rows: 4, widthPx: 40, heightPx: 40 });
	const imageLine = "\x1b_Ga=T,i=704,r=4;payload\x1b\\";
	const create = (retained: boolean): ScrollView => {
		const transcript = retained ? new RetainedContainer() : new Container();
		for (let index = 0; index < 10; index++) {
			const line = new FixedLinesComponent([`prefix-${index}`]);
			if (transcript instanceof RetainedContainer) {
				transcript.addRetainedChild(line, { id: `prefix-${index}`, version: 1, completed: true });
			} else transcript.addChild(line);
		}
		const image = new FixedLinesComponent([imageLine, "", "", "", "after-image"]);
		if (transcript instanceof RetainedContainer) {
			transcript.addRetainedChild(image, { id: "image", version: 1, completed: true });
		} else transcript.addChild(image);
		return new ScrollView(transcript, { follow: "none", primary: true });
	};
	const retained = create(true);
	const reference = create(false);
	renderLayoutFrame(retained, 40, 4, () => {});
	renderLayoutFrame(reference, 40, 4, () => {});
	retained.scrollTo(11);
	reference.scrollTo(11);
	const retainedLines = renderLayoutFrame(retained, 40, 4, () => {}).lines;
	const referenceLines = renderLayoutFrame(reference, 40, 4, () => {}).lines;
	assert.deepEqual(retainedLines, referenceLines);
	assert.equal(isImageLine(retainedLines[0] ?? ""), true);
});

test("fullscreen prompt navigation and selection use absolute virtual document rows", () => {
	const transcript = new RetainedContainer();
	for (let index = 0; index < 1_000; index++) {
		const prefix = index === 100 || index === 800 ? "\x1b]133;A\x07" : "";
		transcript.addRetainedChild(new FixedLinesComponent([`${prefix}row-${index}`]), {
			id: `row-${index}`,
			version: 1,
			completed: true,
		});
	}
	const scroll = new ScrollView(transcript, { follow: "none", primary: true });
	const terminal = new FakeTerminal(80, 20);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	tui.setLayoutRoot(scroll);
	tui.start();
	try {
		tui.renderNow();
		const internals = tui as unknown as {
			scrollToPrompt(direction: -1 | 1): void;
			getSelectionSourceLine(point: { row: number; col: number; scrollView: ScrollView }): string;
			selectionAnchor?: { row: number; col: number; scrollView: ScrollView };
			selectionFocus?: { row: number; col: number; boundary?: boolean; scrollView: ScrollView };
			copySelectionToClipboard(): void;
		};

		internals.scrollToPrompt(1);
		assert.equal(scroll.scrollTop, 100);
		scroll.scrollTo(500);
		tui.renderNow();
		internals.scrollToPrompt(1);
		assert.equal(scroll.scrollTop, 800);
		internals.scrollToPrompt(-1);
		assert.equal(scroll.scrollTop, 100);

		scroll.scrollTo(500);
		tui.renderNow();
		assert.equal(internals.getSelectionSourceLine({ row: 500, col: 0, scrollView: scroll }), "row-500");
		internals.selectionAnchor = { row: 498, col: 0, scrollView: scroll };
		internals.selectionFocus = { row: 502, col: 7, boundary: true, scrollView: scroll };
		internals.copySelectionToClipboard();
		let clipboardWrite: string | undefined;
		for (let index = terminal.writes.length - 1; index >= 0; index--) {
			if (!terminal.writes[index].includes("\x1b]52;c;")) continue;
			clipboardWrite = terminal.writes[index];
			break;
		}
		assert.ok(clipboardWrite);
		const encoded = clipboardWrite.slice("\x1b]52;c;".length, -1);
		assert.equal(Buffer.from(encoded, "base64").toString(), "row-498\nrow-499\nrow-500\nrow-501\nrow-502");
	} finally {
		tui.stop();
	}
});

test("internal text selection copies path-looking text and focus cancellation never enters image input", () => {
	const text = "自然语言 image.png file:///C:/temp/a.jpg C:\\work\\b.webp 😀";
	const transcript = new RetainedContainer();
	transcript.addRetainedChild(new FixedLinesComponent([text]), { id: "text-selection", version: 1, completed: true });
	const scroll = new ScrollView(transcript, { follow: "none", primary: true });
	const terminal = new FakeTerminal(120, 10);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
	tui.setLayoutRoot(scroll);
	tui.start();
	try {
		tui.renderNow();
		const internals = tui as unknown as {
			handleTerminalInput(data: string): void;
			selectionPressActive: boolean;
		};
		const mouse = (button: number, x: number, y: number, release = false): string =>
			`\x1b[<${button};${x};${y}${release ? "m" : "M"}`;

		terminal.writes.length = 0;
		internals.handleTerminalInput(mouse(0, 1, 1));
		internals.handleTerminalInput(mouse(32, 100, 1));
		internals.handleTerminalInput(mouse(0, 100, 1, true));
		const copy = terminal.writes.find((write) => write.includes("\x1b]52;c;"));
		assert.ok(copy, "internal mouse selection uses the terminal text-copy protocol");
		const encoded = copy.slice("\x1b]52;c;".length, -1);
		assert.equal(Buffer.from(encoded, "base64").toString(), text);
		assert.equal(internals.selectionPressActive, false);

		terminal.writes.length = 0;
		internals.handleTerminalInput(mouse(0, 1, 1));
		internals.handleTerminalInput(mouse(32, 40, 1));
		internals.handleTerminalInput("\x1b[O");
		assert.equal(internals.selectionPressActive, false);
		assert.equal(terminal.writes.some((write) => write.includes("\x1b]52;c;")), false, "cancelled selection does not copy or attach text");
	} finally {
		tui.stop();
	}
});

test("active-only fullscreen frames do not visit completed offscreen history", () => {
	for (const itemCount of [5_000, 50_000]) {
		const { transcript, items } = buildTranscript(itemCount);
		const activeComponent = new LinesComponent("active");
		const active = transcript.addRetainedChild(activeComponent, {
			id: "active",
			version: 0,
			completed: false,
		});
		const document = new ViewportContainer();
		document.addChild(transcript);
		const scroll = new ScrollView(document, { follow: "end", primary: true });
		renderLayoutFrame(scroll, 120, 40, () => {});
		for (const item of items) item.renderCalls = 0;

		activeComponent.setLineCount(2);
		active.advanceVersion();
		const frame = renderLayoutFrame(scroll, 120, 40, () => {});
		assert.ok(frame.lines.at(-1)?.includes("active:1:120"));
		assert.equal(items.slice(0, -39).reduce((sum, item) => sum + item.renderCalls, 0), 0);
	}
});

test("fullscreen active and overlay frames stay bounded by the visible transcript", () => {
	for (const itemCount of [5_000, 50_000]) {
		const instrumentation = new TuiRenderInstrumentation();
		const transcript = new RetainedContainer({ instrumentation });
		for (let index = 0; index < itemCount; index++) {
			transcript.addRetainedChild(new LinesComponent(`history-${index}`), {
				id: `history-${index}`,
				version: 1,
				completed: true,
			});
		}
		const activeComponent = new LinesComponent("active");
		const active = transcript.addRetainedChild(activeComponent, { id: "active", version: 0 });
		const tui = new TuiAltScreen(new FakeTerminal(120, 40), false, undefined, { mouse: false });
		tui.setRenderInstrumentation(instrumentation);
		tui.addChild(transcript);
		tui.start();
		try {
			tui.renderNow();

			instrumentation.reset();
			activeComponent.setLineCount(2);
			active.advanceVersion();
			tui.renderNow();
			let metrics = instrumentation.snapshot();
			assert.equal(metrics.completedItemRenders, 0);
			// Measure and compose share one render of the active record; completed records never render.
			assert.equal(metrics.activeItemRenders, 1);
			assert.ok(metrics.retainedCacheHits < 100);
			assert.ok(metrics.viewportItemVisits < 100);
			assert.ok(metrics.viewportComposedLines <= 40);
			assert.equal(metrics.generatedLines, itemCount + 2);
			const visible = (tui as unknown as { previousScreen: string[] }).previousScreen;
			assert.equal(visible.length, 40);
			assert.deepEqual(
				visible.map(line => stripTerminalSequences(line).trimEnd()),
				transcript.render(120).slice(-40).map(line => stripTerminalSequences(line).trimEnd()),
			);

			instrumentation.reset();
			const overlay = tui.showOverlay(new LinesComponent("overlay"), { width: 20 });
			tui.renderNow();
			metrics = instrumentation.snapshot();
			assert.equal(metrics.completedItemRenders, 0);
			assert.ok(metrics.retainedCacheHits < 100);
			assert.ok(metrics.viewportItemVisits < 100);
			overlay.hide();
		} finally {
			tui.stop();
		}
	}
});
