import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { TAB_PATTERN } from "../packages/tui/src/regex.ts";
import {
	extractSegments, getGraphemeCellEnd, getGraphemeCellRange, getGraphemeCellStart,
	getOsc8LinkAtColumn, graphemeWidth, highlightTerminalColumns, sliceWithWidth,
	stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi,
} from "../packages/tui/src/utils.ts";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const originalSegment = Intl.Segmenter.prototype.segment;
let segmentCalls = 0;
let segmentedCharacters = 0;

function observeSegment(this: Intl.Segmenter, input: string): Intl.Segments {
	segmentCalls++;
	segmentedCharacters += input.length;
	return originalSegment.call(this, input);
}

// The full Unicode algorithm is the oracle; it has no edge trimming or cache.
function fullWidth(input: string): number {
	const plain = stripTerminalSequences(input.replace(TAB_PATTERN, "   "));
	let width = 0;
	for (const { segment } of segmenter.segment(plain)) width += graphemeWidth(segment);
	return width;
}

test("width matches complete grapheme measurement across ANSI and Unicode boundaries", () => {
	const fragments = [
		"", "a", " ", "0", "\t", "\r\n", "\x00", "\x7f", "\u0085",
		"中", "😀", "e\u0301", "\u0301", "\u0600", "\u200d", "\ufe0f", "\u20e3", "│", "─", "┌", "╿",
		"🇯🇵", "🇯", "👩🏽‍💻", "क्", "ष", "กํา", "ກຳ", "\u1100\u1161", "\ud800", "\udc00",
		"\x1b[31m", "\x1b[0m", "\x1b]8;;https://example.test/中\x07", "\x1b]8;;\x1b\\",
		"\x1b_pi:cursor\x07", "\x1b[", "\x1b[3\x1b[0m", "\x1b]unterminated", "\x1b[\tm",
	];
	for (const left of fragments) {
		for (const right of fragments) {
			for (const padding of [0, 1, 64]) {
				const input = "prefix ".repeat(padding) + left + right + " suffix".repeat(padding);
				assert.equal(visibleWidth(input), fullWidth(input), JSON.stringify(input));
			}
		}
	}
	let seed = 0x513ad;
	for (let index = 0; index < 10_000; index++) {
		let input = `${index}: `;
		for (let part = 0; part < 7; part++) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			input += fragments[seed % fragments.length];
		}
		input += " ".repeat(index % 121);
		assert.equal(visibleWidth(input), fullWidth(input), JSON.stringify(input));
	}
});

test("styled ASCII does not segment and Unicode cache survives unrelated padding/styles", () => {
	Intl.Segmenter.prototype.segment = observeSegment;
	segmentCalls = 0;
	segmentedCharacters = 0;
	try {
		for (let index = 0; index < 1000; index++) {
			assert.equal(visibleWidth(`\x1b[31m${index}\tASCII\x1b[0m`), String(index).length + 8);
		}
		assert.equal(segmentCalls, 0);
		const core = "渲染計測\u0600a\u0301";
		const expected = fullWidth(core);
		segmentCalls = 0;
		segmentedCharacters = 0;
		for (let index = 0; index < 1000; index++) {
			const prefix = `${index}: `;
			const suffix = " ".repeat(1 + index % 120);
			assert.equal(visibleWidth(`\x1b[3${index % 8}m${prefix}${core}${suffix}\x1b[0m`), prefix.length + expected + suffix.length);
		}
		// The shared core and these thousand short styled inputs fit together.
		assert.equal(segmentCalls, 1);
		assert.ok(segmentedCharacters <= core.length + 2);
	} finally {
		Intl.Segmenter.prototype.segment = originalSegment;
	}
});

test("all box-drawing characters use exact scalar widths and preserve Unicode boundaries", () => {
	for (let code = 0x2500; code <= 0x257f; code++) {
		const box = String.fromCodePoint(code);
		for (const neighbor of ["", "a", "中", "\u0301", "\ufe0f", "\u200d", "\u0600", "😀", "\u20e3"]) {
			for (const input of [box + neighbor, neighbor + box, `\x1b[31m${box}\x1b[0m${neighbor}`]) {
				assert.equal(visibleWidth(input), fullWidth(input), JSON.stringify(input));
			}
		}
	}
	Intl.Segmenter.prototype.segment = observeSegment;
	segmentCalls = 0;
	segmentedCharacters = 0;
	try {
		for (let index = 0; index < 1200; index++) {
			const box = String.fromCodePoint(0x2500 + index % 128);
			const row = `\x1b[1m${box} row_${index}\t${box}\x1b[0m`;
			assert.equal(visibleWidth(row), String(index).length + 10);
		}
		assert.equal(segmentCalls, 0);
		assert.equal(segmentedCharacters, 0);
	} finally {
		Intl.Segmenter.prototype.segment = originalSegment;
	}
});

test("common BMP text including CJK punctuation has exact widths without segmentation", () => {
	const punctuation: string[] = [];
	for (let code = 0x3000; code <= 0x303f; code++) {
		if (code < 0x302a || code > 0x302f) punctuation.push(String.fromCharCode(code));
	}
	const inputs = [];
	for (const left of punctuation) {
		for (const right of punctuation) {
			const pair = left + right;
			assert.equal([...segmenter.segment(pair)].length, 2);
			inputs.push(pair);
		}
	}
	assert.equal(inputs.length, 3364);
	// Check every table range against the Unicode oracle, including nonuniform
	// widths such as U+303F and edge characters around combining marks.
	for (const [start, end] of [
		[0x0370, 0x0377], [0x037a, 0x037f], [0x0384, 0x038a], [0x038c, 0x038c], [0x038e, 0x03a1],
		[0x03a3, 0x0482], [0x048a, 0x052f], [0x2500, 0x259f], [0x3041, 0x3096],
		[0x309b, 0x30ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xac00, 0xd7a3], [0xff01, 0xff60],
	]) {
		for (let code = start; code <= end; code++) inputs.push(String.fromCharCode(code));
	}
	inputs.push("\x1b[34m《中文》。、\t│█한글カナΕλλάδαРусский\x1b[0m",
		"\x1b]8;;https://example.test/😀\x07【链接】\x1b]8;;\x1b\\\x1b_cursor\x07");
	const expected = inputs.map(fullWidth);
	Intl.Segmenter.prototype.segment = observeSegment;
	segmentCalls = 0;
	try {
		for (let i = 0; i < inputs.length; i++) assert.equal(visibleWidth(inputs[i]!), expected[i]);
		assert.equal(segmentCalls, 0);
	} finally { Intl.Segmenter.prototype.segment = originalSegment; }
});

test("non-standalone units fall back across ANSI boundaries and cached prefixes", () => {
	for (const base of ["。", "あ", "한", "中", "А", "Ω", "█", "１"]) {
		for (const neighbor of ["\u302a", "\u302b", "\u302c", "\u302d", "\u302e", "\u302f", "\u3099", "\u309a",
			"\u0483", "\u0489", "\u0301", "\u0600", "\ufe0f", "\u200d", "\u1100", "\u11a8", "👩🏽‍💻", "\ud800"]) {
			for (const text of [base + neighbor, base + "\x1b[0m" + neighbor, neighbor + "\x1b[1m" + base]) {
				assert.equal(visibleWidth(text), fullWidth(text), JSON.stringify(text));
			}
		}
	}
});

test("standalone Unicode layout keeps ANSI, wide cells, links and word breaks without segmentation", () => {
	const green = "\x1b[32m";
	const reset = "\x1b[0m";
	const line = green + "【中文】。" + reset;
	const link = "\x1b]8;;https://example.test/\x07中文\x1b]8;;\x07。";
	Intl.Segmenter.prototype.segment = observeSegment;
	segmentCalls = 0;
	try {
		assert.deepEqual(wrapTextWithAnsi(line, 4), [green + "【中", green + "文】", green + "。" + reset]);
		assert.deepEqual(wrapTextWithAnsi("ΩΨΓΔΕΖΗΘ", 3), ["ΩΨΓ", "ΔΕΖ", "ΗΘ"]);
		assert.equal(truncateToWidth(line, 5, "."), green + "【中" + reset + "." + reset);
		assert.equal(truncateToWidth("中文测试", 3, "【】"), reset + "【" + reset);
		assert.deepEqual(getGraphemeCellRange(line, 3), { start: 2, end: 4 });
		assert.equal(getGraphemeCellStart(line, 5), 4);
		assert.equal(getGraphemeCellEnd(line, 5), 6);
		assert.equal(getOsc8LinkAtColumn(link, 3), "https://example.test/");
		assert.equal(getOsc8LinkAtColumn(link, 4), undefined);
		assert.deepEqual(sliceWithWidth(line, 2, 3, true), { text: green + "中", width: 2 });
		assert.deepEqual(extractSegments(line, 4, 6, 4, true), {
			before: green + "【中", beforeWidth: 4, after: green + "】。", afterWidth: 4,
		});
		assert.equal(highlightTerminalColumns(line, 2, 6, 10),
			green + "【\x1b[7m" + green + "\x1b[7m中文\x1b[27m" + green + "】。");
		assert.equal(segmentCalls, 0);
	} finally { Intl.Segmenter.prototype.segment = originalSegment; }
});

test("truncation checks nearby combining marks but does not segment an unreachable suffix", () => {
	Intl.Segmenter.prototype.segment = observeSegment;
	segmentCalls = 0;
	try {
		assert.equal(truncateToWidth("中文测试" + "字".repeat(8192) + "👨‍🎤", 2, ""), "中\x1b[0m");
		assert.equal(segmentCalls, 0);
		assert.equal(truncateToWidth("ab\u0301cde", 2, ""), "ab\u0301\x1b[0m");
		assert.ok(segmentCalls > 0);
		assert.equal(truncateToWidth("ab\u0301", 2, ""), "ab\u0301");
	} finally { Intl.Segmenter.prototype.segment = originalSegment; }
});

const widthCacheCapacity = 4096;

test("Unicode width cache keeps 4096 short keys in FIFO order across full inputs and cores", () => {
	Intl.Segmenter.prototype.segment = observeSegment;
	try {
		for (let index = 0; index < widthCacheCapacity; index++) visibleWidth(String.fromCodePoint(0xf0000 + index));
		segmentCalls = 0;
		visibleWidth(String.fromCodePoint(0xf0000));
		assert.equal(segmentCalls, 0, "the oldest key still fits");
		visibleWidth(String.fromCodePoint(0xf0000 + widthCacheCapacity));
		segmentCalls = 0;
		visibleWidth(String.fromCodePoint(0xf0000));
		assert.equal(segmentCalls, 1, "evicted input must be measured again");
		for (let index = 0; index <= widthCacheCapacity / 2; index++) visibleWidth(`prefix ${String.fromCodePoint(0xf2000 + index)} suffix`);
		segmentCalls = 0;
		visibleWidth(`prefix ${String.fromCodePoint(0xf2000)} suffix`);
		assert.equal(segmentCalls, 1, "full-input and core entries must share the same capacity");
	} finally {
		Intl.Segmenter.prototype.segment = originalSegment;
	}
});

test("width cache still evicts at one MiB of UTF-16 key data, then accepts short keys again", () => {
	const first = "中".repeat(1023) + "\ue000";
	const prefix = "界".repeat(1021);
	Intl.Segmenter.prototype.segment = observeSegment;
	try {
		visibleWidth(first);
		for (let i = 100; i < 611; i++) visibleWidth(prefix + i);
		segmentCalls = 0;
		visibleWidth(first);
		assert.equal(segmentCalls, 0, "512 keys of 1024 units fit exactly");
		visibleWidth("新");
		visibleWidth(first);
		assert.equal(segmentCalls, 1, "one more unit evicts the oldest 1024-unit key");
		visibleWidth(first);
		assert.equal(segmentCalls, 1);
	} finally { Intl.Segmenter.prototype.segment = originalSegment; }
});

test("oversized lines keep exact widths without evicting resident short Unicode keys", () => {
	Intl.Segmenter.prototype.segment = observeSegment;
	try {
		const short = "保留宽度👩🏽‍💻";
		const expected = visibleWidth(short);
		for (let i = 0; i <= widthCacheCapacity; i++) {
			const prefix = String(i);
			const line = prefix + "\x1b[31m" + "z".repeat(4096) + "\x1b[0m";
			assert.equal(visibleWidth(line), prefix.length + 4096);
		}
		segmentCalls = 0;
		assert.equal(visibleWidth(short), expected);
		assert.equal(segmentCalls, 0);
		const largeCore = "中".repeat(2048) + "👩🏽‍💻";
		const expectedLarge = fullWidth(largeCore);
		segmentCalls = 0;
		assert.equal(visibleWidth(largeCore), expectedLarge);
		assert.equal(visibleWidth(largeCore), expectedLarge);
		assert.equal(segmentCalls, 2, "each oversized Unicode core is measured on demand");
	} finally { Intl.Segmenter.prototype.segment = originalSegment; }
});

test("interrupted ANSI cores never alias raw-input widths in either call order", () => {
	const interrupted = "\x1b[\x1b[0m31mZ\x00";
	const normalized = "\x1b[31mZ\x00";
	assert.equal(fullWidth(interrupted), 5);
	assert.equal(fullWidth(normalized), 1);
	for (const reverse of [false, true]) {
		// Evict prior values to exercise both cold-cache insertion orders.
		for (let index = 0; index < widthCacheCapacity; index++) visibleWidth(String.fromCodePoint(0x10000 + index));
		const inputs = reverse ? [normalized, interrupted] : [interrupted, normalized];
		for (const input of inputs) assert.equal(visibleWidth(input), fullWidth(input));
		for (const input of inputs) assert.equal(visibleWidth(input), fullWidth(input));
		assert.equal(visibleWidth("prefix " + interrupted + " suffix"), fullWidth("prefix " + interrupted + " suffix"));
	}
});

test("width hot chain has no closures, dynamic regexes, or per-call container/wrapper construction", () => {
	const source = ts.createSourceFile("utils.ts", readFileSync("packages/tui/src/utils.ts", "utf8"), ts.ScriptTarget.Latest, true);
	const names = new Set(["visibleWidth", "rememberWidth", "ownedTerminalFragment", "terminalSimpleWidth", "isPrintableAscii", "findTerminalSequenceEnd", "graphemeWidth", "couldBeEmoji"]);
	const checked = new Set<string>();
	function visit(node: ts.Node): void {
		assert.ok(!ts.isArrowFunction(node) && !ts.isFunctionExpression(node), "hot closure");
		assert.ok(!ts.isNewExpression(node), "hot constructor");
		assert.ok(!ts.isObjectLiteralExpression(node) && !ts.isArrayLiteralExpression(node), "hot wrapper/container");
		assert.notEqual(node.kind, ts.SyntaxKind.RegularExpressionLiteral, "hot regex");
		ts.forEachChild(node, visit);
	}
	for (const statement of source.statements) {
		if (ts.isFunctionDeclaration(statement) && statement.name && names.has(statement.name.text)) {
			checked.add(statement.name.text);
			visit(statement);
		}
	}
	assert.deepEqual(checked, names);
});
