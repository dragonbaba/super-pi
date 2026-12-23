import { borrowResultInputs } from "./tool-render-lifecycle.ts";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { runNativeSearch, searchFailure } from "./native-search-process.ts";
import type { AgentTool } from "@super-pi/agent-core";
import { Text } from "@super-pi/tui";
import path from "path";
import { type Static, Type } from "typebox";
import type { Theme } from "../../modes/interactive/theme/theme.ts";
import { ensureTool } from "../../utils/tools-manager.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import {
	GREP_BACKSLASH_PATTERN,
	GREP_CARRIAGE_RETURN_PATTERN,
	GREP_CONTROL_CHARACTER_PATTERN,
	GREP_CRLF_PATTERN,
	GREP_TRAILING_LINE_FEED_PATTERN,
} from "./grep-regex.ts";
import { checkPathSignal, insideGitRepo, probeToolPath, resolveReadPathAsync } from "./path-utils.ts";
import { consumeSearchExclusions, consumeToolPathBinding } from "../files/tool-path-authorization.ts";
import { getTextOutput, invalidArgText, renderSearchLines, shortenPath, str } from "./render-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import {
	DEFAULT_MAX_BYTES,
	formatSize,
	GREP_LINE_TRUNCATION_SUFFIX,
	GREP_MAX_LINE_LENGTH,
	type TruncationResult,
	truncateHead,
} from "./truncate.ts";

const grepSchema = Type.Object({
	pattern: Type.String({ description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(Type.String({ description: "Directory or file to search (default: current directory)" })),
	glob: Type.Optional(Type.String({ description: "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'" })),
	includeIgnored: Type.Optional(Type.Boolean({ description: "Include files skipped by ignore rules, e.g. generated reports (default: false)" })),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(
		Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" }),
	),
	context: Type.Optional(
		Type.Number({ description: "Number of lines to show before and after each match (default: 0)" }),
	),
	limit: Type.Optional(Type.Number({ description: "Maximum number of matches to return (default: 100)" })),
});

export const grepToolSystemPromptContribution = {
	snippet: "Search file contents for patterns (respects .gitignore)",
	guidelines: [],
} as const;

export type GrepToolInput = Static<typeof grepSchema>;
const DEFAULT_LIMIT = 100;
const GREP_TREE_MAX_LINES = 12;
const IGNORE_CASE = process.platform === "win32";

function isPathSep(code: number): boolean {
	return code === 47 || code === 92;
}

function escapeGlobLiteral(value: string): string {
	const start = skipLeadingDotSlash(value);
	let end = value.length;
	while (end > start && isPathSep(value.charCodeAt(end - 1))) end--;
	let escaped = "";
	for (let index = start; index < end; index++) {
		const ch = value.charCodeAt(index);
		if (IGNORE_CASE && ch === 92) {
			escaped += "/";
			continue;
		}
		// Escape ripgrep glob metacharacters: \ * ? [ ] { } !
		if (ch === 92 || ch === 42 || ch === 63 || ch === 91 || ch === 93 || ch === 123 || ch === 125 || ch === 33) {
			escaped += "\\";
		}
		escaped += value[index]!;
	}
	return escaped;
}

function skipLeadingDotSlash(value: string): number {
	let index = 0;
	while (index + 1 < value.length && value.charCodeAt(index) === 46) {
		if (!isPathSep(value.charCodeAt(index + 1))) break;
		index += 2;
	}
	return index;
}

function foldAscii(code: number): number {
	return IGNORE_CASE && code >= 65 && code <= 90 ? code + 32 : code;
}

function isCaseIsolated(code: number): boolean {
	return (code >= 0x2e80 && code <= 0xa4cf)
		|| (code >= 0xac00 && code <= 0xd7af)
		|| (code >= 0xf900 && code <= 0xfaff)
		|| (code >= 0xff00 && code <= 0xff20)
		|| code >= 0xff5b;
}

function hasDottedI(value: string, start: number): boolean {
	return value.indexOf("\u0130", start) >= 0;
}

function normalizeLowerSlash(value: string, start: number, length: number): string {
	const slice = start === 0 && length === value.length ? value : value.slice(start, start + length);
	return slice.replaceAll("\\", "/").toLowerCase();
}

function fallbackSameOrInside(candidate: string, candStart: number, candLen: number, excluded: string, exStart: number, exLen: number): boolean {
	const cl = normalizeLowerSlash(candidate, candStart, candLen);
	const el = normalizeLowerSlash(excluded, exStart, exLen);
	return cl === el || (cl.length > el.length && cl.startsWith(el) && cl.charCodeAt(el.length) === 47);
}

export function sameOrInsideRelativePath(candidate: string, excluded: string): boolean {
	const candStart = skipLeadingDotSlash(candidate);
	const exStart = skipLeadingDotSlash(excluded);
	let exEnd = excluded.length;
	while (exEnd > exStart && isPathSep(excluded.charCodeAt(exEnd - 1))) exEnd--;
	const candLen = candidate.length - candStart;
	const exLen = exEnd - exStart;
	if (exLen === 0) return false;
	if (candStart === 0 && exStart === 0 && exLen === excluded.length && candidate === excluded) return true;
	if (!IGNORE_CASE) {
		if (candLen < exLen) return false;
		if (candLen > exLen && !isPathSep(candidate.charCodeAt(candStart + exLen))) return false;
		for (let offset = 0; offset < exLen; offset++) {
			let lc = candidate.charCodeAt(candStart + offset);
			let rc = excluded.charCodeAt(exStart + offset);
			if (lc === 92) lc = 47;
			if (rc === 92) rc = 47;
			if (lc !== rc) return false;
		}
		return true;
	}
	if (candLen < exLen) {
		return hasDottedI(candidate, candStart) && fallbackSameOrInside(candidate, candStart, candLen, excluded, exStart, exLen);
	}
	if (candLen > exLen && !isPathSep(candidate.charCodeAt(candStart + exLen))) {
		return (hasDottedI(candidate, candStart) || hasDottedI(excluded, exStart))
			&& fallbackSameOrInside(candidate, candStart, candLen, excluded, exStart, exLen);
	}
	for (let offset = 0; offset < exLen; offset++) {
		let lc = candidate.charCodeAt(candStart + offset);
		let rc = excluded.charCodeAt(exStart + offset);
		if (lc === 92) lc = 47;
		if (rc === 92) rc = 47;
		if (lc === rc) continue;
		lc = foldAscii(lc);
		rc = foldAscii(rc);
		if (lc === rc) continue;
		if ((lc === 107 && rc === 0x212a) || (rc === 107 && lc === 0x212a)) continue;
		if ((lc < 128 && rc !== 0x0130) || (rc < 128 && lc !== 0x0130) || isCaseIsolated(lc) || isCaseIsolated(rc)) {
			return (hasDottedI(candidate, candStart) || hasDottedI(excluded, exStart))
				&& fallbackSameOrInside(candidate, candStart, candLen, excluded, exStart, exLen);
		}
		return fallbackSameOrInside(candidate, candStart, candLen, excluded, exStart, exLen);
	}
	return true;
}

function relativeGrepPath(searchPath: string, filePath: string): string {
	return path.relative(searchPath, path.isAbsolute(filePath) ? filePath : path.resolve(searchPath, filePath));
}

/** The relative path comes from path.relative. An empty value also denotes a single-file search. */
export function formatGrepPath(relative: string, filePath: string, paths: path.PlatformPath = path): string {
	if (!relative || relative === ".." || relative.startsWith(".." + paths.sep) || paths.isAbsolute(relative)) {
		return paths.basename(filePath);
	}
	return paths.sep === "\\" ? relative.replace(GREP_BACKSLASH_PATTERN, "/") : relative;
}

export function matchesExcluded(displayPath: string, excluded: readonly string[]): boolean {
	for (let index = 0; index < excluded.length; index++) {
		if (sameOrInsideRelativePath(displayPath, excluded[index]!)) return true;
	}
	return false;
}

export interface GrepToolDetails {
	cleanupError?: string;
	truncation?: TruncationResult;
	matchLimitReached?: number;
	linesTruncated?: boolean;
	matchCount?: number;
	fileCount?: number;
	files?: string[];
}

/**
 * Pluggable operations for the grep tool.
 * Override these to delegate search to remote systems (for example SSH).
 */
export interface GrepOperations {
	/** Check if path is a directory. Throws if path does not exist. */
	isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
	/** Read file contents for context lines */
	readFile: (absolutePath: string) => Promise<string> | string;
}

const defaultGrepOperations: GrepOperations = {
	isDirectory: async (p) => (await fsStat(p)).isDirectory(),
	readFile: (p) => fsReadFile(p, "utf-8"),
};

export interface GrepToolOptions {
	/** Custom operations for grep. Default: local filesystem plus ripgrep */
	operations?: GrepOperations;
}

interface RipgrepText {
	text?: string;
	bytes?: string;
}

interface RipgrepEvent {
	type?: string;
	data?: { path?: RipgrepText; lines?: RipgrepText; line_number?: number; submatches?: RipgrepMatch[] };
}

function decodeRipgrepText(value: RipgrepText | undefined): string | undefined {
	if (typeof value?.text === "string") return value.text;
	if (typeof value?.bytes === "string") return Buffer.from(value.bytes, "base64").toString("utf8");
	return undefined;
}

interface RipgrepMatch { start: number; end: number; match: RipgrepText; }

// rg uses UTF-8 bytes. Advance at most once over the line, without encoding another copy.
function matchIndex(value: string, bytes: number, index = 0): number {
	while (bytes > 0 && index < value.length) {
		const point = value.codePointAt(index)!;
		bytes -= point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
		index += point > 0xffff ? 2 : 1;
	}
	return index;
}

function excerpt(value: string, length: number, hit: number, hitLength: number, width: number): string {
	const before = Math.max(0, Math.min(width >> 2, width - hitLength));
	let start = Math.max(0, Math.min(hit - before, length - width));
	let end = start + width;
	if (start > 0 && value.charCodeAt(start) >= 0xdc00 && value.charCodeAt(start) <= 0xdfff) start++;
	if (end < length && value.charCodeAt(end) >= 0xdc00 && value.charCodeAt(end) <= 0xdfff) end--;
	// Retaining a slice in the result array would pin an entire JSON record.
	return Buffer.from(value.slice(start, end), "utf16le").toString("utf16le");
}

function matchingExcerpt(value: string, length: number, hits: RipgrepMatch[] | undefined): string {
	if (!hits?.length) return excerpt(value, length, 0, 0, GREP_MAX_LINE_LENGTH);
	const first = hits[0]!, last = hits[hits.length - 1]!;
	const start = matchIndex(value, first.start);
	const final = matchIndex(value, last.start - first.start, start);
	const lastSize = last.match.text?.length ?? last.end - last.start;
	const span = final - start + lastSize;
	if (hits.length > 1 && span > GREP_MAX_LINE_LENGTH) {
		const width = GREP_MAX_LINE_LENGTH >> 1;
		const firstSize = first.match.text?.length ?? first.end - first.start;
		return `[${hits.length} hits, first byte ${first.start}] ` + excerpt(value, length, start, firstSize, width)
			+ ` … [last byte ${last.start}] ` + excerpt(value, length, final, lastSize, width);
	}
	return `[byte ${first.start}] ` + excerpt(value, length, start, span, GREP_MAX_LINE_LENGTH);
}

/** Per-search prefix only: output bytes plus one complete overflow line. */
class GrepContextBuffer {
	readonly text: string[] = [];
	readonly files: string[] = [];
	readonly numbers: number[] = [];
	bytes = 0;
	cursor = 0;
	outputBytes = 0;

	append(file: string, displayPath: string, lineNumber: number, text: string): void {
		if (this.bytes > DEFAULT_MAX_BYTES) return;
		const bytes = Buffer.byteLength(displayPath) + String(lineNumber).length + 3 + Buffer.byteLength(text) + (this.text.length > 0 ? 1 : 0);
		this.text.push(text);
		this.files.push(file);
		this.numbers.push(lineNumber);
		this.bytes += bytes;
	}

	format(file: string, displayPath: string, matchLine: number, context: number, output: string[]): void {
		if (this.outputBytes > DEFAULT_MAX_BYTES) return;
		const start = Math.max(1, matchLine - context), end = matchLine + context;
		while (this.cursor < this.text.length && (this.files[this.cursor] !== file || this.numbers[this.cursor] < start)) this.cursor++;
		for (let index = this.cursor; index < this.text.length && this.files[index] === file && this.numbers[index] <= end; index++) {
			const number = this.numbers[index];
			const line = number === matchLine ? `${displayPath}:${number}: ${this.text[index]}` : `${displayPath}-${number}- ${this.text[index]}`;
			this.outputBytes += Buffer.byteLength(line) + (output.length > 0 ? 1 : 0);
			output.push(line);
			if (this.outputBytes > DEFAULT_MAX_BYTES) break;
		}
	}

	clear(): void {
		this.text.length = 0;
		this.files.length = 0;
		this.numbers.length = 0;
	}
}

const GREP_SUFFIX_BYTES = Buffer.byteLength(GREP_LINE_TRUNCATION_SUFFIX);

function fileLineEnd(source: string, offset: number): number {
	while (offset < source.length && source.charCodeAt(offset) !== 10 && source.charCodeAt(offset) !== 13) offset++;
	return offset;
}

function afterFileLine(source: string, end: number): number {
	return end + (source.charCodeAt(end) === 13 && source.charCodeAt(end + 1) === 10 ? 2 : 1);
}

/** A custom readFile supplies a string, which can differ from the file rg saw.
 * Keep only the current file. Advance the start of each window monotonically,
 * but reproduce overlapping context in the original match order. */
class GrepFileContext {
	private file?: string;
	source?: string;
	private line = 1;
	private offset = 0;
	private afterLine = 1;
	private afterOffset = 0;
	private windowBytes = 0;
	private pathBytes = 0;
	totalLines = 0;
	totalBytes = 0;
	linesTruncated = false;

	select(file: string, path: string): boolean {
		if (file === this.file) return false;
		this.file = file;
		this.source = undefined;
		this.pathBytes = Buffer.byteLength(path);
		this.resetWindow();
		return true;
	}

	private resetWindow(): void {
		this.line = this.afterLine = 1;
		this.offset = this.afterOffset = this.windowBytes = 0;
	}

	private rowBytes(text: string, line: number, truncated: boolean): number {
		// The two label forms have the same length. Include one newline per row.
		return this.pathBytes + String(line).length + 4 + Buffer.byteLength(text) + (truncated ? GREP_SUFFIX_BYTES : 0);
	}

	format(path: string, match: number, context: number, output: string[], needle?: string): void {
		const source = this.source;
		if (source === undefined) {
			this.single(path, match, "(unable to read file)", output);
			return;
		}
		const first = Math.max(1, match - context), last = match + context;
		if (first < this.line || last < this.afterLine - 1) this.resetWindow();
		const counting = this.totalBytes > DEFAULT_MAX_BYTES;
		while (this.line < first && this.offset <= source.length) {
			const end = fileLineEnd(source, this.offset);
			if (counting && this.line < this.afterLine) {
				const text = source.slice(this.offset, Math.min(end, this.offset + GREP_MAX_LINE_LENGTH));
				this.windowBytes -= this.rowBytes(text, this.line, end - this.offset > GREP_MAX_LINE_LENGTH);
			}
			this.offset = afterFileLine(source, end);
			this.line++;
		}
		if (this.offset > source.length) {
			if (!context) this.single(path, match, "", output);
			return;
		}
		// Once the output prefix is full, count overlapping lines from the last
		// window without walking them again. Only the two moving edges need work.
		if (counting && this.afterLine > this.line) {
			this.totalBytes += this.windowBytes;
			this.totalLines += this.afterLine - this.line;
		} else {
			this.afterLine = this.line;
			this.afterOffset = this.offset;
			this.windowBytes = 0;
		}
		while (this.afterLine <= last && this.afterOffset <= source.length) {
			const line = this.afterLine, offset = this.afterOffset;
			const end = fileLineEnd(source, offset);
			const truncated = end - offset > GREP_MAX_LINE_LENGTH;
			if (truncated) this.linesTruncated = true;
			let text = source.slice(offset, truncated ? offset + GREP_MAX_LINE_LENGTH : end);
			const bytes = this.rowBytes(text, line, truncated);
			if (this.totalBytes <= DEFAULT_MAX_BYTES) {
				// Custom content may differ from rg's input. Locate the actual matched text
				// again on this row. The sliding window still counts ordinary context prefixes.
				let detached = false;
				if (truncated && line === match && needle) {
					const row = source.slice(offset, end);
					const hit = row.indexOf(needle);
					if (hit !== -1) {
						const centered = excerpt(row, row.length, hit, needle.length, GREP_MAX_LINE_LENGTH);
						this.totalBytes += Buffer.byteLength(centered) - Buffer.byteLength(text);
						text = centered;
						detached = true;
					}
				}
				if (!detached && source.length > DEFAULT_MAX_BYTES && text.length > 0)
					text = Buffer.from(text, "utf16le").toString("utf16le");
				if (truncated) text += GREP_LINE_TRUNCATION_SUFFIX;
				output.push(line === match ? `${path}:${line}: ${text}` : `${path}-${line}- ${text}`);
			}
			this.windowBytes += bytes;
			this.totalBytes += this.totalLines ? bytes : bytes - 1;
			this.totalLines++;
			this.afterOffset = afterFileLine(source, end);
			this.afterLine++;
		}
	}

	private single(path: string, line: number, text: string, output: string[]): void {
		if (this.totalBytes <= DEFAULT_MAX_BYTES) output.push(`${path}:${line}: ${text}`);
		this.totalBytes += this.pathBytes + String(line).length + 3 + Buffer.byteLength(text) + (this.totalLines ? 1 : 0);
		this.totalLines++;
	}
}

function formatGrepCall(
	args: { pattern: string; path?: string; glob?: string; limit?: number } | undefined,
	theme: Theme,
): string {
	const pattern = str(args?.pattern);
	const rawPath = str(args?.path);
	const path = rawPath !== null ? shortenPath(rawPath || ".") : null;
	const glob = str(args?.glob);
	const limit = args?.limit;
	const invalidArg = invalidArgText(theme);
	let text =
		theme.fg("toolTitle", theme.bold("grep")) +
		" " +
		(pattern === null ? invalidArg : theme.fg("accent", `/${pattern || ""}/`)) +
		theme.fg("toolOutput", ` in ${path === null ? invalidArg : path}`);
	if (glob) text += theme.fg("toolOutput", ` (${glob})`);
	if (limit !== undefined) text += theme.fg("toolOutput", ` limit ${limit}`);
	return text;
}

interface GrepTreeNode {
	children: Map<string, GrepTreeNode>;
	leaf: boolean;
}

interface GrepSummary {
	matchCount: number;
	fileCount: number;
	treeLines: string[];
}

function sanitizeGrepTreePart(value: string): string {
	return value.replace(GREP_CONTROL_CHARACTER_PATTERN, "�");
}

function buildGrepFileTree(files: string[], maxLines = GREP_TREE_MAX_LINES): string[] {
	if (!Array.isArray(files) || files.length === 0 || maxLines <= 0) return [];
	const parts = files.map((file) => file.split("/").map(sanitizeGrepTreePart));
	let commonLength = Math.max(0, parts[0].length - 1);
	for (let index = 1; index < parts.length && commonLength > 0; index++) {
		commonLength = Math.min(commonLength, Math.max(0, parts[index].length - 1));
		let matched = 0;
		while (matched < commonLength && parts[index][matched] === parts[0][matched]) matched++;
		commonLength = matched;
	}
	const root: GrepTreeNode = { children: new Map(), leaf: false };
	let nodeCount = 0;
	for (const pathParts of parts) {
		let node = root;
		const relativeParts = pathParts.slice(commonLength);
		for (let index = 0; index < relativeParts.length; index++) {
			const part = relativeParts[index] || "�";
			let child = node.children.get(part);
			if (!child) {
				child = { children: new Map(), leaf: false };
				node.children.set(part, child);
				nodeCount++;
			}
			node = child;
			if (index === relativeParts.length - 1) node.leaf = true;
		}
	}
	const commonDirectory = parts[0].slice(0, commonLength).join("/");
	const lines = commonDirectory ? [`${commonDirectory}/`] : [];
	const availableLines = Math.max(0, maxLines - lines.length);
	const needsRemainder = nodeCount > availableLines;
	const contentBudget = Math.max(0, availableLines - (needsRemainder ? 1 : 0));
	let visibleFiles = 0;
	let contentLines = 0;
	const stack: Array<{ entries: Array<[string, GrepTreeNode]>; index: number; prefix: string }> = [
		{ entries: [...root.children], index: 0, prefix: "" },
	];
	while (stack.length > 0 && contentLines < contentBudget) {
		const frame = stack[stack.length - 1];
		if (frame.index >= frame.entries.length) {
			stack.pop();
			continue;
		}
		const entryIndex = frame.index++;
		const [name, child] = frame.entries[entryIndex];
		const isLast = entryIndex === frame.entries.length - 1;
		const directory = child.children.size > 0;
		lines.push(`${frame.prefix}${isLast ? "└─ " : "├─ "}${name}${directory ? "/" : ""}`);
		contentLines++;
		if (child.leaf) visibleFiles++;
		if (directory) {
			stack.push({
				entries: [...child.children],
				index: 0,
				prefix: frame.prefix + (isLast ? "   " : "│  "),
			});
		}
	}
	const hiddenFiles = Math.max(0, files.length - visibleFiles);
	if (needsRemainder && lines.length < maxLines) lines.push(`└─ … ${hiddenFiles} more files`);
	return lines;
}

function getGrepSummary(details: Required<Pick<GrepToolDetails, "matchCount" | "fileCount" | "files">>, state?: any): GrepSummary {
	if (state?.grepSummaryDetails === details) return state.grepSummary;
	const summary = {
		matchCount: details.matchCount,
		fileCount: details.fileCount,
		treeLines: buildGrepFileTree(details.files),
	};
	if (state) {
		state.grepSummaryDetails = details;
		state.grepSummary = summary;
	}
	return summary;
}

function hasGrepSummary(details: GrepToolDetails | undefined): details is Required<Pick<GrepToolDetails, "matchCount" | "fileCount" | "files">> & GrepToolDetails {
	return Number.isInteger(details?.matchCount) && (details?.matchCount ?? 0) > 0 &&
		Number.isInteger(details?.fileCount) && (details?.fileCount ?? 0) > 0 &&
		Array.isArray(details?.files) && details.files.length === details.fileCount &&
		details.files.length <= DEFAULT_LIMIT && details.files.every((file) => typeof file === "string");
}

function formatGrepResult(
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: GrepToolDetails;
	},
	options: ToolRenderResultOptions,
	theme: Theme,
	showImages: boolean,
	state?: any,
): string {
	const output = getTextOutput(result, showImages).trim();
	let text = "";
	if (output) {
		if (!options.expanded && hasGrepSummary(result.details)) {
			const summary = getGrepSummary(result.details, state);
			const matchesLabel = summary.matchCount === 1 ? "match" : "matches";
			const filesLabel = summary.fileCount === 1 ? "file" : "files";
			text += `\n${theme.fg("muted", `${summary.matchCount} ${matchesLabel} in ${summary.fileCount} ${filesLabel}`)}`;
			if (summary.treeLines.length > 0) {
				text += `\n${summary.treeLines.map((line) => theme.fg("toolOutput", line)).join("\n")}`;
			}
			if (result.details?.cleanupError) text += `\n${theme.fg("warning", result.details.cleanupError)}`;
		} else {
			text = renderSearchLines(output, options.expanded, 15, result.details?.cleanupError, theme);
		}
	}

	const matchLimit = result.details?.matchLimitReached;
	const truncation = result.details?.truncation;
	const linesTruncated = result.details?.linesTruncated;
	if (matchLimit || truncation?.truncated || linesTruncated) {
		const warnings: string[] = [];
		if (matchLimit) warnings.push(`${matchLimit} matches limit`);
		if (truncation?.truncated) warnings.push(`${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit`);
		if (linesTruncated) warnings.push("some lines truncated");
		text += `\n${theme.fg("warning", `[Truncated: ${warnings.join(", ")}]`)}`;
	}
	return text;
}

export function createGrepToolDefinition(
	cwd: string,
	options?: GrepToolOptions,
): ToolDefinition<typeof grepSchema, GrepToolDetails | undefined> {
	const customOps = options?.operations;
	const executableScope = Object.freeze({ workspace: cwd });
	return {
		name: "grep",
		label: "grep",
		description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Includes hidden files. Respects ignore rules unless includeIgnored is true. Output is truncated to ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines show up to ${GREP_MAX_LINE_LENGTH} chars around matches with zero-based UTF-8 byte positions within the line.`,
		promptSnippet: grepToolSystemPromptContribution.snippet,
		parameters: grepSchema,
		async execute(
			_toolCallId,
			input: GrepToolInput,
			signal?: AbortSignal,
			_onUpdate?,
			_ctx?,
		) {
			const { pattern, path: searchDir, glob, ignoreCase, literal, context, limit } = input;
			const authorization = consumeToolPathBinding(input, "grep", _toolCallId);
			const excluded = consumeSearchExclusions(_toolCallId, input);
			const authorizedPath = authorization?.canonical;
			return new Promise((resolve, reject) => {
				if (signal?.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				let settled = false;
				const settle = (fn: () => void) => {
					if (!settled) {
						settled = true;
						fn();
					}
				};

				(async () => {
					try {
						const rgPath = await ensureTool("rg", true, authorization?.scope ?? executableScope);
						checkPathSignal(signal);
						if (!rgPath) {
							settle(() => reject(new Error("ripgrep (rg) is not installed outside the authorized workspaces. Use a managed installation or trusted PATH; unchanged discovery need not be repeated.")));
							return;
						}

						const ops = customOps ?? defaultGrepOperations;
						let searchPath: string;
						let isDirectory: boolean;
						if (customOps) {
							const match = await probeToolPath(searchDir || ".", cwd, signal, authorizedPath, ops, ops.isDirectory, "isDirectory");
							searchPath = match.path;
							isDirectory = match.answer;
						} else {
							searchPath = authorizedPath ?? await resolveReadPathAsync(searchDir || ".", cwd, signal);
							checkPathSignal(signal);
							try {
								isDirectory = await ops.isDirectory(searchPath);
							} catch (error) {
								if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
								throw new Error(`Path not found: ${searchPath}`);
							}
						}
						checkPathSignal(signal);

						const contextValue = context && context > 0 ? Math.floor(context) : 0;
						const effectiveLimit = Math.max(1, limit ?? DEFAULT_LIMIT);

						const streamedContext = !customOps && contextValue > 0 ? new GrepContextBuffer() : undefined;
						let fileContext: GrepFileContext | undefined;

						const args: string[] = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
						const inRepo = await insideGitRepo(isDirectory ? searchPath : path.dirname(searchPath), signal);
						checkPathSignal(signal);
						if (input.includeIgnored) args.push("--no-ignore");
						else if (!inRepo) args.push("--no-require-git");
						if (ignoreCase) args.push("--ignore-case");
						if (literal) args.push("--fixed-strings");
						if (glob) args.push("--glob", glob);
						const excludedPaths = isDirectory && excluded !== undefined ? excluded : undefined;
						if (excludedPaths !== undefined) {
							const globFlag = IGNORE_CASE ? "--iglob" : "--glob";
							for (let index = 0; index < excludedPaths.length; index++) {
								const escaped = escapeGlobLiteral(excludedPaths[index]!);
								if (escaped.length > 0) args.push(globFlag, "!/" + escaped);
							}
						}
						if (streamedContext) args.push("--context", String(contextValue));
						args.push("--", pattern, searchPath);

						let matchCount = 0;
						let matchLimitReached = false;
						let linesTruncated = false;
						let lastMatchFile: string | undefined;
						let lastMatchEnd = 0;
						let currentFile: string | undefined;
						let currentDisplayPath = "";
						let currentExcluded = false;
						const outputLines: string[] = [];

						// Collect matches during streaming, then format them after rg exits.
						const matches: Array<{ filePath: string; displayPath: string; lineNumber: number; lineText?: string }> = [];
						const onLine = (line: string) => {
							if (!line || (!streamedContext && matchCount >= effectiveLimit)) return;
							let event: RipgrepEvent;
							try {
								event = JSON.parse(line);
							} catch {
								return;
							}
							if (streamedContext && matchLimitReached && event.type === "end") return true;
							if (event.type !== "match" && event.type !== "context") return;
							const filePath = decodeRipgrepText(event.data?.path);
							const lineNumber = event.data?.line_number;
							if (!filePath || typeof lineNumber !== "number") return;
							if (streamedContext && matchLimitReached && (filePath !== lastMatchFile || lineNumber > lastMatchEnd)) return true;
							if (currentFile !== filePath) {
								currentFile = filePath;
								const relative = isDirectory ? relativeGrepPath(searchPath, filePath) : "";
								currentExcluded = excludedPaths !== undefined && matchesExcluded(relative, excludedPaths);
								if (currentExcluded) return;
								currentDisplayPath = formatGrepPath(relative, filePath);
							} else if (currentExcluded) {
								return;
							}
							let lineText: string | undefined;
							if (streamedContext ? streamedContext.bytes <= DEFAULT_MAX_BYTES : contextValue === 0) {
								lineText = decodeRipgrepText(event.data?.lines);
								if (lineText !== undefined) {
									let length = lineText.length;
									if (lineText.charCodeAt(length - 1) === 10) length--;
									if (lineText.charCodeAt(length - 1) === 13) length--;
									if (length > GREP_MAX_LINE_LENGTH) {
										lineText = matchingExcerpt(lineText, length, event.data?.submatches) + GREP_LINE_TRUNCATION_SUFFIX;
										linesTruncated = true;
									}
									lineText = lineText.replace(GREP_CRLF_PATTERN, "\n").replace(GREP_CARRIAGE_RETURN_PATTERN, "").replace(GREP_TRAILING_LINE_FEED_PATTERN, "");
								}
							}
							if (streamedContext && lineText !== undefined) streamedContext.append(currentFile, currentDisplayPath, lineNumber, lineText);
							if (customOps && contextValue > 0 && event.type === "match") {
								const hit = event.data?.submatches?.[0]?.match.text;
								if (hit) lineText = hit.length <= GREP_MAX_LINE_LENGTH ? hit :
									Buffer.from(hit.slice(0, GREP_MAX_LINE_LENGTH), "utf16le").toString("utf16le");
							}
							if (event.type === "match" && matchCount < effectiveLimit) {
								matchCount++;
								matches.push({ filePath, displayPath: currentDisplayPath, lineNumber, lineText: streamedContext ? undefined : lineText });
								if (matchCount >= effectiveLimit) {
									matchLimitReached = true;
									if (streamedContext) { lastMatchFile = filePath; lastMatchEnd = lineNumber + contextValue; }
									else return true;
								}
							}
							if (streamedContext && matchLimitReached && lineNumber >= lastMatchEnd) return true;
						};
						try {
							const { code, stderr, limited: killedDueToLimit, cleanupError } = await runNativeSearch(
								"ripgrep", rgPath, args, excludedPaths !== undefined ? searchPath : undefined, authorization, signal, onLine,
							);
							if (!killedDueToLimit && code !== 0 && code !== 1) {
								const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
								settle(() => reject(searchFailure(errorMsg, cleanupError)));
								return;
							}
							if (matchCount === 0) {
								settle(() =>
									resolve({
										content: [{ type: "text", text: cleanupError ? `No matches found\n\n[${cleanupError}]` : "No matches found" }],
										details: cleanupError ? { cleanupError } : undefined,
									}),
								);
								return;
							}

							// Format matches after streaming finishes so custom readFile() backends can be async.
							const summaryFiles: string[] = [];
							const seenSummaryFiles = new Set<string>();
							for (const match of matches) {
								if (!seenSummaryFiles.has(match.displayPath)) {
									seenSummaryFiles.add(match.displayPath);
									summaryFiles.push(match.displayPath);
								}
								if (streamedContext) {
									streamedContext.format(match.filePath, match.displayPath, match.lineNumber, contextValue, outputLines);
								} else if (contextValue === 0 && match.lineText !== undefined) {
									outputLines.push(`${match.displayPath}:${match.lineNumber}: ${match.lineText}`);
								} else {
									const view = fileContext ??= new GrepFileContext();
									if (view.select(match.filePath, match.displayPath)) {
										try { view.source = await ops.readFile(match.filePath); }
										catch { /* Preserve the per-match read failure diagnostic. */ }
										if (signal?.aborted) throw new Error("Operation aborted", { cause: cleanupError });
									}
									view.format(match.displayPath, match.lineNumber, contextValue, outputLines, match.lineText);
								}
							}
							if (fileContext?.linesTruncated) linesTruncated = true;

							const rawOutput = outputLines.join("\n");
							// Apply byte truncation. There is no line limit here because the match limit already capped rows.
							const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
							if (contextValue > 0 && fileContext && truncation.truncated) {
								truncation.totalLines = fileContext.totalLines;
								truncation.totalBytes = fileContext.totalBytes;
							}
							let output = truncation.content;
							const details: GrepToolDetails = {
								matchCount,
								fileCount: summaryFiles.length,
								files: summaryFiles,
							};
							// Build actionable notices for truncation and match limits.
							const notices: string[] = [];
							if (cleanupError) {
								details.cleanupError = cleanupError;
								notices.push(cleanupError);
							}
							if (matchLimitReached) {
								notices.push(
									`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
								);
								details.matchLimitReached = effectiveLimit;
							}
							if (truncation.truncated) {
								notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
								details.truncation = truncation;
							}
							if (linesTruncated) {
								notices.push(
									`Long lines clipped to ${GREP_MAX_LINE_LENGTH} chars. Byte positions are zero-based within the line. For exact fields use a script or read windows`,
								);
								details.linesTruncated = true;
							}
							if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
							settle(() =>
								resolve({
									content: [{ type: "text", text: output }],
									details: Object.keys(details).length > 0 ? details : undefined,
								}),
							);
						} catch (error) {
							settle(() => reject(error as Error));
						} finally {
							streamedContext?.clear();
							if (fileContext) fileContext.source = undefined;
							matches.length = 0;
							outputLines.length = 0;
						}
					} catch (err) {
						settle(() => reject(err as Error));
					}
				})();
			});
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(formatGrepCall(args, theme));
			return text;
		},
		renderResult: borrowResultInputs(function (result, options, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(formatGrepResult(result as any, options, theme, context.showImages, context.state));
			return text;
		}),
	};
}

export function createGrepTool(cwd: string, options?: GrepToolOptions): AgentTool<typeof grepSchema> {
	return wrapToolDefinition(createGrepToolDefinition(cwd, options));
}
