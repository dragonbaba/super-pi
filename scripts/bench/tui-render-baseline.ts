import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import type { AssistantMessage } from "@super-pi/ai/compat";
import { Editor, RetainedContainer, Text, type TUI, type MarkdownTheme } from "../../packages/tui/dist/index.js";
import { graphemeWidth, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "../../packages/tui/dist/utils.js";
import { AssistantMessageComponent } from "../../packages/coding-agent/dist/modes/interactive/components/assistant-message.js";
import { CodePaintQueue } from "../../packages/coding-agent/dist/modes/interactive/components/code-paint.js";
import { getEditorTheme, getMarkdownTheme, initTheme } from "../../packages/coding-agent/dist/modes/interactive/theme/theme.js";
import { loadAllHighlightLanguages } from "../../packages/coding-agent/dist/utils/syntax-highlight.js";
import { benchmarkInputsModified, currentCommit } from "./benchmark.ts";
import { measureSteps } from "./tui-baseline-metrics.ts";

const { values: { group, smoke, sample, "large-unicode": largeUnicode } } = parseArgs({ options: {
	group: { type: "string", default: "all" },
	smoke: { type: "boolean", default: false },
	sample: { type: "boolean", default: false },
	"large-unicode": { type: "boolean", default: false },
} });
assert.ok(globalThis.gc, "Use --expose-gc");
const results: Record<string, unknown>[] = [];
const columns = 120;
const rows = 40;
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
initTheme("dark", false);

async function unicode() {
	const han = "这个句子用于验证不同密度下的中文标点符号".repeat(4);
	const samples = {
		han: han.slice(0, 64),
		one: han.slice(0, 31) + "。" + han.slice(32, 64),
		seven: (han.slice(0, 8) + "。").repeat(8).slice(0, 64),
		ten: (han.slice(0, 5) + "。").repeat(11).slice(0, 64),
		punctuation: "【报告】《调研》。、「你好」".repeat(5),
		mixed: "┌│█░，カナあいう한글ΕλλάδαРусский".repeat(3),
		ansi: "\x1b[34m│中文。《报告》\x1b[0m\x1b]8;;https://example.org\x1b\\链接。\x1b]8;;\x1b\\\x1b_sp:cursor\x1b\\".repeat(4),
		complex: "👩🏾‍🚀e\u0301🇨🇳👨‍👩‍👧‍👦文\u302a⭐️a\x1b[32m\u0301\x1b[0m".repeat(4),
	};
	const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
	for (const [name, text] of Object.entries(samples)) {
		// Keep the distinguishing digits inside the Unicode core, outside any control sequence.
		const middle = name === "ansi" || name === "complex" ? text.length / 2 : 32;
		// The usual 1024-line replay fits the cache. Also measure a working set
		// larger than the cache, without changing the original fixture hashes.
		const batchSize = largeUnicode ? 8192 : smoke ? 32 : 1024;
		const lines = Array.from({ length: batchSize }, (_, i) => text.slice(0, middle) + i + text.slice(middle));
		const widths = new Array<number>(lines.length);
		const wrapped = new Array<string[]>(lines.length);
		function measureWidth() {
			for (let i = 0; i < lines.length; i++) widths[i] = visibleWidth(lines[i]!);
		}
		function measureWrap() {
			for (let i = 0; i < lines.length; i++) wrapped[i] = wrapTextWithAnsi(lines[i]!, 80);
		}
		measureWidth();
		const width = await measureSteps(smoke ? 2 : 5, measureWidth, sample);
		measureWrap();
		const wrap = await measureSteps(smoke ? 2 : 5, measureWrap, sample);
		for (let i = 0; i < lines.length; i++) {
			const plain = stripTerminalSequences(lines[i]!);
			let expected = 0;
			for (const { segment } of segmenter.segment(plain)) expected += graphemeWidth(segment);
			assert.equal(widths[i], expected, name);
			assert.equal(wrapped[i]!.map(stripTerminalSequences).join(""), plain, name);
			for (const row of wrapped[i]!) assert.ok(visibleWidth(row) <= 80, name);
		}
		results.push({ name: `unicode-${name}`, batchSize: lines.length, wrapColumns: 80, width, wrap, hash: digest([widths, wrapped]) });
	}
}

function countingTheme() {
	const theme = getMarkdownTheme();
	const counts = { calls: 0, units: 0 };
	const counted: MarkdownTheme = { ...theme, highlightCode(code, lang) {
		counts.calls++;
		counts.units += code.length;
		return theme.highlightCode!(code, lang);
	} };
	return { theme: counted, counts };
}

function message(body: string, thinking: boolean, pending: boolean): AssistantMessage {
	return {
		role: "assistant", stopReason: pending ? "pending" : "stop",
		content: thinking ? [{ type: "thinking", thinking: body }] : [{ type: "text", text: body }],
	} as AssistantMessage;
}

function codeLine(lang: string, i: number): string {
	switch (lang) {
		case "python": return `value_${i} = total + ${i}\n`;
		case "bash": return `echo "line ${i}"\n`;
		case "rust": return `let x${i} = 1 + ${i};\n`;
		case "json": return `{"index":${i},"value":true}\n`;
		case "c": return `int value_${i} = total + ${i};\n`;
		default: return `const a${i} = n + ${i};\n`;
	}
}

async function stream(name: string, frames: number, lang?: string) {
	const { theme, counts } = countingTheme();
	const queue = new CodePaintQueue();
	const component = new AssistantMessageComponent(undefined, false, theme);
	let painted!: () => void;
	const ready = new Promise<void>(resolve => { painted = resolve; });
	component.enableCodePaint(queue, owner => { owner.invalidate(); painted(); });
	let body = lang ? "```" + lang + "\n" : "";
	const thinking = name === "thinking";
	let lines: string[] = [];
	const deltas = Array.from({ length: smoke ? (name === "math" ? 21 : 6) : frames }, (_, i) => {
		if (lang) {
			let chunk = "";
			for (let j = 5 * i; j < 5 * i + 5; j++) chunk += codeLine(lang, j);
			return chunk;
		}
		if (name === "text" || thinking) return "现在检查本次渲染的性能。".repeat(5) + i + " ";
		const sentence = (i % 5 === 0 ? "**测试步骤**" : "") + "现在检查渲染性能，确认每一帧都保留正确的中文内容。assistant-" + i;
		if (name === "list") return "- " + sentence + "\n";
		if (name === "math") return sentence + (i % 20 === 19 ? "\n\n$$\nx^2 + y^2\n$$" : "") + "\n\n";
		return sentence + (name === "paragraphs" && i % 5 === 4 ? "\n\n" : " ");
	});
	try {
		const metrics = await measureSteps(deltas.length, i => {
			body += deltas[i];
			component.updateContent(message(body, thinking, true), true);
			lines = component.render(columns);
		}, sample);
		// Compare readable pending rows and the subsequent full-color completion separately.
		const reference = getMarkdownTheme();
		const deferred = lang && lang !== "unknown";
		if (deferred) reference.highlightCode = source => source.split("\n");
		const oracle = new AssistantMessageComponent(message(body, thinking, false), false, reference);
		assert.deepEqual(lines, oracle.render(columns), name);
		assert.ok(lines.length > 0);
		const highlight = { ...counts };
		let completion;
		if (lang) {
			const complete = message(body, false, false);
			const expected = new AssistantMessageComponent(complete).render(columns);
			const start = performance.now();
			component.updateContent(complete, false);
			let final = component.render(columns);
			const firstMs = performance.now() - start;
			if (deferred) {
				let timer: NodeJS.Timeout | undefined;
				try {
					await Promise.race([ready, new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("paint timed out: " + name)), 10000);
					})]);
				} finally { clearTimeout(timer); }
				final = component.render(columns);
			}
			const totalMs = performance.now() - start;
			assert.deepEqual(final, expected, name + " completion");
			assert.deepEqual(lines.map(stripTerminalSequences), final.map(stripTerminalSequences), name + " text");
			completion = { firstMs, totalMs, hash: digest(final) };
		}
		results.push({ name: name === "text" || thinking ? name + "-" + deltas.length : name,
			frames: deltas.length, units: body.length, metrics, highlight, lines: lines.length, hash: digest(lines),
			visibleHash: digest(lines.map(stripTerminalSequences)), completion });
	} finally {
		await queue.close();
	}
}

async function editor(size: number, route: "setText" | "history" | "paste") {
	const body = Array.from({ length: size }, (_, i) =>
		`先检查第${i}行的内容。测试命令。中文混排 English example ${i} end ` + "连续编辑器测试文本混排。表格符号│→行内中文。".repeat(4)).join("\n");
	const ui = { terminal: { rows, columns }, requestRender() {} } as TUI;
	const input = new Editor(ui, getEditorTheme());
	const history = route === "history";
	if (history) {
		input.addToHistory(body);
		input.handleInput("\x1b[A");
	} else if (route === "paste") input.handleInput("\x1b[200~" + body + "\x1b[201~");
	else input.setText(body);
	let lines = input.render(columns);
	assert.equal(input.getExpandedText(), body);
	const displayedUnits = input.getText().length;
	const key = history ? "\x1b[B" : "\x1b[A";
	function press(data: string) {
		input.handleInput(data);
		lines = input.render(columns);
	}
	for (let i = 0; i < 4; i++) press(key);
	const count = smoke ? 2 : Math.min(25, size - 5);
	const start = input.getCursor();
	const move = await measureSteps(count, () => press(key), sample);
	const cursor = input.getCursor();
	if (route !== "paste") assert.notDeepEqual(cursor, start);
	assert.equal(input.getExpandedText(), body);
	const before = input.getText();
	let index = 0;
	for (let i = 0; i < cursor.line; i++) index = before.indexOf("\n", index) + 1;
	index += cursor.col;
	const moveHash = digest([cursor, lines]);
	const type = await measureSteps(count, () => press("a"), sample);
	assert.equal(input.getText(), before.slice(0, index) + "a".repeat(count) + before.slice(index));
	assert.equal(input.getExpandedText(), body.slice(0, index) + "a".repeat(count) + body.slice(index));
	results.push({ name: `editor-${route}-${size}`, units: body.length, displayedUnits, direction: history ? "down" : "up",
		move, type, moveHash, hash: digest([input.getCursor(), input.getExpandedText(), lines]) });
}

async function history(size: number, markdown: boolean) {
	const { theme, counts } = countingTheme();
	const transcript = new RetainedContainer();
	for (let i = 0; i < size; i++) {
		const text = "## 中文标题 " + i + "\n\n**这里是说明。**\n\n- 条目" + i + "\n- 第二项\n\n```js\nconst a = " +
			i + ";\nconst b = 2;\nconsole.log(a);\nconsole.log(b);\n```";
		const child = markdown ? new AssistantMessageComponent(message(text, false, false), false, theme)
			: new Text(`│ 项目 ${i} 测试输出 中文内容，用来检查窗口大小改变后的重绘和历史记录测量情况。完成。`, 0, 0);
		transcript.addRetainedChild(child, { id: String(i), version: 1, completed: true });
	}
	const initial = transcript.renderViewportTail(columns, rows);
	counts.calls = counts.units = 0;
	const scrollCount = smoke ? 3 : 250;
	const scrollViews: typeof initial[] = [];
	const scroll = await measureSteps(scrollCount, i => {
		scrollViews.push(transcript.renderViewport(columns, initial.startLine - i - 1, rows));
	}, sample);
	const scrollHash = createHash("sha256");
	for (let i = 0; i < scrollCount; i++) {
		const view = scrollViews[i]!;
		assert.equal(view.startLine, initial.startLine - i - 1);
		assert.equal(view.totalHeight, initial.totalHeight);
		assert.deepEqual(view.lines.slice(1), (scrollViews[i - 1] ?? initial).lines.slice(0, -1));
		scrollHash.update(JSON.stringify(view.lines));
	}
	scrollViews.length = 0;
	const scrollHighlights = counts.calls;
	counts.calls = counts.units = 0;
	const views: typeof initial[] = [];
	const resize = await measureSteps(smoke ? 2 : markdown ? 12 : 10, i => {
		views.push(transcript.renderViewportTail(i % 2 ? columns : markdown ? 100 : 80, rows));
	}, sample);
	const resizeHighlights = { ...counts };
	const outputs = views.map(view => [view.totalHeight, view.startLine, view.lines]);
	for (let i = 0; i < views.length; i++) {
		assert.deepEqual(outputs[i], outputs[i % 2]);
		assert.equal(views[i]!.lines.length, rows);
	}
	assert.deepEqual(views.at(-1)!.lines, initial.lines);
	assert.equal(views.at(-1)!.totalHeight, initial.totalHeight);
	if (markdown) {
		const drag: typeof initial[] = [];
		counts.calls = counts.units = 0;
		// Neither width from the alternating run occurs in this sweep.
		const steps = await measureSteps(smoke ? 3 : 19, i => {
			drag.push(transcript.renderViewportTail(columns - 1 - i, rows));
		}, sample);
		results.push({ name: "drag-markdown-" + size, resize: steps, highlight: { ...counts },
			measuredItems: drag.reduce((sum, v) => sum + v.measuredItems, 0),
			hash: digest(drag.map(view => [view.totalHeight, view.startLine, view.lines])) });
		for (let i = 0; i < drag.length; i++) {
			const full = transcript.render(columns - 1 - i);
			assert.equal(drag[i]!.totalHeight, full.length);
			assert.deepEqual(drag[i]!.lines, full.slice(-rows));
		}
	}
	transcript.clear();
	assert.equal(transcript.getRetainedStats().retainedItems, 0);
	results.push({ name: `resize-${markdown ? "markdown" : "text"}-${size}`, scroll, scrollHighlights, resize, highlight: resizeHighlights,
		measuredItems: views.reduce((sum, v) => sum + v.measuredItems, 0), scrollHash: scrollHash.digest("hex"), hash: digest(outputs) });
}

if (group === "all" || group === "unicode") await unicode();
if (group === "all" || group === "markdown") {
	for (const name of ["text", "thinking"]) for (const n of smoke ? [6] : [250, 500]) await stream(name, n);
	for (const name of ["single", "paragraphs", "list", "math"]) await stream(name, 300);
}
if (group === "all" || group === "code") {
	await loadAllHighlightLanguages();
	for (const lang of ["ts", "js", "python", "rust", "bash", "json", "c", "unknown"]) await stream("code-" + lang, 120, lang);
}
if (group === "all" || group === "editor") {
	for (const n of smoke ? [20] : [20, 100, 1000]) {
		for (const route of ["setText", "history", "paste"] as const) await editor(n, route);
	}
}
if (group === "all" || group === "resize") {
	await history(smoke ? 10 : 300, true);
	for (const n of smoke ? [80] : [5000, 50000]) await history(n, false);
}
assert.ok(results.length, "Choose all, unicode, markdown, code, editor or resize");
console.log(JSON.stringify({
	schemaVersion: 1, benchmark: "tui-render-baseline", commit: currentCommit(), modifiedInputs: benchmarkInputsModified(),
	node: process.version, platform: process.platform, arch: process.arch, modules: "dist", columns, rows, smoke, sample, results,
}, null, 2));
