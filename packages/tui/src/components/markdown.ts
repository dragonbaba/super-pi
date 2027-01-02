import { Lexer, Marked, type Token, Tokenizer, type TokenizerExtension, type Tokens } from "marked";
import { RELEASE_COMPONENT_RENDER_CACHE } from "../component-cache.ts";
import { renderLatex } from "../latex.ts";
import {
	ANSI_RESET_PATTERN,
	CRLF_OR_CR_PATTERN,
	FILE_LINK_SCHEME,
	MARKDOWN_BRACKET_BLOCK_PATTERN,
	MARKDOWN_DOLLAR_BLOCK_PATTERN,
	MARKDOWN_DOLLAR_WHITESPACE_PATTERN,
	MARKDOWN_ENVIRONMENT_NAME_PATTERN,
	MARKDOWN_FENCE_START_PATTERN,
	MARKDOWN_IDENTIFIER_PATTERN,
	MARKDOWN_LEADING_DIGIT_PATTERN,
	MARKDOWN_LINK_SCHEME,
	MARKDOWN_ORDERED_LIST_MARKER_PATTERN,
	MARKDOWN_PENDING_BRACKET_BLOCK_PATTERN,
	MARKDOWN_PENDING_DOLLAR_BLOCK_PATTERN,
	MARKDOWN_PENDING_MATH_PATTERN,
	MARKDOWN_POSSIBLE_OPEN_INLINE,
	MARKDOWN_STRICT_STRIKETHROUGH_PATTERN,
	MARKDOWN_TRAILING_WHITESPACE_PATTERN,
	MARKDOWN_UNORDERED_LIST_MARKER_PATTERN,
	TAB_PATTERN,
	TEXT_CONTROL_PATTERN,
	TRAILING_LINE_FEED_PATTERN,
} from "../regex.ts";
import { getCapabilities, hyperlink, isImageLine } from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import {
	applyBackgroundToLine,
	cjkBreakRegex,
	getGraphemeSegmenter,
	isStandaloneRun,
	isWhitespaceChar,
	isPrintableAscii,
	ownedTerminalFragment,
	visibleWidth,
	wrapTextWithAnsi,
} from "../utils.ts";

class StrictStrikethroughTokenizer extends Tokenizer {
	override del(src: string): Tokens.Del | undefined {
		const match = MARKDOWN_STRICT_STRIKETHROUGH_PATTERN.exec(src);
		if (!match) {
			return undefined;
		}

		const text = match[2];
		return {
			type: "del",
			raw: match[0],
			text,
			tokens: this.lexer.inlineTokens(text),
		};
	}
}

interface LatexToken extends Tokens.Generic {
	type: "latex" | "latexBlock";
	text: string;
	pending?: boolean;
}

function isEscaped(source: string, index: number): boolean {
	let backslashes = 0;
	for (let position = index - 1; position >= 0 && source[position] === "\\"; position--) {
		backslashes++;
	}
	return backslashes % 2 === 1;
}

function findClosingDelimiter(source: string, closing: string, start: number): number {
	let index = source.indexOf(closing, start);
	while (index >= 0 && isEscaped(source, index)) {
		index = source.indexOf(closing, index + closing.length);
	}
	return index;
}

function looksLikePendingDollarMath(source: string): boolean {
	return MARKDOWN_PENDING_MATH_PATTERN.test(source);
}

function tokenizeInlineLatex(source: string): LatexToken | undefined {
	let opening = "";
	let closing = "";
	if (source.startsWith("$$")) {
		opening = "$$";
		closing = "$$";
	} else if (source.startsWith("\\(")) {
		opening = "\\(";
		closing = "\\)";
	} else if (source.startsWith("\\[")) {
		opening = "\\[";
		closing = "\\]";
	} else if (source.startsWith("$") && !MARKDOWN_DOLLAR_WHITESPACE_PATTERN.test(source)) {
		opening = "$";
		closing = "$";
	} else {
		return undefined;
	}

	const closingIndex = findClosingDelimiter(source, closing, opening.length);
	if (
		closingIndex >= 0 &&
		opening === "$" &&
		(MARKDOWN_TRAILING_WHITESPACE_PATTERN.test(source.slice(opening.length, closingIndex)) ||
			MARKDOWN_LEADING_DIGIT_PATTERN.test(source.slice(closingIndex + 1)) ||
			(MARKDOWN_ENVIRONMENT_NAME_PATTERN.test(source.slice(opening.length, closingIndex)) &&
				MARKDOWN_IDENTIFIER_PATTERN.test(source.slice(closingIndex + 1))) ||
			source.slice(opening.length, closingIndex).includes("`"))
	) {
		return undefined;
	}

	if (closingIndex < 0) {
		const pendingSource = source.slice(opening.length);
		if (opening.startsWith("\\") || looksLikePendingDollarMath(pendingSource)) {
			return { type: "latex", raw: source, text: pendingSource, pending: true };
		}
		return undefined;
	}

	const text = source.slice(opening.length, closingIndex);
	if (!text || text.includes("\n")) {
		return undefined;
	}

	const raw = source.slice(0, closingIndex + closing.length);
	return { type: "latex", raw, text };
}

function tokenizeBlockLatex(source: string): LatexToken | undefined {
	const dollarMatch = MARKDOWN_DOLLAR_BLOCK_PATTERN.exec(source);
	if (dollarMatch?.[1]) {
		return { type: "latexBlock", raw: dollarMatch[0], text: dollarMatch[1].trim() };
	}

	const bracketMatch = MARKDOWN_BRACKET_BLOCK_PATTERN.exec(source);
	if (bracketMatch?.[1]) {
		return { type: "latexBlock", raw: bracketMatch[0], text: bracketMatch[1].trim() };
	}

	const pendingBracket = MARKDOWN_PENDING_BRACKET_BLOCK_PATTERN.exec(source);
	if (pendingBracket) {
		return { type: "latexBlock", raw: pendingBracket[0], text: pendingBracket[1], pending: true };
	}
	const pendingDollar = MARKDOWN_PENDING_DOLLAR_BLOCK_PATTERN.exec(source);
	if (pendingDollar?.[1] && looksLikePendingDollarMath(pendingDollar[1])) {
		return { type: "latexBlock", raw: pendingDollar[0], text: pendingDollar[1], pending: true };
	}
	return undefined;
}

// Marked passes the remaining source minus its first character before each
// paragraph. Only a block opener before the next blank line can interrupt it.
export function findLatexBlockStart(source: string): number | undefined {
	let start = 0;
	while (start < source.length) {
		let index = start;
		// Markdown normalizes tabs before lexing. Match marked's space-only
		// paragraph boundary even if the tokenizer receives an unexpanded tab.
		while (source.charCodeAt(index) === 32) index++;
		if (start > 0 && source.charCodeAt(index) === 10) return undefined;
		if (index - start <= 3 && (source.startsWith("$$", index) || source.startsWith("\\[", index))) return start;
		const newline = source.indexOf("\n", index);
		if (newline < 0) return undefined;
		start = newline + 1;
	}
	return undefined;
}

const LATEX_MARKDOWN_EXTENSIONS: readonly TokenizerExtension[] = [
	{
		name: "latexBlock",
		level: "block",
		start: findLatexBlockStart,
		tokenizer: tokenizeBlockLatex,
	},
	{
		name: "latex",
		level: "inline",
		start(source) {
			let firstIndex = source.indexOf("$");
			const parenthesisIndex = source.indexOf("\\(");
			if (parenthesisIndex >= 0 && (firstIndex < 0 || parenthesisIndex < firstIndex)) firstIndex = parenthesisIndex;
			const bracketIndex = source.indexOf("\\[");
			if (bracketIndex >= 0 && (firstIndex < 0 || bracketIndex < firstIndex)) firstIndex = bracketIndex;
			return firstIndex >= 0 ? firstIndex : undefined;
		},
		tokenizer: tokenizeInlineLatex,
	},
];

function trimPartialClosingFences(tokens: readonly Token[]): void {
	const token = tokens[tokens.length - 1];
	if (token?.type === "list") {
		trimPartialClosingFences(token.items[token.items.length - 1]?.tokens ?? []);
		return;
	}
	if (token?.type === "blockquote") {
		trimPartialClosingFences(token.tokens ?? []);
		return;
	}
	if (token?.type !== "code") {
		return;
	}

	// Trim streamed partial closing fences so code blocks do not shrink/flicker
	// when the final fence character arrives. See https://github.com/earendil-works/pi/issues/5825.
	const marker = MARKDOWN_FENCE_START_PATTERN.exec(token.raw)?.[1];
	if (!marker) return;
	const lastLineStart = token.raw.lastIndexOf("\n") + 1;
	const lastLineLength = token.raw.length - lastLineStart;
	if (lastLineLength === 0 || lastLineLength >= marker.length) {
		return;
	}
	for (let index = lastLineStart; index < token.raw.length; index++) {
		if (token.raw[index] !== marker[0]) return;
	}

	token.text = token.text.slice(0, -lastLineLength).replace(TRAILING_LINE_FEED_PATTERN, "");
}

function appendLines(target: string[], source: readonly string[]): void {
	const count = source.length;
	for (let index = 0; index < count; index++) target.push(source[index]);
}

const markdownParser = new Marked();
const markdownTokenizer = new StrictStrikethroughTokenizer();
const MAX_INCREMENTAL_MARKDOWN_TEXT_LENGTH = 256 * 1024;
const MAX_INCREMENTAL_MARKDOWN_TOKENS = 8192;
const MAX_INCREMENTAL_MARKDOWN_RENDERED_CHARACTERS = 4 * 1024 * 1024;
// Completed messages can live for a whole session. Keep only one small tree
// and charge every unwrapped code row at least one unit, even when empty.
const MAX_RESIZE_SOURCE_UNITS = 16 * 1024;
const MAX_RESIZE_TOKENS = 512;
const MAX_RESIZE_CODE_UNITS = 64 * 1024;
type ResizeCode = Tokens.Code & { resizeLines?: string[] };
const MAX_INCREMENTAL_PLAIN_TAIL_CODE_UNITS = 4 * 1024;
const MAX_INCREMENTAL_LEXICAL_PREFIX_CODE_UNITS = 7;
const MIN_INCREMENTAL_PLAIN_CONTENT_WIDTH = 2;

export type MarkdownIncrementalFallbackReason =
	| "none"
	| "cache-empty"
	| "not-append"
	| "width-changed"
	| "text-capacity"
	| "unsafe-source"
	| "unsupported-block"
	| "styled-content"
	| "style-state"
	| "syntax-transition"
	| "tail-capacity"
	| "rendered-capacity"
	| "checkpoint-mismatch";

export interface MarkdownIncrementalMetrics {
	incrementalEligibleUpdates: number;
	incrementalUpdates: number;
	fullFallbacks: number;
	sourceCharactersReparsed: number;
	sourceCharactersRewrapped: number;
	parserTokensReused: number;
	parserTokensRebuilt: number;
	renderedPrefixLinesReused: number;
	tailLinesRebuilt: number;
	cachedTokenCount: number;
	cachedRenderedLines: number;
	cachedSourceCharacters: number;
	lastFallbackReason: MarkdownIncrementalFallbackReason;
}

function sameCells(left: Tokens.TableCell[], right: Tokens.TableCell[]): boolean {
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		const a = left[i], b = right[i];
		if (a.text !== b.text || a.align !== b.align || !sameTokens(a.tokens, b.tokens)) return false;
	}
	return true;
}

function sameTokens(left: Token[] | undefined, right: Token[] | undefined): boolean {
	if (left === right) return true;
	if (!left || !right || left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		if (!sameRenderedToken(left[i], right[i])) return false;
	}
	return true;
}

// Compare actual parser output, including resolved links inside otherwise
// unchanged source. Inline runs shared by the lexer need no further traversal.
function sameRenderedToken(a: Tokens.Generic, b: Tokens.Generic): boolean {
	if (a === b) return true;
	if (a.type !== b.type) return false;
	// The closing fence may still be arriving. Only the displayed body and
	// language matter here. The caller also checks the following block.
	if (a.type === "code") return a.lang === b.lang && a.text === b.text;
	if (a.raw !== b.raw || a.text !== b.text) return false;
	switch (a.type) {
		case "table":
			if (a.rows.length !== b.rows.length || !sameCells(a.header, b.header)) return false;
			for (let i = 0; i < a.rows.length; i++) {
				if (!sameCells(a.rows[i], b.rows[i])) return false;
			}
			return true;
		case "list":
			return a.ordered === b.ordered && a.start === b.start && a.loose === b.loose && sameTokens(a.items, b.items);
		case "list_item":
			return a.task === b.task && a.checked === b.checked && a.loose === b.loose && sameTokens(a.tokens, b.tokens);
		case "heading":
			return a.depth === b.depth && sameTokens(a.tokens, b.tokens);
		case "link":
		case "image":
			return a.href === b.href && a.title === b.title && sameTokens(a.tokens, b.tokens);
		case "latex":
		case "latexBlock":
			return a.pending === b.pending;
		case "blockquote":
		case "paragraph":
		case "text":
		case "strong":
		case "em":
		case "del":
			return sameTokens(a.tokens, b.tokens);
		case "space":
		case "br":
		case "hr":
		case "escape":
		case "codespan":
		case "html":
			return true;
		default:
			return false;
	}
}
markdownParser.setOptions({
	tokenizer: markdownTokenizer,
});
markdownParser.use({ extensions: [...LATEX_MARKDOWN_EXTENSIONS] });

function remainingTokenBudget(tokens: Token[], remaining: number): number {
	remaining -= tokens.length;
	for (let i = 0; i < tokens.length && remaining >= 0; i++) {
		const token = tokens[i];
		if (token.type === "list") remaining = remainingTokenBudget(token.items, remaining);
		else if (token.type === "table") {
			for (let row = -1; row < token.rows.length && remaining >= 0; row++) {
				const cells: Tokens.TableCell[] = row < 0 ? token.header : token.rows[row];
				remaining -= cells.length;
				for (let col = 0; col < cells.length && remaining >= 0; col++) {
					remaining = remainingTokenBudget(cells[col].tokens, remaining);
				}
			}
		} else if ("tokens" in token && token.tokens) remaining = remainingTokenBudget(token.tokens, remaining);
	}
	return remaining;
}

// One numeric checkpoint per streaming component. The actual rows and parsed
// child blocks live in the existing bounded block cache.
class BlockReflow {
	tableWidths?: number[];
	paragraphEnd = 0;
	childEnd = 0;
	rows = 0;
	start = 0;
	afterLines = 0;
	wrappedRows = 0;
	childRows = 0;
	nextChild = 0;

	reset(): void {
		this.tableWidths = undefined;
		this.paragraphEnd = this.childEnd = this.rows = 0;
		this.start = this.afterLines = this.wrappedRows = this.childRows = this.nextChild = 0;
	}
}

// Marked masks an escaped astral symbol with two code units, which can
// shift even earlier emphasis spans. Embedded images own the whole line.
function canResumeParagraph(source: string): boolean {
	return !source.includes("\\") && !source.includes("\r") && !source.includes("\x1b");
}

// Only seal lines whose existing inline tokens prove that no delimiter
// remains open. Unmatched emphasis, escapes, links, HTML, math, hard breaks
// and cross-line spans must stay visible to the next full inline parse.
function closedParagraphEnd(
	source: string, tokens: Token[], rendered: string, reflow: BlockReflow,
): number {
	const start = reflow.start;
	const end = source.lastIndexOf("\n") + 1;
	if (end <= start || source.charCodeAt(end - 2) === 32 || rendered.includes("\r")) return 0;
	let offset = start;
	for (let i = 0; i < tokens.length && offset < end; i++) {
		const token = tokens[i];
		if (token.type === "text") {
			if (MARKDOWN_POSSIBLE_OPEN_INLINE.test(token.raw)) return 0;
		} else if (token.type === "strong" || token.type === "em" || token.type === "codespan") {
			if (token.raw.includes("\n") || MARKDOWN_POSSIBLE_OPEN_INLINE.test(token.text)) return 0;
		} else return 0;
		offset += token.raw.length;
	}
	if (offset < end - 1) return 0;
	let count = 0;
	for (let i = start; i < end; i++) if (source.charCodeAt(i) === 10) count++;
	let renderedLines = 1;
	for (let i = 0; i < rendered.length; i++) if (rendered.charCodeAt(i) === 10) renderedLines++;
	if (renderedLines !== count + (end === source.length ? 0 : 1)) return 0;
	reflow.afterLines = count;
	return end;
}

function matchingChildren(token: Token, previous: Token | undefined, count: number): boolean {
	if (!count || !previous) return false;
	if (token.type === "list" && previous.type === "list") {
		if (token.ordered !== previous.ordered || token.start !== previous.start || token.loose !== previous.loose ||
			token.items.length <= count || previous.items.length <= count) return false;
		for (let i = 0; i < count; i++) if (!sameRenderedToken(token.items[i], previous.items[i])) return false;
		return true;
	}
	if (token.type !== "blockquote" || previous.type !== "blockquote" || !token.tokens || !previous.tokens ||
		token.tokens.length <= count || previous.tokens.length <= count) return false;
	for (let i = 0; i < count; i++) {
		if (token.tokens[i + 1].type !== previous.tokens[i + 1].type ||
			!sameRenderedToken(token.tokens[i], previous.tokens[i])) return false;
	}
	return true;
}

// Marked fills each queued array in place. Keep only a bounded prefix of
// clean inline runs, never block tokens (the last fence can be rewritten).
function lexQueuedInline(lexer: Lexer, previous: Lexer["inlineQueue"] | undefined): void {
	const queue = lexer.inlineQueue;
	// The growing last run normally changes on every render.
	const limit = queue.length > MAX_INCREMENTAL_MARKDOWN_TOKENS || lexer.tokens.length > MAX_INCREMENTAL_MARKDOWN_TOKENS
		? 0 : queue.length - 1;
	let kept = 0;
	let remainingUnits = MAX_INCREMENTAL_MARKDOWN_TEXT_LENGTH;
	let remainingTokens = MAX_INCREMENTAL_MARKDOWN_TOKENS;
	for (let i = 0; i < queue.length; i++) {
		const item = queue[i];
		const target = item.tokens;
		remainingUnits -= item.src.length;
		if (i !== kept || i >= limit || remainingUnits < 0 || target.length || lexer.state.inLink || lexer.state.inRawBlock) {
			lexer.inlineTokens(item.src, target);
			continue;
		}
		const cached = previous?.[i];
		if (cached && cached.src === item.src) {
			for (let j = 0; j < cached.tokens.length; j++) target.push(cached.tokens[j]);
			item.src = cached.src;
		} else {
			// Token raw/text slices must not pin a different full document for
			// every paragraph as the stream grows.
			item.src = ownedTerminalFragment(item.src, 0, item.src.length);
			lexer.inlineTokens(item.src, target);
			if (lexer.state.inLink || lexer.state.inRawBlock) continue;
		}
		remainingTokens = remainingTokenBudget(target, remainingTokens);
		if (remainingTokens >= 0) kept++;
	}
	queue.length = kept;
}

function lexMarkdown(source: string, incremental: boolean, previous: Lexer["inlineQueue"] | undefined, reflow?: BlockReflow): Lexer {
	// Marked temporarily assigns its lexer to the shared tokenizer. Retaining
	// that assignment keeps the last token tree/source alive across components.
	// Restore the outer owner on reentry, or the empty initial slot at top level.
	const previousLexer = markdownTokenizer.lexer;
	try {
		const lexer = new Lexer(markdownParser.defaults);
		// A definition anywhere can change earlier links. Marked requires a
		// literal "]:", so take its full path even for possible definitions.
		if (incremental && source.length <= MAX_INCREMENTAL_MARKDOWN_TEXT_LENGTH && !source.includes("]:")) {
			// Preserve Lexer.lex normalization and re-evaluate every block boundary.
			lexer.blockTokens(source.replace(CRLF_OR_CR_PATTERN, "\n"), lexer.tokens);
			const paragraph = lexer.tokens[0];
			const offset = reflow?.paragraphEnd ?? 0;
			if (reflow && offset && canResumeParagraph(source) && lexer.tokens.length === 1 && paragraph.type === "paragraph" &&
				paragraph.raw === source && paragraph.text.length > offset &&
				lexer.inlineQueue.length === 1 && lexer.inlineQueue[0].tokens === paragraph.tokens &&
				lexer.inlineQueue[0].src === paragraph.text) {
				reflow.start = offset;
				lexer.inlineTokens(ownedTerminalFragment(paragraph.text, offset, paragraph.text.length), paragraph.tokens);
				lexer.inlineQueue.length = 0;
			} else lexQueuedInline(lexer, previous);
		} else {
			lexer.lex(source);
		}
		return lexer;
	} finally {
		markdownTokenizer.lexer = previousLexer;
	}
}

/**
 * Default text styling for markdown content.
 * Applied to all text unless overridden by markdown formatting.
 */
export interface DefaultTextStyle {
	/** Opt in to incremental paragraphs when styling only wraps text in fixed ANSI codes. */
	stableAnsi?: boolean;
	/** Foreground color function */
	color?: (text: string) => string;
	/** Background color function */
	bgColor?: (text: string) => string;
	/** Bold text */
	bold?: boolean;
	/** Italic text */
	italic?: boolean;
	/** Strikethrough text */
	strikethrough?: boolean;
	/** Underline text */
	underline?: boolean;
}

/**
 * Theme functions for markdown elements.
 * Each function takes text and returns styled text with ANSI codes.
 */
export interface MarkdownTheme {
	heading: (text: string) => string;
	link: (text: string) => string;
	linkUrl: (text: string) => string;
	code: (text: string) => string;
	codeBlock: (text: string) => string;
	codeBlockBorder: (text: string) => string;
	quote: (text: string) => string;
	quoteBorder: (text: string) => string;
	hr: (text: string) => string;
	listBullet: (text: string) => string;
	bold: (text: string) => string;
	italic: (text: string) => string;
	strikethrough: (text: string) => string;
	underline: (text: string) => string;
	highlightCode?: (code: string, lang?: string) => string[];
	/** Prefix applied to each rendered code block line (default: "  ") */
	codeBlockIndent?: string;
	/** Resolve an href to an openable terminal URL. Return undefined for plain text. */
	resolveLink?: (href: string) => string | undefined;
	/** Also show a distinct original target beside a clickable label. */
	showLinkUrls?: boolean;
}

/** Standard URL policy for themes that also resolve local files. */
export function defaultMarkdownLinkUrl(href: string): string | undefined {
	return MARKDOWN_LINK_SCHEME.test(href) && !TEXT_CONTROL_PATTERN.test(href) && URL.canParse(href) ? href : undefined;
}

function markdownLinkTarget(theme: MarkdownTheme, href: string): string | undefined {
	if (!theme.resolveLink) return defaultMarkdownLinkUrl(href);
	if (!href || TEXT_CONTROL_PATTERN.test(href)) return undefined;
	const url = theme.resolveLink(href);
	return url && !TEXT_CONTROL_PATTERN.test(url) ? url : undefined;
}

export interface MarkdownOptions {
	/** A component-owned highlighter may return undefined to present the original code immediately. */
	highlightCode?: (code: string, lang?: string) => readonly string[] | undefined;
	/** Preserve source list markers instead of normalizing them. */
	preserveOrderedListMarkers?: boolean;
	/** Preserve source backslash escapes instead of normalizing escaped punctuation. */
	preserveBackslashEscapes?: boolean;
	/** Transform source Markdown before parsing, with the exact width available for content. */
	transform?: (markdown: string, availableWidth: number) => string;
	/** Render supported LaTeX math expressions as Unicode text (default: true). */
	renderLatex?: boolean;
	/** Reuse unchanged token rendering while streaming append-only Markdown. */
	incrementalRenderCache?: boolean;
	/** For completed content with stable styling. Invalidate on paint, grammar or theme changes. */
	resizeRenderCache?: boolean;
}

function identityText(text: string): string { return text; }
const DISPLAY_LATEX_OPTIONS = { display: true };

interface InlineStyleContext {
	applyText: (text: string) => string;
	stylePrefix: string;
}

function applyTextPreservingNewlines(text: string, applyText: (text: string) => string): string {
	let start = 0;
	let result = "";
	while (start <= text.length) {
		const newline = text.indexOf("\n", start);
		if (newline === -1) return result + applyText(text.slice(start));
		result += applyText(text.slice(start, newline)) + "\n";
		start = newline + 1;
	}
	return result;
}

function buildTableBorder(columnWidths: readonly number[], left: string, separator: string, right: string): string {
	let border = left;
	for (let index = 0; index < columnWidths.length; index++) {
		if (index > 0) border += separator;
		border += "─".repeat(columnWidths[index] + 2);
	}
	return border + right;
}

export class Markdown implements Component {
	private text: string;
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private defaultTextStyle?: DefaultTextStyle;
	private theme: MarkdownTheme;
	private options: MarkdownOptions;
	private defaultStylePrefix?: string;

	// Cache for rendered output
	private cachedText?: string;
	private cachedWidth?: number;
	private cachedLines?: string[];
	private resizeTokens?: Token[];
	private resizeCodeBudget = 0;
	private incrementalNormalizedText?: string;
	private incrementalWidth?: number;
	private incrementalInlineQueue?: Lexer["inlineQueue"];
	private incrementalTokens?: Token[];
	private readonly blockReflow?: BlockReflow;
	private incrementalTokenContentLines?: string[][];
	// Owned renderToken output, truncated before the first wrapped row. Its text
	// is a subset of the bounded rendered checkpoint, never a highlighter's array.
	private incrementalCodeRows?: string[];
	private incrementalCodeIndex = -1;
	// A plain checkpoint owns only the current source, rendered lines, and the mutable final visual line.
	// Styled lines require a stable prefix/suffix wrapper.
	private incrementalPlainContentLines?: string[];
	private incrementalPlainSourceLength = 0;
	private incrementalPlainStableCharacters = 0;
	private incrementalPlainKind = 0;
	private incrementalPlainContentOffset = 0;
	private incrementalPlainTailSourceOffset = 0;
	private incrementalPlainLexicalTailSourceOffset = 0;
	private incrementalPlainPendingEmail = false;
	private incrementalPlainStableLineCount = 0;
	private incrementalPlainStylePrefix = "";
	private incrementalPlainStyleSuffix = "";
	private incrementalPlainTailStylePrefix = "";
	private plainStylePrefix = "";
	private plainStyleSuffix = "";
	private plainScanLineWidth = 0;
	private plainScanLineStart = 0;
	private plainScanStableLines = 0;
	private plainScanLeadingLongWord = false;
	private plainLexicalNextTailSourceOffset = 0;
	private incrementalAppendCandidate = false;
	private incrementalSyntaxTransitionFallback = false;
	private lastIncrementalReuseCount = 0;
	private lastParserTokenCount = 0;
	private readonly incrementalMetrics: MarkdownIncrementalMetrics | undefined;
	private readonly applyDefaultInlineText = (text: string): string => this.applyDefaultStyle(text);
	private readonly applyHeadingText = (text: string): string => this.theme.heading(this.theme.bold(text));
	private readonly applyHeadingOneText = (text: string): string => this.theme.heading(this.theme.bold(this.theme.underline(text)));
	private readonly applyQuoteText = (text: string): string => this.theme.quote(this.theme.italic(text));
	private readonly defaultInlineStyleContext: InlineStyleContext = {
		applyText: this.applyDefaultInlineText,
		stylePrefix: "",
	};

	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		options?: MarkdownOptions,
		incrementalMetrics?: MarkdownIncrementalMetrics,
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.theme = theme;
		this.defaultTextStyle = defaultTextStyle;
		this.options = options ? { ...options } : {};
		if (options?.incrementalRenderCache && !defaultTextStyle) this.blockReflow = new BlockReflow();
		this.incrementalMetrics = incrementalMetrics;
	}

	setText(text: string, reuseUnchanged = false): void {
		if (reuseUnchanged && text === this.text) return;
		// Oversized plain checkpoints have no separate source snapshot. Prove
		// continuity against the current input before replacing it, including
		// intermediate updates coalesced before the next render.
		if (this.incrementalPlainContentLines && this.incrementalNormalizedText === undefined &&
			!text.startsWith(this.text)) this.clearIncrementalCache();
		this.incrementalAppendCandidate = text.length > this.text.length;
		this.text = text;
		this.resizeTokens = undefined;
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	getLastIncrementalReuseCount(): number {
		return this.lastIncrementalReuseCount;
	}

	getLastParserTokenCount(): number {
		return this.lastParserTokenCount;
	}

	invalidate(): void {
		this.clearRenderCache();
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.clearRenderCache();
	}

	private clearRenderCache(): void {
		this.blockReflow?.reset();
		this.resizeTokens = undefined;
		this.resizeCodeBudget = 0;
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.defaultStylePrefix = undefined;
		this.defaultInlineStyleContext.stylePrefix = "";
		this.incrementalInlineQueue = undefined;
		this.incrementalNormalizedText = undefined;
		this.incrementalWidth = undefined;
		this.incrementalTokens = undefined;
		this.incrementalTokenContentLines = undefined;
		this.incrementalCodeRows = undefined;
		this.incrementalPlainContentLines = undefined;
		this.incrementalPlainSourceLength = 0;
		this.incrementalPlainStableCharacters = 0;
		this.incrementalPlainKind = 0;
		this.incrementalPlainContentOffset = 0;
		this.incrementalPlainTailSourceOffset = 0;
		this.incrementalPlainLexicalTailSourceOffset = 0;
		this.incrementalPlainPendingEmail = false;
		this.incrementalPlainStableLineCount = 0;
		this.incrementalPlainStylePrefix = "";
		this.incrementalPlainStyleSuffix = "";
		this.incrementalPlainTailStylePrefix = "";
		this.plainStylePrefix = "";
		this.plainStyleSuffix = "";
		this.plainScanLineWidth = 0;
		this.plainScanLineStart = 0;
		this.plainScanStableLines = 0;
		this.plainLexicalNextTailSourceOffset = 0;
		this.lastIncrementalReuseCount = 0;
		this.lastParserTokenCount = 0;
		this.incrementalAppendCandidate = false;
		this.incrementalSyntaxTransitionFallback = false;
		this.updateIncrementalCacheMetrics();
	}

	render(width: number): string[] {
		// Check cache
		if (this.cachedLines && this.cachedText === this.text && this.cachedWidth === width) {
			return this.cachedLines;
		}

		// Calculate available width for content (subtract horizontal padding)
		const contentWidth = Math.max(1, width - this.paddingX * 2);
		// Detach before calling extension code. Only a successful layout can
		// publish the tree again. Never retain an extension's transformed slice.
		const previousTree = this.resizeTokens;
		this.resizeTokens = undefined;
		const transformed = this.options.transform?.(this.text, contentWidth);
		const original = transformed == null || transformed === this.text;
		const text = original ? this.text : transformed;
		const tree = original ? previousTree : undefined;
		let syntaxTransitionFallback = false;
		if (
			this.options.incrementalRenderCache === true &&
			(this.incrementalPlainContentLines !== undefined || this.incrementalAppendCandidate)
		) {
			this.incrementalSyntaxTransitionFallback = false;
			const incrementalResult = this.renderIncrementalPlainAppend(text, width, contentWidth);
			if (incrementalResult) {
				this.incrementalAppendCandidate = false;
				return incrementalResult;
			}
			syntaxTransitionFallback = this.incrementalSyntaxTransitionFallback;
			this.incrementalSyntaxTransitionFallback = false;
		}

		// Don't render anything if there's no actual text
		if (!text || text.trim() === "") {
			const result: string[] = [];
			this.clearIncrementalCache();
			// Update cache
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedLines = result;
			this.incrementalAppendCandidate = false;
			return result;
		}

		// Replace tabs with 3 spaces for consistent rendering
		const normalizedText = text.replace(TAB_PATTERN, "   ");
		if (this.incrementalMetrics) {
			if (!tree) {
				this.incrementalMetrics.fullFallbacks++;
				this.incrementalMetrics.sourceCharactersReparsed += normalizedText.length;
			}
			this.incrementalMetrics.sourceCharactersRewrapped += normalizedText.length;
		}

		// Parse markdown to HTML-like tokens
		const previousInline = this.incrementalInlineQueue;
		this.incrementalInlineQueue = undefined;
		const block = this.blockReflow;
		const continuing = block && block.rows && this.incrementalWidth === width &&
			this.incrementalNormalizedText !== undefined && normalizedText.startsWith(this.incrementalNormalizedText);
		if (block) {
			if (!continuing) block.reset();
			block.start = block.afterLines = block.wrappedRows = block.childRows = block.nextChild = 0;
		}
		const lexer = tree ? undefined : lexMarkdown(normalizedText, this.options.incrementalRenderCache === true, previousInline, block);
		const tokens = tree ?? lexer!.tokens;
		this.lastParserTokenCount = tokens.length;
		if (!tree) trimPartialClosingFences(tokens);
		const saveTree = !tree && this.options.resizeRenderCache && !this.options.incrementalRenderCache &&
			original && normalizedText.length <= MAX_RESIZE_SOURCE_UNITS &&
			remainingTokenBudget(tokens, MAX_RESIZE_TOKENS) >= 0;
		this.resizeCodeBudget = saveTree ? MAX_RESIZE_CODE_UNITS : 0;

		const incrementalEligible = this.options.incrementalRenderCache === true &&
			normalizedText.length <= MAX_INCREMENTAL_MARKDOWN_TEXT_LENGTH &&
			tokens.length <= MAX_INCREMENTAL_MARKDOWN_TOKENS;
		let plainKind = 0;
		const largePlainCandidate = this.options.incrementalRenderCache === true &&
			normalizedText.length > MAX_INCREMENTAL_MARKDOWN_TEXT_LENGTH &&
			normalizedText.length <= MAX_INCREMENTAL_MARKDOWN_RENDERED_CHARACTERS &&
			tokens.length === 1 && normalizedText === this.text;
		if (!block?.start && (incrementalEligible || largePlainCandidate) && contentWidth >= MIN_INCREMENTAL_PLAIN_CONTENT_WIDTH) {
			if (this.defaultTextStyle && (!this.defaultTextStyle.stableAnsi || this.defaultTextStyle.bgColor)) {
				if (this.incrementalMetrics) this.incrementalMetrics.lastFallbackReason = "styled-content";
			} else {
				plainKind = this.getIncrementalPlainKind(normalizedText, tokens);
				if (plainKind === 0 && this.incrementalMetrics) this.incrementalMetrics.lastFallbackReason = "unsupported-block";
			}
			if (plainKind !== 0 && !this.isIncrementalPlainRangeSafe(normalizedText, plainKind === 1 ? 0 : plainKind)) {
				if (this.incrementalMetrics) this.incrementalMetrics.lastFallbackReason = "unsafe-source";
				plainKind = 0;
			}
		}
		if (
			plainKind !== 0 &&
			this.incrementalNormalizedText !== undefined &&
			!this.incrementalAppendCandidate &&
			this.incrementalWidth === width
		) {
			plainKind = 0;
		}
		const cacheBlocks = incrementalEligible && plainKind === 0;
		// Only the last top-level fence needs a row checkpoint while streaming.
		let codeIndex = -1;
		if (cacheBlocks) {
			for (let i = tokens.length - 1; i >= 0; i--) {
				if (tokens[i].type === "code") {
					codeIndex = i;
					break;
				}
			}
		}
		const previousTokens = this.incrementalTokens;
		const reflow = cacheBlocks && tokens.length === 1 &&
			(tokens[0].type !== "table" || tokens[0].raw === normalizedText) ? block : undefined;
		if (reflow && tokens[0].type !== "table") reflow.tableWidths = undefined;
		if (reflow && matchingChildren(tokens[0], previousTokens?.[0], reflow.childEnd)) reflow.start = reflow.childEnd;
		let paragraphEnd = 0;
		let childEnd = reflow?.start ? reflow.childEnd : 0;
		let prefixRows = 0;
		let reuseCount = 0;
		if (
			cacheBlocks &&
			this.incrementalNormalizedText !== undefined &&
			this.incrementalWidth === width &&
			previousTokens &&
			this.incrementalTokenContentLines
		) {
			if (tokens.length === 1 && codeIndex === 0 && previousTokens.length === 1 &&
				sameRenderedToken(tokens[0], previousTokens[0])) {
				reuseCount = 1;
			} else if (normalizedText.startsWith(this.incrementalNormalizedText)) {
				// Repaint the trailing block. Earlier blocks can also depend on
				// the next block's type for their bottom margin.
				const comparable = Math.min(tokens.length, previousTokens.length) - 1;
				while (reuseCount < comparable &&
					tokens[reuseCount + 1].type === previousTokens[reuseCount + 1].type &&
					sameRenderedToken(tokens[reuseCount], previousTokens[reuseCount])) reuseCount++;
			}
		}
		this.lastIncrementalReuseCount = reuseCount;
		if (this.incrementalMetrics) {
			const reused = tree ? tokens.length : reuseCount;
			this.incrementalMetrics.parserTokensReused += reused;
			this.incrementalMetrics.parserTokensRebuilt += tokens.length - reused;
		}
		const leftMargin = " ".repeat(this.paddingX);
		const rightMargin = " ".repeat(this.paddingX);
		const bgFn = this.defaultTextStyle?.bgColor;
		const tokenContentLines = cacheBlocks ? new Array<string[]>(tokens.length) : undefined;
		const contentLines: string[] = [];
		let padding = "";
		let plainWrappedLines: string[] | undefined;
		const sameBlock = codeIndex >= 0 && codeIndex === this.incrementalCodeIndex && this.incrementalWidth === width;
		let codeRows = sameBlock && codeIndex < reuseCount ? this.incrementalCodeRows : undefined;
		let renderedCharacterCount = 0;
		for (let i = 0; i < tokens.length; i++) {
			let lines: string[];
			if (i < reuseCount) {
				lines = this.incrementalTokenContentLines![i];
			} else {
				const token = tokens[i];
				const tokenLines = this.renderToken(token, contentWidth, tokens[i + 1]?.type, undefined, reflow);
				const wrappedLines: string[] = [];
				lines = [];
				if (reflow?.start) {
					const previous = this.incrementalTokenContentLines![0];
					prefixRows = reflow.rows;
					for (let row = 0; row < prefixRows; row++) lines.push(previous[row]);
					if (this.incrementalMetrics) this.incrementalMetrics.renderedPrefixLinesReused += prefixRows;
				}
				if (reflow && token.type === "paragraph" && token.tokens && token.raw === normalizedText &&
					normalizedText.includes("\n") && canResumeParagraph(normalizedText) &&
					!isImageLine(tokenLines[0])) {
					paragraphEnd = closedParagraphEnd(normalizedText, token.tokens, tokenLines[0], reflow);
				}
				let reused = 0;
				let simpleRows = tokenLines.length;
				if (i === codeIndex && !bgFn) {
					codeRows = tokenLines;
					const previous = this.incrementalCodeRows;
					const painted = this.incrementalTokenContentLines?.[i];
					// Re-evaluate the full highlighter first. An edit at the end may
					// recolor earlier lines even when the source prefix is unchanged.
					if (sameBlock && previous && painted) {
						const limit = Math.min(previous.length, tokenLines.length);
						while (reused < limit && previous[reused] === tokenLines[reused]) {
							lines.push(painted[reused]);
							reused++;
						}
						if (this.incrementalMetrics) this.incrementalMetrics.renderedPrefixLinesReused += reused;
					}
				}
				for (let row = reused; row < tokenLines.length; row++) {
					const line = tokenLines[row];
					if (paragraphEnd && reflow) {
						appendLines(wrappedLines, wrapTextWithAnsi(line, contentWidth, reflow));
					} else if (isImageLine(line) || (!line.includes("\n") && !line.includes("\r") && visibleWidth(line) <= contentWidth)) {
						wrappedLines.push(line);
					} else {
						if (row < simpleRows) simpleRows = row;
						appendLines(wrappedLines, wrapTextWithAnsi(line, contentWidth));
					}
					if (reflow && row + 1 === reflow.childRows) {
						childEnd = reflow.nextChild;
						prefixRows += wrappedLines.length;
					}
				}
				if (i === codeIndex && codeRows && simpleRows < tokenLines.length) codeRows.length = simpleRows;
				if (plainKind !== 0 && i === 0) plainWrappedLines = wrappedLines;
				for (const line of wrappedLines) {
					if (isImageLine(line)) { lines.push(line); continue; }
					const lineWithMargins = leftMargin + line + rightMargin;
					if (bgFn) lines.push(applyBackgroundToLine(lineWithMargins, width, bgFn));
					else {
						const visibleLen = visibleWidth(lineWithMargins);
						const missing = Math.max(0, width - visibleLen);
						if (padding.length !== missing) padding = " ".repeat(missing);
						lines.push(lineWithMargins + padding);
					}
				}
			}
			if (tokenContentLines) tokenContentLines[i] = lines;
			for (const line of lines) {
				contentLines.push(line);
				renderedCharacterCount += line.length;
			}
		}
		const emptyLines: string[] = [];
		if (this.paddingY > 0) {
			const emptyLine = " ".repeat(width);
			for (let i = 0; i < this.paddingY; i++) {
				emptyLines.push(bgFn ? applyBackgroundToLine(emptyLine, width, bgFn) : emptyLine);
			}
		}
		const result = emptyLines.length ? emptyLines.concat(contentLines, emptyLines) : contentLines;
		if (plainKind !== 0 && plainWrappedLines &&
			renderedCharacterCount + 2 * this.paddingY * width <= MAX_INCREMENTAL_MARKDOWN_RENDERED_CHARACTERS) {
			this.establishIncrementalPlainCheckpoint(
				normalizedText,
				width,
				contentWidth,
				plainKind,
				result,
				plainWrappedLines,
				renderedCharacterCount,
			);
		} else if (cacheBlocks && renderedCharacterCount <= MAX_INCREMENTAL_MARKDOWN_RENDERED_CHARACTERS) {
			if (lexer?.inlineQueue.length) this.incrementalInlineQueue = lexer.inlineQueue;
			this.incrementalNormalizedText = normalizedText;
			this.incrementalWidth = width;
			// Retain a lone container only when it has reusable children.
			this.incrementalTokens = (tokens.length > 1 || codeIndex === 0 || (childEnd > 0 && !reflow?.tableWidths)) &&
				remainingTokenBudget(tokens, MAX_INCREMENTAL_MARKDOWN_TOKENS) >= 0 ? tokens : undefined;
			if (block) {
				if (paragraphEnd && block.wrappedRows) {
					block.paragraphEnd = paragraphEnd;
					block.childEnd = 0;
					block.rows = prefixRows + block.wrappedRows;
				} else if (childEnd && (this.incrementalTokens || reflow?.tableWidths)) {
					block.paragraphEnd = 0;
					block.childEnd = childEnd;
					block.rows = prefixRows;
				} else if (!reflow?.start || !block.paragraphEnd) block.reset();
			}
			this.incrementalTokenContentLines = tokenContentLines;
			this.incrementalCodeRows = codeRows;
			this.incrementalCodeIndex = codeRows ? codeIndex : -1;
			this.incrementalPlainContentLines = undefined;
			this.incrementalPlainLexicalTailSourceOffset = 0;
			this.incrementalPlainPendingEmail = false;
		} else {
			this.clearIncrementalCache();
		}
		this.updateIncrementalCacheMetrics();

		// Update cache
		if (tree || (saveTree && this.resizeCodeBudget >= 0)) this.resizeTokens = tokens;
		this.cachedText = this.text;
		this.cachedWidth = width;
		this.cachedLines = result.length > 0 ? result : [""];
		this.incrementalAppendCandidate = false;
		if (syntaxTransitionFallback && this.incrementalMetrics) {
			this.incrementalMetrics.lastFallbackReason = "syntax-transition";
		}

		return this.cachedLines;
	}

	private renderIncrementalPlainAppend(text: string, width: number, contentWidth: number): string[] | undefined {
		const metrics = this.incrementalMetrics;
		const large = text.length > MAX_INCREMENTAL_MARKDOWN_TEXT_LENGTH;
		if (large && (text.length > MAX_INCREMENTAL_MARKDOWN_RENDERED_CHARACTERS || text !== this.text ||
			!this.incrementalPlainContentLines)) {
			if (metrics) metrics.lastFallbackReason = "text-capacity";
			return undefined;
		}
		const previousText = this.incrementalNormalizedText;
		const previousLines = this.incrementalPlainContentLines;
		if (previousText === undefined && (!large || !previousLines)) {
			if (metrics) metrics.lastFallbackReason = "cache-empty";
			return undefined;
		}
		if (this.incrementalWidth !== width || contentWidth < MIN_INCREMENTAL_PLAIN_CONTENT_WIDTH) {
			if (metrics) metrics.lastFallbackReason = "width-changed";
			return undefined;
		}
		const previousLength = previousText?.length ?? this.incrementalPlainSourceLength;
		if (text.length <= previousLength || (previousText !== undefined && !text.startsWith(previousText))) {
			this.incrementalAppendCandidate = false;
			if (metrics) metrics.lastFallbackReason = "not-append";
			return undefined;
		}
		if (previousLines === undefined) {
			if (metrics) metrics.lastFallbackReason = "cache-empty";
			return undefined;
		}
		if (!this.isIncrementalPlainRangeSafe(text, previousLength)) {
			if (metrics) metrics.lastFallbackReason = "unsafe-source";
			return undefined;
		}
		if (metrics) metrics.incrementalEligibleUpdates++;

		// The retained source tail is the pending word/grapheme and final visual line state. Re-scanning it
		// is bounded by the wrap width, while earlier source/tokens/rendered strings remain reusable.
		const sourceTailStart = this.incrementalPlainContentOffset + this.incrementalPlainTailSourceOffset;
		if (text.length - sourceTailStart > MAX_INCREMENTAL_PLAIN_TAIL_CODE_UNITS) {
			if (metrics) metrics.lastFallbackReason = "tail-capacity";
			this.clearIncrementalCache();
			return undefined;
		}
		if (this.hasIncrementalPlainSyntaxTransition(text, previousLength)) {
			this.incrementalSyntaxTransitionFallback = true;
			if (metrics) metrics.lastFallbackReason = "syntax-transition";
			return undefined;
		}
		// A stable wrapped row can contain slices of its input. Keep those
		// slices from pinning a different full source for each delivery.
		const sourceTail = ownedTerminalFragment(text, sourceTailStart, text.length);
		this.scanIncrementalPlainTail(sourceTail, contentWidth);
		let styledTail = sourceTail;
		const styled = this.incrementalPlainKind !== 1 || this.defaultTextStyle !== undefined;
		if (styled) {
			// After a space wraps, the next line can already contain an ANSI
			// prefix. A growing word that now needs splitting can flush that
			// prefix on a line of its own. Recompute with the preceding space.
			if (this.plainScanLeadingLongWord && sourceTailStart > this.incrementalPlainContentOffset &&
				text.charCodeAt(sourceTailStart - 1) === 0x20) {
				if (metrics) metrics.lastFallbackReason = "checkpoint-mismatch";
				return undefined;
			}
			const styledSourceTail = this.applyIncrementalPlainStyle(sourceTail, this.incrementalPlainKind);
			const sourceOffset = this.incrementalPlainStylePrefix.length;
			if (
				styledSourceTail.length !== sourceOffset + sourceTail.length + this.incrementalPlainStyleSuffix.length ||
				!styledSourceTail.startsWith(this.incrementalPlainStylePrefix) ||
				!styledSourceTail.startsWith(sourceTail, sourceOffset) ||
				!styledSourceTail.startsWith(this.incrementalPlainStyleSuffix, sourceOffset + sourceTail.length)
			) {
				if (metrics) metrics.lastFallbackReason = "style-state";
				return undefined;
			}
			styledTail = this.incrementalPlainTailStylePrefix === this.incrementalPlainStylePrefix
				? styledSourceTail
				: this.incrementalPlainTailStylePrefix + sourceTail + this.incrementalPlainStyleSuffix;
		}
		const wrappedTail = wrapTextWithAnsi(styledTail, contentWidth);
		const hasMutableTailLine = this.plainScanLineWidth > 0;
		const expectedTailLines = this.plainScanStableLines + (hasMutableTailLine ? 1 : 0);
		if (wrappedTail.length !== expectedTailLines) {
			if (metrics) metrics.lastFallbackReason = "checkpoint-mismatch";
			return undefined;
		}
		let nextTailStylePrefix = "";
		if (styled) {
			const prefix = this.getMutableLineStylePrefix(wrappedTail, sourceTail, this.incrementalPlainStyleSuffix);
			if (prefix === undefined) {
				if (metrics) metrics.lastFallbackReason = "style-state";
				return undefined;
			}
			nextTailStylePrefix = prefix;
		}

		const leftMargin = " ".repeat(this.paddingX);
		const rightMargin = " ".repeat(this.paddingX);
		const bgFn = this.defaultTextStyle?.bgColor;
		// The public result must remain a snapshot. Copy stable references
		// once into that result, including padding, without recounting rows.
		const tailStart = this.paddingY + this.incrementalPlainStableLineCount;
		const result = new Array<string>(tailStart + wrappedTail.length + this.paddingY);
		for (let index = 0; index < tailStart; index++) result[index] = previousLines[index]!;
		for (let index = 0; index < this.paddingY; index++) result[tailStart + wrappedTail.length + index] = previousLines[index]!;
		let renderedCharacterCount = this.incrementalPlainStableCharacters;
		for (let index = 0; index < wrappedTail.length; index++) {
			const wrappedLine = wrappedTail[index]!;
			const lineWithMargins = leftMargin + wrappedLine + rightMargin;
			let line: string;
			if (bgFn) line = applyBackgroundToLine(lineWithMargins, width, bgFn);
			else {
				const visibleLength = visibleWidth(lineWithMargins);
				line = lineWithMargins + " ".repeat(Math.max(0, width - visibleLength));
			}
			result[tailStart + index] = line;
			renderedCharacterCount += line.length;
		}
		if (renderedCharacterCount + 2 * this.paddingY * width > MAX_INCREMENTAL_MARKDOWN_RENDERED_CHARACTERS) {
			if (metrics) metrics.lastFallbackReason = "rendered-capacity";
			return undefined;
		}

		this.incrementalNormalizedText = large ? undefined : text;
		this.incrementalPlainSourceLength = text.length;
		this.incrementalPlainContentLines = result;
		this.incrementalPlainStableCharacters = renderedCharacterCount -
			(hasMutableTailLine ? result[tailStart + this.plainScanStableLines].length : 0);
		this.incrementalPlainTailSourceOffset += this.plainScanLineStart;
		this.incrementalPlainLexicalTailSourceOffset = this.plainLexicalNextTailSourceOffset;
		this.incrementalPlainStableLineCount += this.plainScanStableLines;
		this.incrementalPlainTailStylePrefix = nextTailStylePrefix;
		this.incrementalTokens = undefined;
		this.incrementalTokenContentLines = undefined;
		this.incrementalCodeRows = undefined;
		this.lastIncrementalReuseCount = 1;
		this.lastParserTokenCount = 1;

		this.cachedText = this.text;
		this.cachedWidth = width;
		this.cachedLines = result.length > 0 ? result : [""];
		if (metrics) {
			metrics.incrementalUpdates++;
			metrics.sourceCharactersReparsed += text.length - previousLength;
			metrics.sourceCharactersRewrapped += sourceTail.length;
			metrics.parserTokensReused++;
			metrics.renderedPrefixLinesReused += this.incrementalPlainStableLineCount - this.plainScanStableLines;
			metrics.tailLinesRebuilt += wrappedTail.length;
			metrics.lastFallbackReason = "none";
		}
		this.updateIncrementalCacheMetrics();
		return this.cachedLines;
	}

	private getIncrementalPlainKind(source: string, tokens: readonly Token[]): number {
		if (tokens.length !== 1) return 0;
		const token = tokens[0]!;
		if (token.type === "paragraph") return this.hasOnlyPlainInlineText(token.tokens) ? 1 : 0;
		if (this.defaultTextStyle) return 0;
		if (token.type !== "heading" || token.depth > 2 || !this.hasOnlyPlainInlineText(token.tokens)) return 0;
		const contentOffset = token.depth + 1;
		if (source.length < contentOffset || source.charCodeAt(token.depth) !== 0x20) return 0;
		for (let index = 0; index < token.depth; index++) {
			if (source.charCodeAt(index) !== 0x23) return 0;
		}
		return contentOffset;
	}

	private hasOnlyPlainInlineText(tokens: readonly Token[] | undefined): boolean {
		return tokens?.length === 1 && tokens[0]?.type === "text";
	}

	private isIncrementalPlainRangeSafe(source: string, start: number): boolean {
		// Joined clusters can change a prior break. The wrapper trims an
		// ideographic space at line end but preserves it before an ANSI reset.
		if (this.defaultTextStyle && (source.includes("\u3000", start) || !isStandaloneRun(source, start, source.length))) return false;
		let previousWasSpace = start > 0 && source.charCodeAt(start - 1) === 0x20;
		for (let index = start; index < source.length; index++) {
			const code = source.charCodeAt(index);
			if (code === 0x20) {
				if (previousWasSpace) return false;
				previousWasSpace = true;
				continue;
			}
			previousWasSpace = false;
			if (
				code < 0x20 ||
				code === 0x7f ||
				code === 0x2028 ||
				code === 0x2029 ||
				code === 0x21 ||
				code === 0x23 ||
				code === 0x24 ||
				code === 0x26 ||
				code === 0x2a ||
				code === 0x3c ||
				code === 0x3e ||
				code === 0x5b ||
				code === 0x5c ||
				code === 0x5d ||
				code === 0x5f ||
				code === 0x60 ||
				code === 0x7c ||
				code === 0x7e
			) {
				return false;
			}
		}
		return true;
	}

	private hasIncrementalPlainSyntaxTransition(source: string, previousLength: number): boolean {
		const contentOffset = this.incrementalPlainContentOffset;
		if (contentOffset === 0 && this.hasIncrementalDocumentPrefixTransition(source)) return true;
		if (this.incrementalPlainPendingEmail) return true;
		const lexicalStart = contentOffset + this.incrementalPlainLexicalTailSourceOffset;
		if (
			lexicalStart < contentOffset ||
			lexicalStart > previousLength ||
			source.length - lexicalStart > MAX_INCREMENTAL_PLAIN_TAIL_CODE_UNITS
		) {
			return true;
		}
		let wordStart = lexicalStart;
		for (let index = lexicalStart; index <= source.length; index++) {
			if (index < source.length && source.charCodeAt(index) !== 0x20) continue;
			if (
				index > previousLength &&
				this.hasIncrementalAutolinkTransition(source, wordStart, index)
			) {
				return true;
			}
			if (index === source.length) break;
			wordStart = index + 1;
		}
		this.plainLexicalNextTailSourceOffset = Math.max(
			0,
			source.length - contentOffset - MAX_INCREMENTAL_LEXICAL_PREFIX_CODE_UNITS,
		);
		return false;
	}

	private hasIncrementalDocumentPrefixTransition(source: string): boolean {
		const length = source.length;
		if (length === 0) return false;
		let prefixStart = 0;
		while (prefixStart < length && prefixStart < 3 && source.charCodeAt(prefixStart) === 0x20) prefixStart++;
		if (prefixStart >= length) return false;
		const first = source.charCodeAt(prefixStart);
		if (
			(first === 0x2d || first === 0x2b) &&
			prefixStart + 1 < length &&
			source.charCodeAt(prefixStart + 1) === 0x20
		) return true;
		if (first === 0x2d) {
			let hyphens = 0;
			let index = prefixStart;
			while (index < length) {
				const code = source.charCodeAt(index++);
				if (code === 0x2d) {
					hyphens++;
					if (hyphens >= 3) return true;
				}
				else if (code !== 0x20) break;
			}
		}
		let digitCount = 0;
		while (prefixStart + digitCount < length && digitCount < 9) {
			const code = source.charCodeAt(prefixStart + digitCount);
			if (code < 0x30 || code > 0x39) break;
			digitCount++;
		}
		const markerIndex = prefixStart + digitCount;
		if (digitCount === 0 || markerIndex >= length) return false;
		const marker = source.charCodeAt(markerIndex);
		return (marker === 0x2e || marker === 0x29) && (markerIndex + 1 === length || source.charCodeAt(markerIndex + 1) === 0x20);
	}

	private hasIncrementalAutolinkTransition(source: string, start: number, end: number): boolean {
		if (end <= start) return false;
		for (let candidateStart = start; candidateStart < end; candidateStart++) {
			if (
				this.incrementalAsciiPrefixEquals(source, candidateStart, end, "http://") ||
				this.incrementalAsciiPrefixEquals(source, candidateStart, end, "https://") ||
				this.incrementalAsciiPrefixEquals(source, candidateStart, end, "ftp://") ||
				this.incrementalAsciiPrefixEquals(source, candidateStart, end, "www.")
			) {
				return true;
			}
		}
		for (let index = start + 1; index + 1 < end; index++) {
			if (source.charCodeAt(index) === 0x40) return true;
		}
		return false;
	}

	private incrementalAsciiPrefixEquals(source: string, start: number, end: number, expected: string): boolean {
		if (end - start < expected.length) return false;
		for (let index = 0; index < expected.length; index++) {
			let code = source.charCodeAt(start + index);
			if (code >= 0x41 && code <= 0x5a) code += 0x20;
			if (code !== expected.charCodeAt(index)) return false;
		}
		return true;
	}

	private establishIncrementalPlainCheckpoint(
		source: string,
		width: number,
		contentWidth: number,
		kind: number,
		contentLines: string[],
		wrappedLines: string[],
		renderedCharacterCount: number,
	): void {
		this.blockReflow?.reset();
		const contentOffset = kind === 1 ? 0 : kind;
		const content = source.slice(contentOffset);
		this.scanIncrementalPlainTail(content, contentWidth);
		let pendingEmail = false;
		const previousSource = this.incrementalNormalizedText;
		if (
			this.incrementalPlainPendingEmail &&
			previousSource !== undefined &&
			source.length > previousSource.length &&
			source.startsWith(previousSource)
		) {
			pendingEmail = true;
			for (let index = previousSource.length; index < source.length; index++) {
				if (source.charCodeAt(index) === 0x20) {
					pendingEmail = false;
					break;
				}
			}
		}
		if (!pendingEmail) pendingEmail = this.hasPotentialEmailInTrailingWord(content);
		const lexicalTailSourceOffset = Math.max(0, content.length - MAX_INCREMENTAL_LEXICAL_PREFIX_CODE_UNITS);
		if (content.length - this.plainScanLineStart > MAX_INCREMENTAL_PLAIN_TAIL_CODE_UNITS) {
			if (this.incrementalMetrics) this.incrementalMetrics.lastFallbackReason = "tail-capacity";
			this.clearIncrementalCache();
			return;
		}
		const expectedLines = this.plainScanStableLines + (this.plainScanLineWidth > 0 ? 1 : 0);
		if (expectedLines + 2 * this.paddingY !== contentLines.length || expectedLines !== wrappedLines.length) {
			if (this.incrementalMetrics) this.incrementalMetrics.lastFallbackReason = "checkpoint-mismatch";
			this.clearIncrementalCache();
			return;
		}
		let tailStylePrefix = "";
		if (kind !== 1 || this.defaultTextStyle) {
			if (!this.prepareIncrementalPlainStyle(kind)) {
				if (this.incrementalMetrics) this.incrementalMetrics.lastFallbackReason = "style-state";
				this.clearIncrementalCache();
				return;
			}
			const prefix = this.getMutableLineStylePrefix(wrappedLines, content, this.plainStyleSuffix);
			if (prefix === undefined) {
				if (this.incrementalMetrics) this.incrementalMetrics.lastFallbackReason = "style-state";
				this.clearIncrementalCache();
				return;
			}
			tailStylePrefix = prefix;
		} else {
			this.plainStylePrefix = "";
			this.plainStyleSuffix = "";
		}
		this.incrementalNormalizedText = source.length <= MAX_INCREMENTAL_MARKDOWN_TEXT_LENGTH ? source : undefined;
		this.incrementalPlainSourceLength = source.length;
		this.incrementalPlainStableCharacters = renderedCharacterCount -
			(this.plainScanLineWidth > 0 ? contentLines[this.paddingY + this.plainScanStableLines].length : 0);
		this.incrementalWidth = width;
		this.incrementalPlainContentLines = contentLines;
		this.incrementalPlainKind = kind;
		this.incrementalPlainContentOffset = contentOffset;
		this.incrementalPlainTailSourceOffset = this.plainScanLineStart;
		this.incrementalPlainLexicalTailSourceOffset = lexicalTailSourceOffset;
		this.incrementalPlainPendingEmail = pendingEmail;
		this.incrementalPlainStableLineCount = this.plainScanStableLines;
		this.incrementalPlainStylePrefix = this.plainStylePrefix;
		this.incrementalPlainStyleSuffix = this.plainStyleSuffix;
		this.incrementalPlainTailStylePrefix = tailStylePrefix;
		this.incrementalTokens = undefined;
		this.incrementalTokenContentLines = undefined;
		this.incrementalCodeRows = undefined;
	}

	private hasPotentialEmailInTrailingWord(source: string): boolean {
		for (let index = source.length; index > 0;) {
			const code = source.charCodeAt(--index);
			if (code === 0x20) return false;
			if (code === 0x40) return true;
		}
		return false;
	}

	private getMutableLineStylePrefix(lines: readonly string[], source: string, suffix: string): string | undefined {
		const line = lines[this.plainScanStableLines];
		if (line === undefined || !line.endsWith(suffix)) return undefined;
		// Anchor at the suffix. A numeric tail can also occur inside a color code.
		const tail = source.slice(this.plainScanLineStart);
		const offset = line.length - suffix.length - tail.length;
		if (!tail || offset < 0 || !line.startsWith(tail, offset)) return undefined;
		return line.slice(0, offset);
	}

	private prepareIncrementalPlainStyle(kind: number): boolean {
		const one = "\ue000";
		const two = "\ue000\ue001";
		const styledOne = this.applyIncrementalPlainStyle(one, kind);
		const markerOffset = styledOne.indexOf(one);
		if (markerOffset < 0) return false;
		const prefix = styledOne.slice(0, markerOffset);
		const suffix = styledOne.slice(markerOffset + one.length);
		if (this.applyIncrementalPlainStyle(two, kind) !== prefix + two + suffix) return false;
		this.plainStylePrefix = prefix;
		this.plainStyleSuffix = suffix;
		return true;
	}

	private applyIncrementalPlainStyle(source: string, kind: number): string {
		if (kind === 1) return this.applyDefaultStyle(source);
		if (kind === 2) return this.theme.heading(this.theme.bold(this.theme.underline(source)));
		return this.theme.heading(this.theme.bold(source));
	}

	private scanIncrementalPlainTail(source: string, width: number): void {
		this.plainScanLeadingLongWord = false;
		this.plainScanLineWidth = 0;
		this.plainScanLineStart = 0;
		this.plainScanStableLines = 0;
		let tokenStart = 0;
		let tokenEnd = 0;
		let tokenWidth = 0;
		let tokenKind = 0;
		if (isPrintableAscii(source)) {
			for (let index = 0; index < source.length; index++) {
				const nextKind = source.charCodeAt(index) === 0x20 ? 1 : 2;
				if (tokenKind !== 0 && tokenKind !== nextKind) {
					this.consumeIncrementalPlainToken(source, tokenStart, tokenEnd, tokenWidth, tokenKind === 1, width);
					tokenKind = 0;
					tokenWidth = 0;
				}
				if (tokenKind === 0) { tokenStart = index; tokenKind = nextKind; }
				tokenEnd = index + 1;
				tokenWidth++;
			}
		} else for (const part of getGraphemeSegmenter().segment(source)) {
			const segment = part.segment;
			const segmentStart = part.index;
			const segmentEnd = segmentStart + segment.length;
			const isSpace = segment === " ";
			const isCjk = !isSpace && cjkBreakRegex.test(segment);
			const nextKind = isSpace ? 1 : 2;
			if (isCjk || (tokenKind !== 0 && tokenKind !== nextKind)) {
				this.consumeIncrementalPlainToken(source, tokenStart, tokenEnd, tokenWidth, tokenKind === 1, width);
				tokenKind = 0;
				tokenWidth = 0;
			}
			if (isCjk) {
				this.consumeIncrementalPlainToken(source, segmentStart, segmentEnd, visibleWidth(segment), false, width);
				continue;
			}
			if (tokenKind === 0) {
				tokenStart = segmentStart;
				tokenKind = nextKind;
			}
			tokenEnd = segmentEnd;
			tokenWidth += visibleWidth(segment);
		}
		if (tokenKind !== 0) {
			this.consumeIncrementalPlainToken(source, tokenStart, tokenEnd, tokenWidth, tokenKind === 1, width);
		}
	}

	private consumeIncrementalPlainToken(
		source: string,
		start: number,
		end: number,
		tokenWidth: number,
		isSpace: boolean,
		width: number,
	): void {
		if (tokenWidth > width && !isSpace) {
			if (start === 0) this.plainScanLeadingLongWord = true;
			if (this.plainScanLineWidth > 0) {
				this.plainScanStableLines++;
				this.plainScanLineStart = start;
				this.plainScanLineWidth = 0;
			}
			const token = source.slice(start, end);
			for (const part of getGraphemeSegmenter().segment(token)) {
				const graphemeWidth = visibleWidth(part.segment);
				if (this.plainScanLineWidth + graphemeWidth > width) {
					this.plainScanStableLines++;
					this.plainScanLineStart = start + part.index;
					this.plainScanLineWidth = 0;
				}
				this.plainScanLineWidth += graphemeWidth;
			}
			return;
		}

		if (this.plainScanLineWidth + tokenWidth > width && this.plainScanLineWidth > 0) {
			this.plainScanStableLines++;
			if (isSpace) {
				this.plainScanLineStart = end;
				this.plainScanLineWidth = 0;
			} else {
				this.plainScanLineStart = start;
				this.plainScanLineWidth = tokenWidth;
			}
			return;
		}
		this.plainScanLineWidth += tokenWidth;
	}

	private clearIncrementalCache(): void {
		this.blockReflow?.reset();
		this.incrementalInlineQueue = undefined;
		this.incrementalNormalizedText = undefined;
		this.incrementalWidth = undefined;
		this.incrementalTokens = undefined;
		this.incrementalTokenContentLines = undefined;
		this.incrementalCodeRows = undefined;
		this.incrementalPlainContentLines = undefined;
		this.incrementalPlainSourceLength = 0;
		this.incrementalPlainStableCharacters = 0;
		this.incrementalPlainKind = 0;
		this.incrementalPlainContentOffset = 0;
		this.incrementalPlainTailSourceOffset = 0;
		this.incrementalPlainLexicalTailSourceOffset = 0;
		this.incrementalPlainPendingEmail = false;
		this.incrementalPlainStableLineCount = 0;
		this.incrementalPlainStylePrefix = "";
		this.incrementalPlainStyleSuffix = "";
		this.incrementalPlainTailStylePrefix = "";
		this.plainStylePrefix = "";
		this.plainStyleSuffix = "";
		this.lastIncrementalReuseCount = 0;
		this.updateIncrementalCacheMetrics();
	}

	private updateIncrementalCacheMetrics(): void {
		const metrics = this.incrementalMetrics;
		if (!metrics) return;
		metrics.cachedTokenCount = this.incrementalPlainContentLines === undefined
			? (this.incrementalTokenContentLines?.length ?? 0)
			: 1;
		if (this.incrementalPlainContentLines) metrics.cachedRenderedLines = this.incrementalPlainContentLines.length - 2 * this.paddingY;
		else {
			let cachedRenderedLines = 0;
			const tokenLines = this.incrementalTokenContentLines;
			if (tokenLines) {
				for (let index = 0; index < tokenLines.length; index++) cachedRenderedLines += tokenLines[index]?.length ?? 0;
			}
			metrics.cachedRenderedLines = cachedRenderedLines;
		}
		metrics.cachedSourceCharacters = this.incrementalNormalizedText?.length ?? 0;
	}

	/**
	 * Apply default text style to a string.
	 * This is the base styling applied to all text content.
	 * NOTE: Background color is NOT applied here - it's applied at the padding stage
	 * to ensure it extends to the full line width.
	 */
	private applyDefaultStyle(text: string): string {
		if (!this.defaultTextStyle) {
			return text;
		}

		let styled = text;

		// Apply foreground color (NOT background - that's applied at padding stage)
		if (this.defaultTextStyle.color) {
			styled = this.defaultTextStyle.color(styled);
		}

		// Apply text decorations using this.theme
		if (this.defaultTextStyle.bold) {
			styled = this.theme.bold(styled);
		}
		if (this.defaultTextStyle.italic) {
			styled = this.theme.italic(styled);
		}
		if (this.defaultTextStyle.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (this.defaultTextStyle.underline) {
			styled = this.theme.underline(styled);
		}

		return styled;
	}

	private getDefaultStylePrefix(): string {
		if (!this.defaultTextStyle) {
			return "";
		}

		if (this.defaultStylePrefix !== undefined) {
			return this.defaultStylePrefix;
		}

		const sentinel = "\u0000";
		let styled = sentinel;

		if (this.defaultTextStyle.color) {
			styled = this.defaultTextStyle.color(styled);
		}

		if (this.defaultTextStyle.bold) {
			styled = this.theme.bold(styled);
		}
		if (this.defaultTextStyle.italic) {
			styled = this.theme.italic(styled);
		}
		if (this.defaultTextStyle.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (this.defaultTextStyle.underline) {
			styled = this.theme.underline(styled);
		}

		const sentinelIndex = styled.indexOf(sentinel);
		this.defaultStylePrefix = sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
		return this.defaultStylePrefix;
	}

	private getStylePrefix(styleFn: (text: string) => string): string {
		const sentinel = "\u0000";
		const styled = styleFn(sentinel);
		const sentinelIndex = styled.indexOf(sentinel);
		return sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
	}

	private getDefaultInlineStyleContext(): InlineStyleContext {
		this.defaultInlineStyleContext.stylePrefix = this.getDefaultStylePrefix();
		return this.defaultInlineStyleContext;
	}

	private renderToken(
		token: Token,
		width: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		reflow?: BlockReflow,
	): string[] {
		if (token.type === "code") {
			const previous = (token as ResizeCode).resizeLines;
			if (previous) return previous;
		}
		const lines: string[] = [];

		switch (token.type) {
			case "heading": {
				const headingLevel = token.depth;
				const headingPrefix = `${"#".repeat(headingLevel)} `;

				// Build a heading-specific style context so inline tokens (codespan, bold, etc.)
				// restore heading styling after their own ANSI resets instead of falling back to
				// the default text style.
				const headingStyleFn = headingLevel === 1 ? this.applyHeadingOneText : this.applyHeadingText;

				const headingStyleContext: InlineStyleContext = {
					applyText: headingStyleFn,
					stylePrefix: this.getStylePrefix(headingStyleFn),
				};

				const headingText = this.renderInlineTokens(token.tokens || [], headingStyleContext);
				const styledHeading = headingLevel >= 3 ? headingStyleFn(headingPrefix) + headingText : headingText;
				lines.push(styledHeading);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after headings (unless space token follows)
				}
				break;
			}

			case "paragraph": {
				const paragraphText = this.renderInlineTokens(token.tokens || [], styleContext);
				lines.push(paragraphText);
				// Don't add spacing if next token is space or list
				if (nextTokenType && nextTokenType !== "list" && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "text":
				lines.push(this.renderInlineTokens([token], styleContext));
				break;

			case "latexBlock": {
				const latexToken = token as LatexToken;
				const rendered =
					!latexToken.pending && this.options.renderLatex !== false
						? (renderLatex(latexToken.text, DISPLAY_LATEX_OPTIONS) ?? latexToken.raw.trim())
						: latexToken.raw.trim();
				const applyText = styleContext?.applyText ?? this.applyDefaultInlineText;
				let start = 0;
				for (;;) {
					const newline = rendered.indexOf("\n", start);
					lines.push(applyText(rendered.slice(start, newline < 0 ? rendered.length : newline)));
					if (newline < 0) break;
					start = newline + 1;
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "code": {
				const indent = this.theme.codeBlockIndent ?? "  ";
				lines.push(this.theme.codeBlockBorder(`\`\`\`${token.lang || ""}`));
				const highlight = this.options.highlightCode ?? this.theme.highlightCode;
				const highlightedLines = highlight?.(token.text, token.lang);
				if (highlightedLines) {
					for (const hlLine of highlightedLines) {
						lines.push(`${indent}${hlLine}`);
					}
				} else {
					const code = token.text;
					let start = 0;
					for (;;) {
						const newline = code.indexOf("\n", start);
						const line = code.slice(start, newline < 0 ? code.length : newline);
						lines.push(indent + (highlight ? line : this.theme.codeBlock(line)));
						if (newline < 0) break;
						start = newline + 1;
					}
				}
				lines.push(this.theme.codeBlockBorder("```"));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after code blocks (unless space token follows)
				}
				// These are our own rows, before list/quote wrapping and margins.
				// An undefined highlighter result can mean paint is still pending.
				if (highlight && !highlightedLines) this.resizeCodeBudget = -1;
				else if (highlightedLines && this.resizeCodeBudget > 0) {
					for (let i = 0; i < lines.length; i++) this.resizeCodeBudget -= lines[i].length + 1;
					if (this.resizeCodeBudget >= 0) (token as ResizeCode).resizeLines = lines;
				}
				break;
			}

			case "list": {
				const listLines = this.renderList(token as Tokens.List, 0, width, styleContext, reflow);
				appendLines(lines, listLines);
				// Don't add spacing after lists if a space token follows
				// (the space token will handle it)
				break;
			}

			case "table": {
				const tableLines = this.renderTable(token as Tokens.Table, width, nextTokenType, styleContext, reflow);
				appendLines(lines, tableLines);
				break;
			}

			case "blockquote": {
				const quoteStyle = this.applyQuoteText;
				const quoteStylePrefix = this.getStylePrefix(quoteStyle);

				// Calculate available width for quote content (subtract border "│ " = 2 chars)
				const quoteContentWidth = Math.max(1, width - 2);

				// Blockquotes contain block-level tokens (paragraph, list, code, etc.), so render
				// children with renderToken() instead of renderInlineTokens().
				// Default message style should not apply inside blockquotes.
				const quoteInlineStyleContext: InlineStyleContext = {
					applyText: identityText,
					stylePrefix: quoteStylePrefix,
				};
				const quoteTokens = token.tokens || [];
				const renderedQuoteLines: string[] = [];
				// Leave trailing blanks with the mutable child. If that child
				// becomes empty the quote will trim them on the next render.
				let beforeLast = 0;
				let last = quoteTokens.length - 1;
				while (last > 0 && quoteTokens[last - 1].type === "space") last--;
				for (let i = reflow?.start ?? 0; i < quoteTokens.length; i++) {
					if (reflow && i === last && renderedQuoteLines.length && renderedQuoteLines[renderedQuoteLines.length - 1] !== "") {
						beforeLast = renderedQuoteLines.length;
						reflow.nextChild = i;
					}
					const quoteToken = quoteTokens[i];
					const nextQuoteToken = quoteTokens[i + 1];
					appendLines(
						renderedQuoteLines,
						this.renderToken(quoteToken, quoteContentWidth, nextQuoteToken?.type, quoteInlineStyleContext),
					);
				}

				// Avoid rendering an extra empty quote line before the outer blockquote spacing.
				while (renderedQuoteLines.length > 0 && renderedQuoteLines[renderedQuoteLines.length - 1] === "") {
					renderedQuoteLines.pop();
				}

				for (let i = 0; i < renderedQuoteLines.length; i++) {
					if (reflow && i === beforeLast) reflow.childRows = lines.length;
					const quoteLine = renderedQuoteLines[i];
					const styledLine = quoteStyle(quoteStylePrefix ? quoteLine.replace(ANSI_RESET_PATTERN, `\x1b[0m${quoteStylePrefix}`) : quoteLine);
					const wrappedLines = wrapTextWithAnsi(styledLine, quoteContentWidth);
					for (const wrappedLine of wrappedLines) {
						lines.push(this.theme.quoteBorder("│ ") + wrappedLine);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after blockquotes (unless space token follows)
				}
				break;
			}

			case "hr":
				lines.push(this.theme.hr("─".repeat(Math.min(width, 80))));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after horizontal rules (unless space token follows)
				}
				break;

			case "html":
				// Render HTML as plain text (escaped for terminal)
				if ("raw" in token && typeof token.raw === "string") {
					const applyText = styleContext?.applyText ?? this.applyDefaultInlineText;
					lines.push(applyText(token.raw.trim()));
				}
				break;

			case "space":
				// Space tokens represent blank lines in markdown
				lines.push("");
				break;

			default:
				// Handle any other token types as plain text
				if ("text" in token && typeof token.text === "string") {
					lines.push(token.text);
				}
		}

		return lines;
	}

	private renderInlineTokens(tokens: Token[], styleContext?: InlineStyleContext): string {
		let result = "";
		const resolvedStyleContext = styleContext ?? this.getDefaultInlineStyleContext();
		const { applyText, stylePrefix } = resolvedStyleContext;
		for (const token of tokens) {
			switch (token.type) {
				case "latex": {
					const latexToken = token as LatexToken;
					const rendered =
						!latexToken.pending && this.options.renderLatex !== false
							? (renderLatex(latexToken.text) ?? latexToken.raw)
							: latexToken.raw;
					result += applyTextPreservingNewlines(rendered, applyText);
					break;
				}

				case "escape":
					result += applyTextPreservingNewlines(
						this.options.preserveBackslashEscapes ? token.raw : token.text,
						applyText,
					);
					break;

				case "text":
					// Text tokens in list items can have nested tokens for inline formatting
					if (token.tokens && token.tokens.length > 0) {
						result += this.renderInlineTokens(token.tokens, resolvedStyleContext);
					} else {
						result += applyTextPreservingNewlines(token.text, applyText);
					}
					break;

				case "paragraph":
					// Paragraph tokens contain nested inline tokens
					result += this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					break;

				case "strong": {
					const boldContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.bold(boldContent) + stylePrefix;
					break;
				}

				case "em": {
					const italicContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.italic(italicContent) + stylePrefix;
					break;
				}

				case "codespan":
					result += this.theme.code(token.text) + stylePrefix;
					break;

				case "link": {
					const linkText = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					const href = token.href;
					const url = markdownLinkTarget(this.theme, href);
					const clickable = url !== undefined && getCapabilities().hyperlinks;
					if (url === undefined) result += linkText;
					else {
						const styled = this.theme.link(this.theme.underline(linkText));
						result += clickable ? hyperlink(styled, url) : styled;
					}
					if ((!clickable || this.theme.showLinkUrls || FILE_LINK_SCHEME.test(url)) && href && token.text !== href &&
						!(href.startsWith("mailto:") && token.text === href.slice(7)) && !TEXT_CONTROL_PATTERN.test(href)) {
						result += this.theme.linkUrl(` (${href})`);
					}
					result += stylePrefix;
					break;
				}

				case "br":
					result += "\n";
					break;

				case "del": {
					const delContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.strikethrough(delContent) + stylePrefix;
					break;
				}

				case "html":
					// Render inline HTML as plain text
					if ("raw" in token && typeof token.raw === "string") {
						result += applyTextPreservingNewlines(token.raw, applyText);
					}
					break;

				default:
					// Handle any other inline token types as plain text
					if ("text" in token && typeof token.text === "string") {
						result += applyTextPreservingNewlines(token.text, applyText);
					}
			}
		}

		while (stylePrefix && result.endsWith(stylePrefix)) {
			result = result.slice(0, -stylePrefix.length);
		}

		return result;
	}

	private getOrderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = MARKDOWN_ORDERED_LIST_MARKER_PATTERN.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	private getUnorderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = MARKDOWN_UNORDERED_LIST_MARKER_PATTERN.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	/**
	 * Render a list with proper nesting support
	 */
	private renderList(token: Tokens.List, depth: number, width: number, styleContext?: InlineStyleContext, reflow?: BlockReflow): string[] {
		const lines: string[] = [];
		const indent = "    ".repeat(depth);
		// Use the list's start property (defaults to 1 for ordered lists)
		const startNumber = typeof token.start === "number" ? token.start : 1;

		for (let i = reflow?.start ?? 0; i < token.items.length; i++) {
			const item = token.items[i];
			const isLastItem = i === token.items.length - 1;
			if (reflow && isLastItem) {
				reflow.childRows = lines.length;
				reflow.nextChild = i;
			}
			const bullet = token.ordered
				? this.options.preserveOrderedListMarkers
					? (this.getOrderedListMarker(item) ?? `${startNumber + i}. `)
					: `${startNumber + i}. `
				: this.options.preserveOrderedListMarkers
					? (this.getUnorderedListMarker(item) ?? "- ")
					: "- ";
			const taskMarker = item.task ? `[${item.checked ? "x" : " "}] ` : "";
			const marker = bullet + taskMarker;
			const firstPrefix = indent + this.theme.listBullet(marker) + (styleContext?.stylePrefix ?? "");
			const continuationPrefix = indent + " ".repeat(visibleWidth(marker));
			const itemWidth = Math.max(1, width - visibleWidth(firstPrefix));
			let renderedAnyLine = false;

			for (const itemToken of item.tokens) {
				if (itemToken.type === "list") {
					appendLines(lines, this.renderList(itemToken as Tokens.List, depth + 1, width, styleContext));
					renderedAnyLine = true;
					continue;
				}

				const itemLines = this.renderToken(itemToken, itemWidth, undefined, styleContext);
				for (const line of itemLines) {
					for (const wrappedLine of wrapTextWithAnsi(line, itemWidth)) {
						const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
						lines.push(linePrefix + wrappedLine);
						renderedAnyLine = true;
					}
				}
			}

			if (!renderedAnyLine) {
				lines.push(firstPrefix);
			}

			if (token.loose && !isLastItem) {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Get the visible width of the longest word in a string.
	 */
	private getLongestWordWidth(text: string, textWidth: number, maxWidth: number): number {
		let longest = 0;
		let wordStart = -1;
		for (let index = 0; index <= text.length; index++) {
			if (index < text.length && !isWhitespaceChar(text[index])) {
				if (wordStart < 0) wordStart = index;
				continue;
			}
			if (wordStart >= 0) {
				const width = wordStart === 0 && index === text.length ? textWidth : visibleWidth(text.slice(wordStart, index));
				if (width >= maxWidth) return maxWidth;
				if (width > longest) longest = width;
				wordStart = -1;
			}
		}
		return longest;
	}

	/**
	 * Render a table with width-aware cell wrapping.
	 * Cells that don't fit are wrapped to multiple lines.
	 */
	private renderTable(
		token: Tokens.Table,
		availableWidth: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		reflow?: BlockReflow,
	): string[] {
		const lines: string[] = [];
		const numCols = token.header.length;
		const previous = reflow?.tableWidths;
		if (reflow) reflow.tableWidths = undefined;

		if (numCols === 0) {
			return lines;
		}

		// Calculate border overhead: "│ " + (n-1) * " │ " + " │"
		// = 2 + (n-1) * 3 + 2 = 3n + 1
		const borderOverhead = 3 * numCols + 1;
		const availableForCells = availableWidth - borderOverhead;
		if (availableForCells < numCols) {
			// Too narrow to render a stable table. Fall back to raw markdown.
			const fallbackLines = token.raw ? wrapTextWithAnsi(token.raw, availableWidth) : [];
			if (nextTokenType && nextTokenType !== "space") {
				fallbackLines.push("");
			}
			return fallbackLines;
		}

		const maxUnbrokenWordWidth = 30;

		// Calculate natural column widths (what each column needs without constraints)
		const naturalWidths = new Array<number>(numCols).fill(0);
		const minWordWidths = new Array<number>(numCols).fill(1);
		// Keep only bounded measurements for this call. Oversized tables still
		// lay out every cell, repainting those beyond the shared budgets.
		const capacity = Math.min((token.rows.length + 1) * numCols, MAX_INCREMENTAL_MARKDOWN_TOKENS);
		// Assistant messages trim the trailing newline, so the next delivery
		// can supply it. Never reuse a row that could still be growing.
		const previousLength = this.incrementalNormalizedText?.length ?? 0;
		const sealed = token.raw.charCodeAt(previousLength - 1) === 10 || token.raw.charCodeAt(previousLength) === 10;
		const complete = reflow && token.rows.length &&
			!token.raw.includes("\r") && !token.raw.includes("]:") && numCols <= MAX_INCREMENTAL_MARKDOWN_TOKENS;
		const previousRows = complete && sealed && previous?.length === numCols && reflow.childEnd < token.rows.length
			? reflow.childEnd : 0;
		const added = previousRows ? token.rows.length - previousRows : 0;
		const initialSize = added ? Math.min(capacity, added * numCols) : capacity;
		const texts = new Array<string>(initialSize);
		const widths = new Array<number>(initialSize);
		let firstRow = -1;
		let remaining = MAX_INCREMENTAL_MARKDOWN_RENDERED_CHARACTERS;
		for (let step = 0; step <= token.rows.length; step++) {
			// Measure the new rows first. If a column grew, finish measuring
			// the old rows and lay out the complete table in the usual order.
			if (added && step === added && previous) {
				let fits = true;
				for (let col = 0; col < numCols; col++) {
					if (naturalWidths[col] > previous[col] || minWordWidths[col] > previous[col]) fits = false;
				}
				if (fits) {
					firstRow = previousRows;
					for (let col = 0; col < numCols; col++) naturalWidths[col] = previous[col];
					break;
				}
			}
			const rowIndex = step < added ? previousRows + step : step - added - 1;
			const row = rowIndex < 0 ? token.header : token.rows[rowIndex];
			for (let col = 0; col < numCols; col++) {
				const cell = row[col];
				const text = cell ? this.renderInlineTokens(cell.tokens, styleContext) : "";
				const width = visibleWidth(text);
				if (width > naturalWidths[col]) naturalWidths[col] = width;
				if (minWordWidths[col] < maxUnbrokenWordWidth) {
					minWordWidths[col] = Math.max(minWordWidths[col], this.getLongestWordWidth(text, width, maxUnbrokenWordWidth));
				}
				const index = step * numCols + col;
				remaining -= text.length;
				if (index < capacity && remaining >= 0) {
					texts[index] = text;
					widths[index] = width;
				}
			}
		}

		let minColumnWidths = minWordWidths;
		let minCellsWidth = 0;
		for (let index = 0; index < numCols; index++) minCellsWidth += minColumnWidths[index];

		if (minCellsWidth > availableForCells) {
			minColumnWidths = new Array(numCols).fill(1);
			const remaining = availableForCells - numCols;

			if (remaining > 0) {
				let totalWeight = 0;
				for (let index = 0; index < numCols; index++) totalWeight += Math.max(0, minWordWidths[index] - 1);
				let allocated = 0;
				for (let index = 0; index < numCols; index++) {
					const weight = Math.max(0, minWordWidths[index] - 1);
					const growth = totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
					minColumnWidths[index] += growth;
					allocated += growth;
				}
				let leftover = remaining - allocated;
				for (let i = 0; leftover > 0 && i < numCols; i++) {
					minColumnWidths[i]++;
					leftover--;
				}
			}

			minCellsWidth = 0;
			for (let index = 0; index < numCols; index++) minCellsWidth += minColumnWidths[index];
		}

		// Calculate column widths that fit within available width
		let totalNaturalWidth = borderOverhead;
		for (let index = 0; index < numCols; index++) totalNaturalWidth += naturalWidths[index];
		let columnWidths: number[];

		if (totalNaturalWidth <= availableWidth) {
			// Everything fits naturally
			columnWidths = new Array<number>(numCols);
			for (let index = 0; index < numCols; index++) {
				columnWidths[index] = Math.max(naturalWidths[index], minColumnWidths[index]);
			}
		} else {
			// Need to shrink columns to fit
			let totalGrowPotential = 0;
			for (let index = 0; index < numCols; index++) {
				totalGrowPotential += Math.max(0, naturalWidths[index] - minColumnWidths[index]);
			}
			const extraWidth = Math.max(0, availableForCells - minCellsWidth);
			columnWidths = new Array<number>(numCols);
			let allocated = 0;
			for (let index = 0; index < numCols; index++) {
				const minWidth = minColumnWidths[index];
				const naturalWidth = naturalWidths[index];
				const minWidthDelta = Math.max(0, naturalWidth - minWidth);
				let grow = 0;
				if (totalGrowPotential > 0) {
					grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
				}
				columnWidths[index] = minWidth + grow;
				allocated += columnWidths[index];
			}

			// Adjust for rounding errors - distribute remaining space
			let remaining = availableForCells - allocated;
			while (remaining > 0) {
				let grew = false;
				for (let i = 0; i < numCols && remaining > 0; i++) {
					if (columnWidths[i] < naturalWidths[i]) {
						columnWidths[i]++;
						remaining--;
						grew = true;
					}
				}
				if (!grew) {
					break;
				}
			}
		}

		const separatorLine = buildTableBorder(columnWidths, "├", "┼", "┤");
		if (firstRow >= 0 && reflow) {
			reflow.start = firstRow;
			lines.push(separatorLine);
		} else {
			lines.push(buildTableBorder(columnWidths, "┌", "┬", "┐"));
		}
		const cells = new Array<string | string[]>(numCols);
		for (let rowIndex = firstRow; rowIndex < token.rows.length; rowIndex++) {
			const row = rowIndex < 0 ? token.header : token.rows[rowIndex];
			// Measurements follow the order above, with appended rows first.
			const base = (added && rowIndex >= previousRows ? rowIndex - previousRows : added + rowIndex + 1) * numCols;
			let rowLineCount = 1;
			for (let col = 0; col < numCols; col++) {
				const index = base + col;
				const measured = index < capacity && texts[index] !== undefined;
				const text = measured ? texts[index] : (row[col] ? this.renderInlineTokens(row[col].tokens, styleContext) : "");
				if (measured && widths[index] <= columnWidths[col] && !text.includes("\n") && !text.includes("\r")) {
					cells[col] = text;
				} else {
					const wrapped = wrapTextWithAnsi(text, columnWidths[col]);
					cells[col] = wrapped;
					if (wrapped.length > rowLineCount) rowLineCount = wrapped.length;
				}
			}

			for (let lineIdx = 0; lineIdx < rowLineCount; lineIdx++) {
				let rowLine = "│ ";
				for (let colIdx = 0; colIdx < numCols; colIdx++) {
					if (colIdx > 0) rowLine += " │ ";
					const cell = cells[colIdx];
					const text = typeof cell === "string" ? (lineIdx === 0 ? cell : "") : (cell[lineIdx] ?? "");
					const width = typeof cell === "string" ? (lineIdx === 0 ? widths[base + colIdx] : 0) : visibleWidth(text);
					const padded = text + " ".repeat(Math.max(0, columnWidths[colIdx] - width));
					rowLine += rowIndex < 0 ? this.theme.bold(padded) : padded;
				}
				lines.push(rowLine + " │");
			}

			if (rowIndex < 0 || rowIndex < token.rows.length - 1) {
				lines.push(separatorLine);
			}
		}

		if (complete && totalNaturalWidth <= availableWidth) {
			let actual = borderOverhead;
			for (let i = 0; i < numCols; i++) actual += columnWidths[i];
			if (actual <= availableWidth) {
				reflow.tableWidths = columnWidths;
				reflow.nextChild = token.rows.length;
				reflow.childRows = lines.length;
			}
		}
		// Render bottom border
		lines.push(buildTableBorder(columnWidths, "└", "┴", "┘"));

		if (nextTokenType && nextTokenType !== "space") {
			lines.push(""); // Add spacing after table
		}
		return lines;
	}
}
