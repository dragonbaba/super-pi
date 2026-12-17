import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { Lexer } from "marked";
import { RELEASE_COMPONENT_RENDER_CACHE } from "../packages/tui/src/component-cache.ts";
import ts from "typescript";
import {
	Markdown,
	type MarkdownIncrementalMetrics,
	type MarkdownOptions,
	type MarkdownTheme,
} from "../packages/tui/src/components/markdown.ts";
import { getGraphemeSegmenter, wrapTextWithAnsi, wrapTextWithAnsiTail } from "../packages/tui/src/utils.ts";

const identityStyle = (text: string): string => text;
const PLAIN_THEME: MarkdownTheme = {
	heading: identityStyle,
	link: identityStyle,
	linkUrl: identityStyle,
	code: identityStyle,
	codeBlock: identityStyle,
	codeBlockBorder: identityStyle,
	quote: identityStyle,
	quoteBorder: identityStyle,
	hr: identityStyle,
	listBullet: identityStyle,
	bold: identityStyle,
	italic: identityStyle,
	strikethrough: identityStyle,
	underline: identityStyle,
};

test("a streamed fence reuses identical code and invalidates on body, language, width and lifecycle changes", () => {
	let highlights = 0;
	function highlight(code: string, lang?: string): string[] {
		highlights++;
		return [lang + "\r\n" + code];
	}
	const theme = { ...PLAIN_THEME, highlightCode: highlight };
	const markdown = new Markdown("", 1, 1, theme, undefined, { incrementalRenderCache: true });
	function verify(source: string, width: number, expectedHighlights: number): void {
		const before = highlights;
		markdown.setText(source);
		const actual = markdown.render(width);
		assert.equal(highlights - before, expectedHighlights);
		assert.deepEqual(actual, new Markdown(source, 1, 1, theme).render(width));
	}
	const open = "```ts\n// 中文\n";
	verify(open + "`", 20, 1);
	verify(open + "``", 20, 0);
	verify(open + "```", 20, 0);
	verify(open + "`", 5, 1);
	verify(open + "// 次", 5, 1);
	verify(open.replace("ts", "js") + "// 次", 5, 1);
	markdown.invalidate();
	verify(open.replace("ts", "js") + "// 次", 5, 1);
	verify("heading\n\n" + open, 5, 1);
	verify(open, 5, 1);
});

test("a growing code block reuses only identical, single-row painted lines", () => {
	const metrics = createMetrics();
	// Highlighting can depend on the end of the file and return a mutable shared array.
	const scratch: string[] = [];
	function highlightCode(code: string): string[] {
		scratch.length = 0;
		const color = code.endsWith("!") ? "\x1b[31m" : "\x1b[32m";
		for (const line of code.split("\n")) scratch.push(color + line + "\x1b[0m");
		return scratch;
	}
	const theme = { ...PLAIN_THEME, highlightCode };
	const candidate = new Markdown("", 1, 1, theme, undefined, { incrementalRenderCache: true }, metrics);
	function verify(source: string, width = 32): void {
		candidate.setText(source);
		assert.deepEqual(candidate.render(width), new Markdown(source, 1, 1, theme).render(width));
	}
	let source = "```js\n";
	for (let index = 0; index < 80; index++) {
		source += "// 中文 " + index + "\n";
		verify(source);
	}
	assert.ok(metrics.renderedPrefixLinesReused >= 79 * 80 / 2);
	verify(source + "!");
	verify(source + "x".repeat(100) + "\nshort");
	verify(source + "x".repeat(100) + "\nshorter");
	verify(source + "edited", 9);
	verify(source.slice(0, 20));
	verify("plain paragraph");
	verify(source);
	candidate.invalidate();
	const before = metrics.renderedPrefixLinesReused;
	verify(source + "after invalidate");
	assert.equal(metrics.renderedPrefixLinesReused, before);
	verify("");
	assert.equal(metrics.cachedRenderedLines, 0);
});

test("mixed Markdown reuses the last fence across prose, lists, other fences and trailing text", () => {
	const theme = { ...PLAIN_THEME, highlightCode(source: string) {
		const color = source.includes("recolor") ? "\x1b[32m" : "\x1b[33m";
		return source.split("\n").map(line => color + line + "\x1b[0m");
	} };
	for (const intro of ["Here is the implementation:\n\n", "- one\n- two\n\n", "```css\np {}\n```\n\n说明\n\n"]) {
		const metrics = createMetrics();
		const candidate = new Markdown("", 1, 1, theme, undefined, { incrementalRenderCache: true }, metrics);
		function verify(source: string, width = 36) {
			candidate.setText(source);
			assert.deepEqual(candidate.render(width), new Markdown(source, 1, 1, theme).render(width));
		}
		let source = intro + "```ts\n";
		for (let n = 0; n < 40; n++) {
			source += "// 中文 " + n + "\n";
			verify(source);
		}
		assert.ok(metrics.renderedPrefixLinesReused >= 39 * 40 / 2, intro);
		verify(source + "recolor");
		verify(source + "x".repeat(130));
		verify(source + "```\ntrailing text");
		verify(source + "```\n\n- more\n- " + "x".repeat(100));
		verify(source + "```\n\nmore");
		verify(source + "```\n\nmore text");
		verify(source + "```\n\nmore text\n\n```ts\n// next");
		verify(source, 12);
		verify("```ts\n// other");
		verify("plain");
		candidate.invalidate();
		assert.equal(metrics.cachedRenderedLines, 0);
	}
});

test("large Markdown lists and wrapped paragraphs append every rendered line", () => {
	const count = 150000;
	const list = new Markdown("- a\n".repeat(count), 0, 0, PLAIN_THEME).render(12);
	assert.equal(list.length, count);
	for (const line of list) assert.equal(line, "- a".padEnd(12));
	const paragraph = new Markdown("x".repeat(count), 0, 0, PLAIN_THEME).render(1);
	assert.equal(paragraph.length, count);
	for (const line of paragraph) assert.equal(line, "x");
});

test("Markdown tail inspection and line append avoid whole-block splits and argument spreads", () => {
	const file = ts.createSourceFile("markdown.ts", readFileSync(resolve("packages/tui/src/components/markdown.ts"), "utf8"), ts.ScriptTarget.Latest, true);
	const tail = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "trimPartialClosingFences")!;
	function visit(node: ts.Node): void {
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
			if (node.expression.name.text === "push") assert.ok(!node.arguments.some(ts.isSpreadElement), "unbounded push spread");
			if (node.pos >= tail.pos && node.end <= tail.end) assert.notEqual(node.expression.name.text, "split", "tail inspection must scan the last line directly");
		}
		ts.forEachChild(node, visit);
	}
	visit(file);
});

const ANSI_THEME: MarkdownTheme = {
	...PLAIN_THEME,
	heading: (text: string): string => `\x1b[35m${text}\x1b[39m`,
	bold: (text: string): string => `\x1b[1m${text}\x1b[22m`,
	underline: (text: string): string => `\x1b[4m${text}\x1b[24m`,
};

const SYNTAX_TRANSITION_THEME: MarkdownTheme = {
	...PLAIN_THEME,
	link: (text: string): string => `<link>${text}</link>`,
	linkUrl: (text: string): string => `<url>${text}</url>`,
	underline: (text: string): string => `<underline>${text}</underline>`,
	listBullet: (text: string): string => `<bullet>${text}</bullet>`,
	hr: (text: string): string => `<rule>${text}</rule>`,
};

function createMetrics(): MarkdownIncrementalMetrics {
	return {
		incrementalEligibleUpdates: 0,
		incrementalUpdates: 0,
		fullFallbacks: 0,
		sourceCharactersReparsed: 0,
		sourceCharactersRewrapped: 0,
		parserTokensReused: 0,
		parserTokensRebuilt: 0,
		renderedPrefixLinesReused: 0,
		tailLinesRebuilt: 0,
		cachedTokenCount: 0,
		cachedRenderedLines: 0,
		cachedSourceCharacters: 0,
		lastFallbackReason: "none",
	};
}

test("completed Markdown reuses its parse and code across widths, including lists and quotes", () => {
	const source = "## 标题\n\n- 项目\n\n  ```js\n  long\tline。\n  ```\n\n> ```py\n> print(1)\n> ```\n\n---\n\n```js\nlet x = 2;\n```";
	let calls = 0;
	let color = "A";
	const scratch: string[] = [];
	const theme = { ...PLAIN_THEME, highlightCode(code: string, lang?: string) {
		calls++;
		scratch[0] = color + lang + code;
		return scratch;
	} };
	const metrics = createMetrics();
	const doc = new Markdown(source, 1, 1, theme, undefined, { resizeRenderCache: true }, metrics);
	function check(width: number, count: number) {
		const actual = doc.render(width);
		assert.equal(calls, count);
		assert.deepEqual(actual, new Markdown(source, 1, 1, theme).render(width));
		calls = 0;
	}
	check(80, 3);
	for (const width of [8, 20, 3, 81, 80]) check(width, 0);
	assert.equal(metrics.fullFallbacks, 1);
	color = "B";
	doc.invalidate();
	check(8, 3);
	doc[RELEASE_COMPONENT_RENDER_CACHE]();
	assert.equal((doc as unknown as { resizeTokens?: object }).resizeTokens, undefined);
	check(9, 3);
	doc.setText(source);
	check(12, 3);
	assert.equal(metrics.fullFallbacks, 4);
});

test("completed Markdown retries deferred paint and never shares the resize tree with streaming", () => {
	let calls = 0;
	const code = "```python\nprint(1)\n```";
	const options = { resizeRenderCache: true, highlightCode() {
		calls++;
		return calls === 1 ? undefined : ["painted"];
	} };
	const doc = new Markdown(code, 0, 0, PLAIN_THEME, undefined, options);
	assert.match(doc.render(80).join(""), /print/);
	assert.match(doc.render(79).join(""), /painted/);
	assert.match(doc.render(81).join(""), /painted/);
	assert.equal(calls, 2);
	const stream = new Markdown(code, 0, 0, PLAIN_THEME, undefined, { ...options, incrementalRenderCache: true });
	stream.render(80);
	stream.render(79);
	assert.equal(calls, 4);
});

test("completed Markdown rechecks transformations, errors and cache budgets", () => {
	const code = "```js\nx\n```";
	let calls = 0;
	let fail = false;
	let result = "x";
	const theme = { ...PLAIN_THEME, highlightCode() {
		calls++;
		if (fail) throw Error("test highlight");
		return [result];
	} };
	const options = { resizeRenderCache: true, transform: (text: string, width: number) => width < 5 ? "small" : text };
	const doc = new Markdown(code, 0, 0, theme, undefined, options);
	doc.render(20);
	assert.deepEqual(doc.render(4), new Markdown("small", 0, 0, theme).render(4));
	fail = true;
	assert.throws(() => doc.render(30), /test highlight/);
	fail = false;
	doc.render(31);
	doc.render(32);
	assert.equal(calls, 3);
	for (const source of [code + "\n\n" + "a".repeat(16385), code + "\n\n" + "**b** ".repeat(513)]) {
		doc.setText(source);
		doc.render(31);
		doc.render(32);
		assert.equal((doc as unknown as { resizeTokens?: object }).resizeTokens, undefined);
	}
	assert.equal(calls, 7);
	doc.setText(code);
	result = "a".repeat(65537);
	doc.render(100);
	doc.render(101);
	assert.equal(calls, 9);
});

function assertStreamingGolden(
	steps: readonly string[],
	width: number,
	theme: MarkdownTheme = PLAIN_THEME,
	options: MarkdownOptions = {},
): void {
	const candidate = new Markdown(steps[0] ?? "", 1, 0, theme, undefined, {
		...options,
		incrementalRenderCache: true,
	});
	for (let index = 0; index < steps.length; index++) {
		const source = steps[index]!;
		candidate.setText(source);
		const candidateLines = candidate.render(width);
		const reference = new Markdown(source, 1, 0, theme, undefined, { ...options, incrementalRenderCache: false });
		assert.deepEqual(candidateLines, reference.render(width), `golden mismatch at step ${index}: ${JSON.stringify(source)}`);
	}
}

test("streaming Markdown skips unchanged inline work and drops it for links, failure and invalidation", (t) => {
	const original = Lexer.prototype.inlineTokens;
	let stableCalls = 0;
	t.mock.method(Lexer.prototype, "inlineTokens", function (this: Lexer, ...args: Parameters<Lexer["inlineTokens"]>) {
		if (args[0] === "stable **text**") stableCalls++;
		if (args[0] === "throw here") throw new Error("inline failure");
		return original.apply(this, args);
	});
	const md = new Markdown("", 0, 0, ANSI_THEME, undefined, { incrementalRenderCache: true });
	function render(tail: string): void {
		md.setText("stable **text**\n\n" + tail);
		md.render(40);
	}
	render("first");
	render("first and second");
	assert.equal(stableCalls, 1);
	render("[x][target]\n\n[target]: https://example.org");
	assert.equal(stableCalls, 2);
	render("third");
	assert.equal(stableCalls, 3);
	assert.throws(() => render("throw here"), /inline failure/);
	render("after failure");
	assert.equal(stableCalls, 4);
	md.invalidate();
	render("after invalidation");
	assert.equal(stableCalls, 5);
});

test("inline reuse follows reparsed block boundaries, reference links and open HTML state", () => {
	for (const source of [
		"See issue\n#12959 for details.\n\nNext\n+word",
		"See [text][ref].\n\nAnother paragraph.\n\n[ref]: https://example.org/a",
		"before <a href='a'>\n\nhttps://example.org\n\nafter </a>\n\nhttps://example.org",
		"before <pre>\r\n\r\n*text*\r\n\r\n</pre>\r\n\r\n**after**",
		"one\n\n> two **bold**\n\n- a\n- b\n  - c\n\n$$x^2$$\n\n```js\nx\n```",
		"a | b\n---|---\n**x** | [y](link)\nnext | z\n\ntrailing",
	]) {
		assertStreamingGolden(Array.from({ length: source.length }, (_, i) => source.slice(0, i + 1)), 42, SYNTAX_TRANSITION_THEME);
	}
	for (const tag of ["a", "pre"]) {
		const tail = "\n\nhttps://example.org and *text*\n\nend";
		assertStreamingGolden(["plain" + tail, "open <" + tag + ">" + tail, "closed" + tail], 64, SYNTAX_TRANSITION_THEME);
	}
});

test("streaming compares rendered tokens without serializing nested trees or link definitions", (t) => {
	const original = JSON.stringify;
	let calls = 0;
	t.mock.method(JSON, "stringify", function (...args: Parameters<typeof original>) {
		calls++;
		return original(...args);
	});
	const md = new Markdown("", 0, 0, SYNTAX_TRANSITION_THEME, undefined, { incrementalRenderCache: true });
	const prefix = "> - **nested** [ref][id]\n> - more\n\n| key | value |\n|---|---|\n| a | b |\n\n";
	for (const value of [prefix + "tail", prefix + "tail grows", prefix + "tail grows\n\n[id]: https://a.test",
		prefix + "tail grows\n\n[id]: https://a.test/more", prefix.replace("nested", "edited") + "end"]) {
		md.setText(value);
		const before = calls;
		const lines = md.render(80);
		assert.equal(calls, before);
		if (value === prefix + "tail grows") assert.ok(md.getLastIncrementalReuseCount() > 0);
		assert.deepEqual(lines, new Markdown(value, 0, 0, SYNTAX_TRANSITION_THEME).render(80));
	}
});

test("Markdown tables reuse cell painting within one layout and invalidate on width, text and theme changes", () => {
	let paints = 0;
	let color = "31";
	const theme = {
		...ANSI_THEME,
		code: (text: string) => {
			paints++;
			return "\x1b[" + color + "m" + text + "\x1b[39m";
		},
	};
	const header = "| `名` | `值` |\n| :-- | --: |\n";
	const body = "| `字。` | `x y` |\n| `长长的中文` | `a-long-word👩🏽‍💻` |\n";
	const md = new Markdown(header + body, 1, 1, theme, undefined, { incrementalRenderCache: true });
	function compare(text: string, width: number, count: number): void {
		paints = 0;
		const result = md.render(width);
		assert.equal(paints, count);
		assert.deepEqual(result, new Markdown(text, 1, 1, theme).render(width));
	}
	compare(header + body, 90, 6);
	compare(header + body, 90, 0);
	compare(header + body, 15, 6);
	compare(header + body, 6, 0);
	md.setText(header + body + body);
	compare(header + body + body, 90, 10);
	color = "34";
	md.invalidate();
	compare(header + body + body, 90, 10);
});

test("sealed table rows reuse measured columns until a wider cell or a layout transition", () => {
	const header = "| `name` | `value` |\n| :-- | --: |\n";
	const row = "| `x` | `y` |\n";
	let paints = 0;
	const theme = { ...PLAIN_THEME, code(text: string) { paints++; return text; } };
	const md = new Markdown("", 1, 1, theme, undefined, { incrementalRenderCache: true });
	let source = header + row;
	function check(count: number, width = 50): void {
		paints = 0;
		md.setText(source);
		const actual = md.render(width);
		assert.equal(paints, count);
		assert.deepEqual(actual, new Markdown(source, 1, 1, theme).render(width));
	}
	check(4);
	source += row;
	check(2);
	source += "| `wider than before` | `x` |\n";
	check(8);
	source += row;
	check(2);
	check(10, 14);
	source += row;
	check(12, 14);
	check(12);
	md.invalidate();
	source += row;
	check(14);
	source = source.replace("name", "next");
	check(14);
	// Interactive assistant slots trim the trailing newline between updates.
	source = (header + row).trimEnd();
	check(4);
	source += "\n" + row.trimEnd();
	check(2);
	source += " changed\n" + row;
	check(8);
});

test("table measurement leaves excess cells uncached and preserves multiline style output after failure", () => {
	let fail = true;
	let paints = 0;
	const theme = {
		...PLAIN_THEME,
		code: (text: string) => {
			if (fail && text === "end") throw new Error("paint failed");
			paints++;
			return text === "end" ? "line1\r\nline2" : text;
		},
	};
	const source = "| `a` | `b` |\n|---|---|\n" + "| `x` | `y` |\n".repeat(4095) + "| `x` | `end` |";
	const md = new Markdown(source, 0, 0, theme, undefined, { incrementalRenderCache: true });
	assert.throws(() => md.render(20), /paint failed/);
	fail = false;
	paints = 0;
	const lines = md.render(20);
	assert.equal(paints, 8192 + 2 * 2);
	assert.equal(lines.at(-3)?.trimEnd(), "│ x │ line1      │");
	assert.equal(lines.at(-2)?.trimEnd(), "│   │ line2      │");
});

test("dense paragraph appends lex and wrap only new complete lines and the pending line", (t) => {
	const metrics = createMetrics();
	const md = new Markdown("", 1, 1, ANSI_THEME, undefined, { incrementalRenderCache: true }, metrics);
	const original = Lexer.prototype.inlineTokens;
	let longest = 0;
	t.mock.method(Lexer.prototype, "inlineTokens", function (this: Lexer, ...args: Parameters<Lexer["inlineTokens"]>) {
		longest = Math.max(longest, args[0].length);
		return original.apply(this, args);
	});
	let source = "";
	for (let frame = 0; frame < 50; frame++) {
		source += "新**中文**测试 `code-" + frame + "` 说明。\n";
		if (frame % 2) source += "more ";
		md.setText(source);
		longest = 0;
		const actual = md.render(18);
		assert.ok(longest < 64, String(longest));
		assert.deepEqual(actual, new Markdown(source, 1, 1, ANSI_THEME).render(18));
	}
	assert.ok(metrics.renderedPrefixLinesReused >= 49 * 50 / 2);
	md.invalidate();
	assert.deepEqual(md.render(18), new Markdown(source, 1, 1, ANSI_THEME).render(18));
});

test("paragraph boundaries preserve cross-line syntax and active ANSI state", () => {
	for (const opener of ["**open", "`open", "[label", "<a>", "a  ", "~~open", "$x", "x\\", "**a** \r"]) {
		const a = "first **line**\n";
		const b = a + opener + "\n";
		const c = b + "end** ` ](url) ~~ $x";
		assertStreamingGolden([a, b, c, c + "\n---", c + "\n\n[label]: /path", a + "replacement"], 24, ANSI_THEME);
	}
	const unclosed = { ...PLAIN_THEME, bold: (text: string) => "\x1b[1m" + text };
	assertStreamingGolden(["**on**\n", "**on**\nnext", "**on**\nnext\nagain"], 40, unclosed);
	assertStreamingGolden(["**on**\n", "**on**\n\x1b_Gabc\x1b\\"], 40, ANSI_THEME);
	assertStreamingGolden(["first **test**\n", "first **test**\na\\😀"], 12, ANSI_THEME);
});

test("growing lists and multi-block quotes reuse child layout and recheck nested syntax", () => {
	for (const prefix of ["- ", "> "]) {
		const metrics = createMetrics();
		const md = new Markdown("", 1, 0, ANSI_THEME, undefined, { incrementalRenderCache: true }, metrics);
		let source = "";
		for (let i = 0; i < 30; i++) {
			source += prefix + "item **" + i + "** [x][id]\n" + (prefix === "> " ? ">\n" : "");
			md.setText(source);
			assert.deepEqual(md.render(44), new Markdown(source, 1, 0, ANSI_THEME).render(44));
		}
		assert.ok(metrics.renderedPrefixLinesReused > 200, prefix);
		for (const value of [source + "\n[id]: /target", source + "\n  - nested", source.replace("item", "edited")]) {
			for (const width of [44, 16, 44]) {
				md.setText(value);
				assert.deepEqual(md.render(width), new Markdown(value, 1, 0, ANSI_THEME).render(width));
			}
		}
	}
});

test("append-only plain Markdown reuses parser and rendered prefix work", () => {
	const metrics = createMetrics();
	const markdown = new Markdown("x", 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true }, metrics);
	markdown.render(40);
	let reusedTokens = 0;
	let maximumCharactersRewrapped = 0;
	for (let index = 0; index < 1_000; index++) {
		markdown.setText(`x${"a".repeat(index + 1)}`);
		const rewrappedBefore = metrics.sourceCharactersRewrapped;
		markdown.render(40);
		maximumCharactersRewrapped = Math.max(
			maximumCharactersRewrapped,
			metrics.sourceCharactersRewrapped - rewrappedBefore,
		);
		reusedTokens += markdown.getLastIncrementalReuseCount();
	}
	assert.ok(reusedTokens > 900, `expected parser/token reuse for append-only updates, got ${reusedTokens}`);
	assert.equal(metrics.incrementalUpdates, 1_000);
	assert.equal(metrics.fullFallbacks, 1);
	assert.equal(metrics.parserTokensReused, 1_000);
	assert.equal(metrics.parserTokensRebuilt, 1);
	assert.equal(metrics.sourceCharactersReparsed, 1_001);
	assert.ok(metrics.sourceCharactersRewrapped < 42_000);
	assert.ok(maximumCharactersRewrapped <= 41);
	assert.ok(metrics.renderedPrefixLinesReused > 10_000);
	assert.ok(metrics.tailLinesRebuilt < 3_000);
	assert.equal(metrics.cachedTokenCount, 1);
	assert.equal(metrics.cachedSourceCharacters, 1_001);
	assert.equal(metrics.lastFallbackReason, "none");
});

test("incremental plain and heading checkpoints stay golden across words and Unicode graphemes", () => {
	assertStreamingGolden([
		"English",
		"English paragraph",
		"English paragraph grows",
		"English paragraph grows one",
		"English paragraph grows one word",
	], 18);
	assertStreamingGolden(["x", "x".repeat(39), "x".repeat(40), "x".repeat(41), "x".repeat(200)], 42);
	assertStreamingGolden(["中", "中文", "中文字符", "中文字符继续增长直到换行"], 12);
	assertStreamingGolden(["🙂", "🙂 family", "🙂 family 👨", "🙂 family 👨‍👩", "🙂 family 👨‍👩‍👧‍👦"], 12);
	assertStreamingGolden(["e", "e\u0301", "e\u0301cole", "e\u0301cole grows"], 10);
	assertStreamingGolden(["# x", "# " + "x".repeat(39), "# " + "x".repeat(41), "# " + "x".repeat(160)], 42, ANSI_THEME);
});

test("stable ANSI paragraphs reuse wrapped lines and reset on style, syntax and width changes", () => {
	const metrics = createMetrics();
	const theme = { ...PLAIN_THEME, italic: (s: string) => "\x1b[3m" + s + "\x1b[23m" };
	let color = "\x1b[38;5;123m";
	const style = { color: (s: string) => color + s + "\x1b[39m", italic: true, stableAnsi: true };
	const md = new Markdown("", 1, 1, theme, style, { incrementalRenderCache: true }, metrics);
	function verify(source: string, width = 36): void {
		md.setText(source);
		assert.deepEqual(md.render(width), new Markdown(source, 1, 1, theme, style).render(width));
	}
	let text = "";
	for (let i = 0; i < 80; i++) {
		text += "现在检查本次渲染的性能。" + i;
		verify(text);
	}
	assert.equal(metrics.fullFallbacks, 1);
	assert.equal(metrics.incrementalUpdates, 79);
	assert.ok(metrics.renderedPrefixLinesReused > 1000);
	color = "\x1b[32m";
	verify(text += "变色");
	assert.equal(metrics.fullFallbacks, 2);
	verify(text += "新段落", 14);
	verify(text += "**加粗**", 14);
	verify("替换内容", 14);
	verify("替换内容继续", 14);
	md.invalidate();
	assert.equal(metrics.cachedRenderedLines, 0);
	assert.equal(metrics.cachedSourceCharacters, 0);
	verify("重置", 14);
});

test("styled tails recheck overflow after a dropped space and complex cluster boundaries", () => {
	const style = { color: (s: string) => "\x1b[31m" + s + "\x1b[39m", stableAnsi: true };
	for (const [width, first, last] of [
		[4, "中文 ab", "中文 abcde"],
		[4, "中文3", "中文33"],
		[4, "中文3", "中文3\u302a"],
		[8, "a】xΩx123か\u3000", "a】xΩx123か\u3000界"],
		[8, "英语 test", "英语 test\u0301"],
		[3, "一👩", "一👩‍🎤"],
	] as const) {
		const md = new Markdown(first, 0, 0, ANSI_THEME, style, { incrementalRenderCache: true });
		md.render(width);
		md.setText(last);
		assert.deepEqual(md.render(width), new Markdown(last, 0, 0, ANSI_THEME, style).render(width));
	}
});

test("non-wrapper heading themes remain on the full-render fallback", () => {
	const metrics = createMetrics();
	const dynamicTheme: MarkdownTheme = {
		...PLAIN_THEME,
		heading: (text: string): string => `[${text.length}]${text.toUpperCase()}`,
	};
	const candidate = new Markdown("# heading", 0, 0, dynamicTheme, undefined, { incrementalRenderCache: true }, metrics);
	candidate.render(30);
	candidate.setText("# heading grows");
	assert.deepEqual(candidate.render(30), new Markdown("# heading grows", 0, 0, dynamicTheme).render(30));
	assert.equal(metrics.incrementalUpdates, 0);
	assert.equal(metrics.lastFallbackReason, "style-state");
});

test("plain checkpoints fall back before list hr URL and email token transitions", () => {
	const matrices: readonly (readonly [string, string])[] = [
		["1", "1. item"],
		["1", "1) item"],
		["--", "---"],
		["https", "https://example.com"],
		["ftp", "ftp://example.com"],
		["FTP", "FTP://example.com"],
		["www", "www.example.com"],
		["user", "user@example.com"],
		["# https", "# https://example.com"],
		[" 1", " 1. item"],
		[" -", " - item"],
		[" --", " ---"],
	];
	for (let index = 0; index < matrices.length; index++) {
		const [initial, transitioned] = matrices[index]!;
		const metrics = createMetrics();
		const candidate = new Markdown(
			initial,
			0,
			0,
			SYNTAX_TRANSITION_THEME,
			undefined,
			{ incrementalRenderCache: true },
			metrics,
		);
		candidate.render(40);
		const incrementalBefore = metrics.incrementalUpdates;
		const fallbacksBefore = metrics.fullFallbacks;
		candidate.setText(transitioned);
		assert.deepEqual(
			candidate.render(40),
			new Markdown(transitioned, 0, 0, SYNTAX_TRANSITION_THEME).render(40),
			`syntax transition ${initial} -> ${transitioned}`,
		);
		assert.equal(metrics.incrementalUpdates, incrementalBefore);
		assert.equal(metrics.fullFallbacks, fallbacksBefore + 1);
		const expectedReason = initial === " -" ? "unsupported-block" : "syntax-transition";
		assert.equal(metrics.lastFallbackReason, expectedReason, `fallback reason ${initial} -> ${transitioned}`);
		const state = candidate as unknown as { incrementalPlainContentLines?: string[] };
		assert.equal(state.incrementalPlainContentLines, undefined);
		const incrementalBeforeTail = metrics.incrementalUpdates;
		const fallbacksBeforeTail = metrics.fullFallbacks;
		candidate.setText(`${transitioned} tail`);
		assert.deepEqual(
			candidate.render(40),
			new Markdown(`${transitioned} tail`, 0, 0, SYNTAX_TRANSITION_THEME).render(40),
		);
		assert.equal(metrics.incrementalUpdates, incrementalBeforeTail);
		assert.equal(metrics.fullFallbacks, fallbacksBeforeTail + 1);
	}
	for (const marker of ["-", "+"]) {
		const candidate = new Markdown(marker, 0, 0, SYNTAX_TRANSITION_THEME, undefined, {
			incrementalRenderCache: true,
		});
		candidate.render(40);
		const state = candidate as unknown as { incrementalPlainContentLines?: string[] };
		assert.equal(state.incrementalPlainContentLines, undefined);
	}
});

test("long pending email words cannot outgrow lexical transition proof", () => {
	for (const prefix of ["", "# ", "## "]) {
		const initial = `${prefix}user@abcdefgh`;
		const transitioned = `${initial}.com`;
		const metrics = createMetrics();
		const candidate = new Markdown(
			initial,
			0,
			0,
			SYNTAX_TRANSITION_THEME,
			undefined,
			{ incrementalRenderCache: true },
			metrics,
		);
		candidate.render(40);
		const incrementalBefore = metrics.incrementalUpdates;
		const fallbacksBefore = metrics.fullFallbacks;
		candidate.setText(transitioned);
		assert.deepEqual(
			candidate.render(40),
			new Markdown(transitioned, 0, 0, SYNTAX_TRANSITION_THEME).render(40),
			`pending email transition ${initial} -> ${transitioned}`,
		);
		assert.equal(metrics.incrementalUpdates, incrementalBefore);
		assert.equal(metrics.fullFallbacks, fallbacksBefore + 1);
		assert.equal(metrics.lastFallbackReason, "syntax-transition");
	}
	const metrics = createMetrics();
	const candidate = new Markdown(
		"user@abcdefgh",
		0,
		0,
		SYNTAX_TRANSITION_THEME,
		undefined,
		{ incrementalRenderCache: true },
		metrics,
	);
	candidate.render(40);
	const state = candidate as unknown as {
		incrementalPlainPendingEmail: boolean;
		incrementalPlainContentLines?: string[];
	};
	assert.equal(state.incrementalPlainPendingEmail, true);
	for (const source of ["user@abcdefghx", "user@abcdefghxy", "user@abcdefghxyz"]) {
		candidate.setText(source);
		assert.deepEqual(candidate.render(40), new Markdown(source, 0, 0, SYNTAX_TRANSITION_THEME).render(40));
		assert.equal(state.incrementalPlainPendingEmail, true);
	}
	const endedWord = "user@abcdefghxyz ordinary";
	candidate.setText(endedWord);
	assert.deepEqual(candidate.render(40), new Markdown(endedWord, 0, 0, SYNTAX_TRANSITION_THEME).render(40));
	assert.equal(state.incrementalPlainPendingEmail, false);
	assert.notEqual(state.incrementalPlainContentLines, undefined);
	const incrementalBefore = metrics.incrementalUpdates;
	candidate.setText(`${endedWord} prose`);
	assert.deepEqual(
		candidate.render(40),
		new Markdown(`${endedWord} prose`, 0, 0, SYNTAX_TRANSITION_THEME).render(40),
	);
	assert.equal(metrics.incrementalUpdates, incrementalBefore + 1);
});

test("benign punctuation retains or reestablishes a plain checkpoint", () => {
	const steps = [
		"ordinary",
		"ordinary,",
		"ordinary, prose",
		"ordinary, prose.",
		"ordinary, prose. (safe",
		"ordinary, prose. (safe)",
		"ordinary, prose. (safe): sentence",
	];
	const metrics = createMetrics();
	const candidate = new Markdown(
		steps[0]!,
		0,
		0,
		SYNTAX_TRANSITION_THEME,
		undefined,
		{ incrementalRenderCache: true },
		metrics,
	);
	for (let index = 0; index < steps.length; index++) {
		const source = steps[index]!;
		candidate.setText(source);
		assert.deepEqual(candidate.render(40), new Markdown(source, 0, 0, SYNTAX_TRANSITION_THEME).render(40));
	}
	assert.equal(metrics.incrementalUpdates, steps.length - 1);
	assert.equal(metrics.fullFallbacks, 1);
	assert.equal(metrics.lastFallbackReason, "none");
});

test("unsafe Markdown structures use full fallback and remain golden", () => {
	const matrices: readonly (readonly string[])[] = [
		["plain", "plain\n", "plain\nnext", "plain\nnext\n"],
		["plain\t", "plain\ttext"],
		["# heading", "# heading grows"],
		["### heading", "### heading grows"],
		["- item", "- item\n- second", "- item\n  - nested"],
		["> quote", "> quote grows", "> quote grows\n> next"],
		["`code", "`code`", "`code` tail"],
		["```ts\nconst x", "```ts\nconst x = 1", "```ts\nconst x = 1;\n```"],
		["[link", "[link](https://example.com)"],
		["![image", "![image](https://example.com/a.png)"],
		["| A | B |", "| A | B |\n| - | - |", "| A | B |\n| - | - |\n| 1 | 2 |"],
		["~~strike", "~~strike~~"],
		["$x", "$x$", "$x$ tail"],
		["<span", "<span>html</span>"],
		["\\*escape", "\\*escape\\*"],
		["\x1b[31mred", "\x1b[31mred text\x1b[0m"],
	];
	for (const steps of matrices) assertStreamingGolden(steps, 32);
});

test("replacement shrink width invalidate and capacity boundaries release incremental cache", () => {
	const metrics = createMetrics();
	const markdown = new Markdown("start", 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true }, metrics);
	markdown.render(20);
	markdown.setText("start grows until it wraps onto another line");
	markdown.render(20);
	const state = markdown as unknown as {
		incrementalPlainContentLines?: string[];
		incrementalNormalizedText?: string;
		incrementalTokenContentLines?: string[][];
		incrementalPlainStylePrefix: string;
		incrementalPlainStyleSuffix: string;
		incrementalPlainTailStylePrefix: string;
	};
	const largeLines = state.incrementalPlainContentLines;
	assert.ok(largeLines && largeLines.length > 1);

	markdown.setText("small");
	assert.deepEqual(markdown.render(20), new Markdown("small", 0, 0, PLAIN_THEME).render(20));
	assert.notEqual(state.incrementalPlainContentLines, largeLines);
	assert.equal(metrics.lastFallbackReason, "not-append");
	assert.equal(metrics.cachedSourceCharacters, 5);

	markdown.setText("small grows");
	markdown.render(20);
	markdown.render(10);
	assert.equal(metrics.lastFallbackReason, "width-changed");
	markdown.invalidate();
	assert.equal(state.incrementalPlainContentLines, undefined);
	assert.equal(state.incrementalNormalizedText, undefined);
	assert.equal(state.incrementalTokenContentLines, undefined);
	assert.equal(state.incrementalPlainStylePrefix, "");
	assert.equal(state.incrementalPlainStyleSuffix, "");
	assert.equal(state.incrementalPlainTailStylePrefix, "");
	assert.equal(metrics.cachedTokenCount, 0);
	assert.equal(metrics.cachedRenderedLines, 0);
	assert.equal(metrics.cachedSourceCharacters, 0);

	markdown.setText("**bold**\n\n" + "x".repeat(256 * 1024 + 1));
	markdown.render(80);
	assert.equal(metrics.lastFallbackReason, "text-capacity");
	assert.equal(metrics.cachedSourceCharacters, 0);
	assert.equal(metrics.cachedRenderedLines, 0);
});

test("large plain streams reuse bounded tails across the block cache limit without retaining previous sources", () => {
	const metrics = createMetrics();
	const md = new Markdown("", 1, 1, PLAIN_THEME, undefined, { incrementalRenderCache: true }, metrics);
	const prefix = "中文 word ".repeat(32768);
	const first = prefix + "a";
	md.setText(prefix);
	const old = md.render(86);
	const copy = old.slice();
	md.setText(first);
	assert.deepEqual(md.render(86), new Markdown(first, 1, 1, PLAIN_THEME).render(86));
	assert.equal(metrics.incrementalUpdates, 1);
	assert.equal(metrics.cachedSourceCharacters, 0);
	assert.deepEqual(old, copy);
	md.setText(first + "b");
	md.setText(first + "bc");
	assert.deepEqual(md.render(86), new Markdown(first + "bc", 1, 1, PLAIN_THEME).render(86));
	assert.equal(metrics.fullFallbacks, 1);
	assert.equal(metrics.incrementalUpdates, 2);
	assert.ok(metrics.sourceCharactersRewrapped < prefix.length + 256);
	const replacement = "changed " + first;
	md.setText(replacement);
	md.setText(replacement + "d");
	assert.deepEqual(md.render(86), new Markdown(replacement + "d", 1, 1, PLAIN_THEME).render(86));
	assert.equal(metrics.fullFallbacks, 2);
	assert.deepEqual(md.render(63), new Markdown(replacement + "d", 1, 1, PLAIN_THEME).render(63));
	md.setText(replacement + "de");
	assert.deepEqual(md.render(63), new Markdown(replacement + "de", 1, 1, PLAIN_THEME).render(63));
	assert.equal(metrics.incrementalUpdates, 3);
	md.setText(replacement + "de **strong**");
	assert.deepEqual(md.render(63), new Markdown(replacement + "de **strong**", 1, 1, PLAIN_THEME).render(63));
	assert.equal(metrics.cachedRenderedLines, 0);
});

test("large plain checkpoints reject changed transform output and release after invalidation", () => {
	const metrics = createMetrics();
	const raw = "word ".repeat(53000);
	let changed = false;
	const transform = (text: string) => changed ? "replaced " + text : text;
	const md = new Markdown(raw, 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true, transform }, metrics);
	md.render(90);
	assert.ok(metrics.cachedRenderedLines > 0);
	changed = true;
	md.setText(raw + "next");
	assert.deepEqual(md.render(90), new Markdown(transform(raw + "next"), 0, 0, PLAIN_THEME).render(90));
	assert.equal(metrics.cachedRenderedLines, 0);
	changed = false;
	md.setText(raw + "next again");
	md.render(90);
	assert.ok(metrics.cachedRenderedLines > 0);
	md.invalidate();
	assert.equal(metrics.cachedRenderedLines, 0);
});

test("streaming respects top-level token, rendered character and tail budgets", () => {
	const metrics = createMetrics();
	const md = new Markdown("# h\n".repeat(8192), 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true }, metrics);
	md.render(8);
	assert.equal(metrics.cachedTokenCount, 8192);
	md.setText("# h\n".repeat(8193));
	md.render(8);
	assert.equal(metrics.cachedTokenCount, 0);
	md.setText("a");
	md.render(4 * 1024 * 1024);
	assert.equal(metrics.cachedRenderedLines, 1);
	md.render(4 * 1024 * 1024 + 1);
	assert.equal(metrics.cachedRenderedLines, 0);
	md.render(80);
	md.setText("a".repeat(4096));
	md.render(80);
	assert.equal(metrics.incrementalUpdates, 1);
	md.setText("a".repeat(8193));
	md.render(80);
	assert.equal(metrics.incrementalUpdates, 1);
	assert.equal(metrics.lastFallbackReason, "tail-capacity");
});

test("an abnormally large pending grapheme drops the incremental tail checkpoint", () => {
	const metrics = createMetrics();
	const markdown = new Markdown("e", 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true }, metrics);
	markdown.render(20);
	markdown.setText(`e${"\u0301".repeat(4_096)}`);
	const lines = markdown.render(20);
	assert.deepEqual(lines, new Markdown(`e${"\u0301".repeat(4_096)}`, 0, 0, PLAIN_THEME).render(20));
	assert.equal(metrics.lastFallbackReason, "tail-capacity");
	assert.equal(metrics.cachedSourceCharacters, 0);
	assert.equal(metrics.cachedRenderedLines, 0);
});

test("incremental Markdown cache is instance-local and transform output remains golden", () => {
	const first = new Markdown("alpha", 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true });
	const second = new Markdown("beta", 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true });
	first.render(20);
	second.render(20);
	const firstState = first as unknown as { incrementalPlainContentLines?: string[] };
	const secondState = second as unknown as { incrementalPlainContentLines?: string[] };
	assert.notEqual(firstState.incrementalPlainContentLines, secondState.incrementalPlainContentLines);
	assertStreamingGolden(["transform", "transform grows", "transform grows safely"], 20, PLAIN_THEME, {
		transform: identityStyle,
	});
});

test("incremental fallback reasons identify unsafe, styled, structural, width, and replacement boundaries", () => {
	const metrics = createMetrics();
	const markdown = new Markdown("plain", 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true }, metrics);
	markdown.render(20);
	markdown.setText("plain*");
	markdown.render(20);
	assert.equal(metrics.lastFallbackReason, "unsafe-source");

	const replacementMetrics = createMetrics();
	const replacement = new Markdown(
		"plain replacement",
		0,
		0,
		PLAIN_THEME,
		undefined,
		{ incrementalRenderCache: true },
		replacementMetrics,
	);
	replacement.render(20);
	replacement.setText("replacement");
	replacement.render(20);
	assert.equal(replacementMetrics.lastFallbackReason, "not-append");

	replacement.setText("replacement grows");
	replacement.render(20);
	replacement.render(10);
	assert.equal(replacementMetrics.lastFallbackReason, "width-changed");

	const structuralMetrics = createMetrics();
	const structural = new Markdown("- item", 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true }, structuralMetrics);
	structural.render(20);
	assert.equal(structuralMetrics.lastFallbackReason, "unsupported-block");

	const styledMetrics = createMetrics();
	const styled = new Markdown(
		"styled",
		0,
		0,
		PLAIN_THEME,
		{ italic: true },
		{ incrementalRenderCache: true },
		styledMetrics,
	);
	styled.render(20);
	assert.equal(styledMetrics.lastFallbackReason, "styled-content");
});

test("ordered list markers at EOF match full parsing during text and thinking streams", () => {
	for (const style of [undefined, { italic: true }]) for (const marker of [".", ")"]) {
		const candidate = new Markdown("23", 1, 0, SYNTAX_TRANSITION_THEME, style, { incrementalRenderCache: true });
		candidate.render(30);
		for (const source of ["23" + marker, "23" + marker + " item"]) {
			candidate.setText(source);
			assert.deepEqual(candidate.render(30), new Markdown(source, 1, 0, SYNTAX_TRANSITION_THEME, style).render(30));
		}
	}
});

test("safe append checkpoints remain golden across deterministic randomized streams", () => {
	let seed = 0x51a7e123;
	const nextRandom = (): number => {
		seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
		return seed;
	};
	const seeds = ["x", "1", "--", "www", "https", "user", "ordinary"];
	const chunks = [
		"a", "b", "Z", "0", " ", ".", ",", "(", ")", ":", "/", "@", "-", "+",
		"中", "文", "🙂", "e\u0301", "👨‍👩‍👧‍👦",
	];
	for (let stream = 0; stream < 100; stream++) {
		let source = seeds[stream % seeds.length]!;
		const width = 4 + (nextRandom() % 40);
		const candidate = new Markdown(
			source,
			1,
			0,
			SYNTAX_TRANSITION_THEME,
			undefined,
			{ incrementalRenderCache: true },
		);
		for (let update = 0; update < 200; update++) {
			const chunk = chunks[nextRandom() % chunks.length]!;
			if (chunk === " " && source.endsWith(" ")) continue;
			source += chunk;
			candidate.setText(source);
			assert.deepEqual(
				candidate.render(width),
				new Markdown(source, 1, 0, SYNTAX_TRANSITION_THEME).render(width),
				`stream ${stream}, update ${update}, width ${width}`,
			);
		}
	}
});

test("incremental Markdown and wrapping hot functions do not add closures maps sets or array transforms", () => {
	const markdownPath = resolve("packages/tui/src/components/markdown.ts");
	const markdownSource = ts.createSourceFile(
		markdownPath,
		readFileSync(markdownPath, "utf8"),
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const utilsPath = resolve("packages/tui/src/utils.ts");
	const utilsSource = ts.createSourceFile(
		utilsPath,
		readFileSync(utilsPath, "utf8"),
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const methodNames = new Set([
		"hasIncrementalPlainSyntaxTransition",
		"hasIncrementalDocumentPrefixTransition",
		"hasIncrementalAutolinkTransition",
		"hasPotentialEmailInTrailingWord",
		"incrementalAsciiPrefixEquals",
		"renderIncrementalPlainAppend",
		"setText",
		"prepareIncrementalPlainStyle",
		"getMutableLineStylePrefix",
		"applyDefaultStyle",
		"applyIncrementalPlainStyle",
		"isIncrementalPlainRangeSafe",
		"scanIncrementalPlainTail",
		"consumeIncrementalPlainToken",
	]);
	const functionNames = new Set(["canResumeParagraph", "closedParagraphEnd", "matchingChildren", "sameCells", "sameTokens", "sameRenderedToken", "remainingTokenBudget",
		"lexMarkdown", "lexQueuedInline", "ownedTerminalFragment",
		"findLatexBlockStart", "splitIntoTokensWithAnsi", "breakLongWord", "wrapSingleLine", "isPrintableAscii",
		"findTerminalSequenceEnd", "isStandaloneRun", "terminalGraphemes", "terminalPartWidth", "updateTrackerFromText"]);
	let methodsChecked = 0;
	let functionsChecked = 0;
	let closures = 0;
	let mapsOrSets = 0;
	let arrayTransforms = 0;
	let objectLiterals = 0;
	const visitMethod = (node: ts.Node): void => {
		if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) closures++;
		if (ts.isObjectLiteralExpression(node)) objectLiterals++;
		if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) &&
			(node.expression.text === "Map" || node.expression.text === "Set")) mapsOrSets++;
		if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
			["map", "filter", "flatMap"].includes(node.expression.name.text)) arrayTransforms++;
		ts.forEachChild(node, visitMethod);
	};
	const visit = (node: ts.Node): void => {
		if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name) && methodNames.has(node.name.text)) {
			methodsChecked++;
			if (node.body) ts.forEachChild(node.body, visitMethod);
			return;
		}
		if (ts.isFunctionDeclaration(node) && node.name && functionNames.has(node.name.text)) {
			functionsChecked++;
			if (node.body) ts.forEachChild(node.body, visitMethod);
			return;
		}
		ts.forEachChild(node, visit);
	};
	visit(markdownSource);
	visit(utilsSource);
	assert.equal(methodsChecked, methodNames.size);
	assert.equal(functionsChecked, functionNames.size);
	assert.equal(closures, 0);
	assert.equal(mapsOrSets, 0);
	assert.equal(arrayTransforms, 0);
	assert.equal(objectLiterals, 0);
});

test("incremental Markdown benchmark labels CPU percentiles as 100-update batch means", () => {
	const source = readFileSync(resolve("scripts/bench/tui-markdown-incremental-wrap.ts"), "utf8");
	assert.match(source, /batchSize:\s*100/);
	assert.match(source, /cpuP50MsPerBatchMeanUpdate/);
	assert.match(source, /cpuP95MsPerBatchMeanUpdate/);
	assert.doesNotMatch(source, /cpuP50MsPerUpdate/);
	assert.doesNotMatch(source, /cpuP95MsPerUpdate/);
});

test("shared wrapping preserves Unicode clusters, ANSI boundaries and hyperlink continuation", () => {
	const link = "\x1b]8;;https://example.test\x07", close = "\x1b]8;;\x07";
	for (const fixture of [
		{ text: "abcdefghi", width: 4, lines: ["abcd", "efgh", "i"] },
		{ text: "abcd\x1b[4mefgh\x1b[24mij", width: 4, lines: ["abcd\x1b[4m\x1b[24m", "\x1b[4mefgh\x1b[24m", "ij"] },
		{ text: "ab e\u0301中文👨‍👩‍👧‍👦z", width: 4, lines: ["ab e\u0301", "中文", "👨‍👩‍👧‍👦z"] },
		{ text: `${link}abcdefgh${close}`, width: 3, lines: [`${link}abc${close}`, `${link}def${close}`, `${link}gh${close}`] },
		{ text: "中\x1b[31mabc", width: 1, lines: ["", "中", "\x1b[31ma", "\x1b[31mb", "\x1b[31mc"] },
		{ text: "ab\tcd", width: 3, lines: ["ab", "", "cd"] },
	]) {
		assert.deepEqual(wrapTextWithAnsi(fixture.text, fixture.width), fixture.lines);
		assert.deepEqual(wrapTextWithAnsiTail(fixture.text, fixture.width, 2), { lines: fixture.lines.slice(-2), skippedCount: fixture.lines.length - 2 });
	}
});

test("ANSI tracking resumes after interrupted controls and carries only active styles to the next line", () => {
	const open = "\x1b]8;;https://example.test\x1b\\", close = "\x1b]8;;\x1b\\";
	const plain = "句子。".repeat(256);
	for (const [text, lines] of [
		["a\x1b[1m\x1b[31mB\r\nC\x1b[22m\rD\x1b[0m\nEnd",
			["a\x1b[1m\x1b[31mB", "\x1b[1;31mC\x1b[22m", "\x1b[31mD\x1b[0m", "End"]],
		["a\x1b[3\x1b[32mB\nC\x1b[\nD\x1b[0m\nEnd",
			["a\x1b[3\x1b[32mB", "\x1b[32mC\x1b[", "\x1b[32mD\x1b[0m", "End"]],
		["a\x1b]8;;bad\x1b[33mB\nC\x1b[0m\nEnd", ["a\x1b]8;;bad\x1b[33mB", "\x1b[33mC\x1b[0m", "End"]],
		[plain + open + "A\n" + plain + "\nB" + close + "\nEnd", [plain + open + "A", open + plain, open + "B" + close, "End"]],
		["\x1b[31mA\n", ["\x1b[31mA", "\x1b[31m"]],
	] as const) {
		assert.deepEqual(wrapTextWithAnsi(text, 2048), lines);
		assert.deepEqual(wrapTextWithAnsiTail(text, 2048, 2), { lines: lines.slice(-2), skippedCount: lines.length - 2 });
	}
	assert.deepEqual(wrapTextWithAnsi("next", 8), ["next"]);
});

test("long ASCII wrapping bypasses Unicode segmentation and keeps only the requested tail", () => {
	const segmenter = getGraphemeSegmenter();
	const original = segmenter.segment;
	let segmentations = 0;
	segmenter.segment = function (input: string) { segmentations++; return original.call(this, input); };
	try {
		const source = "a".repeat(128 * 1024);
		const wrapped = wrapTextWithAnsi(source, 80);
		assert.equal(wrapped.join(""), source);
		assert.deepEqual(wrapTextWithAnsiTail(source, 80, 3), { lines: wrapped.slice(-3), skippedCount: wrapped.length - 3 });
		assert.equal(segmentations, 0, "ASCII wrapping must not allocate one Intl segment record per character");
	} finally { segmenter.segment = original; }
});

test("ASCII Markdown checkpoint scans avoid per-character Unicode segment records", () => {
	const segmenter = getGraphemeSegmenter(), original = segmenter.segment, metrics = createMetrics();
	let segmentations = 0;
	segmenter.segment = function (input: string) { segmentations++; return original.call(this, input); };
	try {
		let source = "word";
		const markdown = new Markdown(source, 0, 0, PLAIN_THEME, undefined, { incrementalRenderCache: true }, metrics);
		markdown.render(40);
		for (let index = 0; index < 200; index++) { source += " next"; markdown.setText(source); markdown.render(40); }
		assert.deepEqual(markdown.render(40), new Markdown(source, 0, 0, PLAIN_THEME).render(40));
		assert.equal(metrics.incrementalUpdates, 200);
		assert.equal(segmentations, 0, "ASCII checkpoint scanning must not allocate Intl records for each character");
		markdown.setText(source + " 中文e\u0301");
		assert.deepEqual(markdown.render(40), new Markdown(source + " 中文e\u0301", 0, 0, PLAIN_THEME).render(40));
		assert.ok(segmentations > 0, "mixed Unicode keeps grapheme-aware scanning");
	} finally { segmenter.segment = original; }
});

test("interrupted CSI OSC and APC scanning remains linear without retained scanner state", () => {
	const file = ts.createSourceFile("utils.ts", readFileSync(resolve("packages/tui/src/utils.ts"), "utf8"), ts.ScriptTarget.Latest, true);
	const scanner = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "findTerminalSequenceEnd")!;
	const code = ts.transpileModule(scanner.getText(file), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText
		.replaceAll("while (index < str.length) {", "while (index < str.length) { steps++;");
	const scope = { steps: 0 };
	const scan = runInNewContext(code + "; findTerminalSequenceEnd", scope) as (text: string, pos: number) => number;
	for (const prefix of ["\x1b]", "\x1b_", "\x1b[123;"]) for (const count of [128, 256, 512, 1024]) {
		const input = prefix.repeat(count);
		scope.steps = 0;
		for (let index = 0; index < input.length; index++) scan(input, index);
		assert.ok(scope.steps <= input.length, `${prefix}: ${scope.steps} visits for ${input.length} characters`);
	}
	assert.equal(scan("\x1b]8;;https://example.test\x1b\\", 0), 27);
	assert.equal(scan("\x1b[?25l", 0), 6);
	assert.equal(scan("\x1b[31\x1b[0m", 0), 0);
});
