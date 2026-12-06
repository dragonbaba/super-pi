import { MAX_ERROR_CHARS } from "../limits.ts";
import type { CodemodeError } from "../types.ts";

const SCRIPT_FRAME = /^[ \t]*at <input>:(\d+)(?::(\d+))?\r?$/m;
// QuickJS's AsyncFunction constructor puts its signature and opening brace
// on two lines before the supplied body, without a prefix on the body line.
const FUNCTION_HEADER_LINES = 2;
const EXCERPT_BEFORE = 60;
const EXCERPT_AFTER = 100;
const STRING_ERROR_TAIL = 40;

function sourceLocation(code: string, stack: string | undefined, message: string): CodemodeError["sourceLocation"] {
	const frame = stack && SCRIPT_FRAME.exec(stack);
	if (!frame) return;
	const reportedLine = Number(frame[1]) - FUNCTION_HEADER_LINES;
	if (reportedLine < 1) return;
	let byteColumn = frame[2] === undefined ? undefined : Number(frame[2]);
	if (byteColumn !== undefined && byteColumn < 1) byteColumn = undefined;
	let line = 1;
	let start = 0;
	let end = 0;
	for (; end < code.length; end++) {
		const char = code.charCodeAt(end);
		if (char !== 10 && char !== 13 && char !== 0x2028 && char !== 0x2029) continue;
		if (line === reportedLine) break;
		if (char === 13 && code.charCodeAt(end + 1) === 10) end++;
		line++;
		start = end + 1;
	}
	// QuickJS reports UTF-8 byte columns. The synthetic closing line maps to
	// the end of the last user line, including when that line is empty.
	const afterSource = line < reportedLine;
	let offset = start;
	let bytes = 1;
	while (offset < end && (afterSource || (byteColumn !== undefined && bytes < byteColumn))) {
		const point = code.codePointAt(offset)!;
		bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
		offset += point <= 0xffff ? 1 : 2;
	}
	if (afterSource || (byteColumn !== undefined && bytes < byteColumn)) byteColumn = bytes;
	let left = Math.max(start, offset - EXCERPT_BEFORE);
	let right = Math.min(end, offset + EXCERPT_AFTER);
	let tail = end;
	// QuickJS may point at an interpolation while the unmatched quote is at
	// the far end of the line. Share the existing excerpt budget between them.
	if (message === "unexpected end of string" && right < end) {
		right -= STRING_ERROR_TAIL;
		tail = end - STRING_ERROR_TAIL;
		if ((code.charCodeAt(tail) & 0xfc00) === 0xdc00) tail++;
	}
	if (left > start && (code.charCodeAt(left) & 0xfc00) === 0xdc00) left++;
	if (right < end && (code.charCodeAt(right) & 0xfc00) === 0xdc00) right--;
	const excerpt = (left > start ? "…" : "") + code.slice(left, right) + (right < end ? "…" : "") + code.slice(tail, end);
	const afterBacktick = message === "expecting ';'" && byteColumn === bytes && offset > start && offset < end && code[offset - 1] === "`";
	return { line, byteColumn, excerpt, afterBacktick: afterBacktick || undefined };
}

export function describeScriptCreationError(error: Error, code: string): string {
	const message = error.message.slice(0, MAX_ERROR_CHARS);
	const head = message ? `${error.name}: ${message}` : error.name;
	const stack = error.stack?.trimEnd();
	return JSON.stringify({
		name: error.name,
		message,
		stack: (stack ? `${head}\n${stack}` : head).slice(0, MAX_ERROR_CHARS),
		sourceLocation: error.name === "SyntaxError" ? sourceLocation(code, stack, message) : undefined,
	});
}
