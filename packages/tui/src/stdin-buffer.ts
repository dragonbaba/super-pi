/**
 * StdinBuffer buffers input and emits complete sequences.
 *
 * This is necessary because stdin data events can arrive in partial chunks,
 * especially for escape sequences like mouse events. Without buffering,
 * partial sequences can be misinterpreted as regular keypresses.
 *
 * For example, the mouse SGR sequence `\x1b[<35;20;5m` might arrive as:
 * - Event 1: `\x1b`
 * - Event 2: `[<35`
 * - Event 3: `;20;5m`
 *
 * The buffer accumulates these until a complete sequence is detected.
 * Call the `process()` method to feed input data.
 *
 * Based on code from OpenTUI (https://github.com/anomalyco/opentui)
 * MIT License - Copyright (c) 2025 opentui
 */

import { EventEmitter } from "events";
import { decodeTextInput, isKeyRelease } from "./keys.ts";
import { PasteBuffer, PASTE_END, PASTE_START, type PasteIssue } from "./paste.ts";
import { SGR_MOUSE_PAYLOAD_PATTERN, TEXT_CONTROL_PATTERN, UNMODIFIED_KITTY_PRINTABLE_PATTERN } from "./regex.ts";

const ESC = "\x1b";
const DEFAULT_SEQUENCE_TIMEOUT_MS = 50;
const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
const LATE_MARKER_LOOKAHEAD = 64;

/**
 * Check if a string is a complete escape sequence or needs more data
 */
function isCompleteSequence(data: string): "complete" | "incomplete" | "not-escape" {
	if (!data.startsWith(ESC)) {
		return "not-escape";
	}

	if (data.length === 1) {
		return "incomplete";
	}

	const afterEsc = data.slice(1);

	// CSI sequences: ESC [
	if (afterEsc.startsWith("[")) {
		// Check for old-style mouse sequence: ESC[M + 3 bytes
		if (afterEsc.startsWith("[M")) {
			// Old-style mouse needs ESC[M + 3 bytes = 6 total
			return data.length >= 6 ? "complete" : "incomplete";
		}
		return isCompleteCsiSequence(data);
	}

	// OSC sequences: ESC ]
	if (afterEsc.startsWith("]")) {
		return isCompleteOscSequence(data);
	}

	// DCS sequences: ESC P ... ESC \ (includes XTVersion responses)
	if (afterEsc.startsWith("P")) {
		return isCompleteDcsSequence(data);
	}

	// APC sequences: ESC _ ... ESC \ (includes Kitty graphics responses)
	if (afterEsc.startsWith("_")) {
		return isCompleteApcSequence(data);
	}

	// SS3 sequences: ESC O
	if (afterEsc.startsWith("O")) {
		// ESC O followed by a single character
		return afterEsc.length >= 2 ? "complete" : "incomplete";
	}

	// Meta key sequences: ESC followed by a single character
	if (afterEsc.length === 1) {
		return "complete";
	}

	// Unknown escape sequence - treat as complete
	return "complete";
}

/**
 * Check if CSI sequence is complete
 * CSI sequences: ESC [ ... followed by a final byte (0x40-0x7E)
 */
function isCompleteCsiSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}[`)) {
		return "complete";
	}

	// Need at least ESC [ and one more character
	if (data.length < 3) {
		return "incomplete";
	}

	const payload = data.slice(2);

	// CSI sequences end with a byte in the range 0x40-0x7E (@-~)
	// This includes all letters and several special characters
	const lastChar = payload[payload.length - 1];
	const lastCharCode = lastChar.charCodeAt(0);

	if (lastCharCode >= 0x40 && lastCharCode <= 0x7e) {
		// Special handling for SGR mouse sequences
		// Format: ESC[<B;X;Ym or ESC[<B;X;YM
		if (payload.startsWith("<")) {
			return SGR_MOUSE_PAYLOAD_PATTERN.test(payload) ? "complete" : "incomplete";
		}

		return "complete";
	}

	return "incomplete";
}

/**
 * Check if OSC sequence is complete
 * OSC sequences: ESC ] ... ST (where ST is ESC \ or BEL)
 */
function isCompleteOscSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}]`)) {
		return "complete";
	}

	// OSC sequences end with ST (ESC \) or BEL (\x07)
	if (data.endsWith(`${ESC}\\`) || data.endsWith("\x07")) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if DCS (Device Control String) sequence is complete
 * DCS sequences: ESC P ... ST (where ST is ESC \)
 * Used for XTVersion responses like ESC P >| ... ESC \
 */
function isCompleteDcsSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}P`)) {
		return "complete";
	}

	// DCS sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if APC (Application Program Command) sequence is complete
 * APC sequences: ESC _ ... ST (where ST is ESC \)
 * Used for Kitty graphics responses like ESC _ G ... ESC \
 */
function isCompleteApcSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}_`)) {
		return "complete";
	}

	// APC sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Split accumulated buffer into complete sequences
 */
function parseUnmodifiedKittyPrintableCodepoint(sequence: string): number | undefined {
	const match = sequence.match(UNMODIFIED_KITTY_PRINTABLE_PATTERN);
	if (!match) return undefined;

	const codepoint = parseInt(match[1]!, 10);
	return codepoint >= 32 ? codepoint : undefined;
}

function extractCompleteSequences(buffer: string): { sequences: string[]; remainder: string } {
	const sequences: string[] = [];
	let pos = 0;

	while (pos < buffer.length) {
		const remaining = buffer.slice(pos);

		// Try to extract a sequence starting at this position
		if (remaining.startsWith(ESC)) {
			// Find the end of this escape sequence
			let seqEnd = 1;
			while (seqEnd <= remaining.length) {
				const candidate = remaining.slice(0, seqEnd);
				const status = isCompleteSequence(candidate);

				if (status === "complete") {
					// WezTerm with enable_kitty_keyboard sends the Escape key press as a
					// raw '\x1b' byte (simple text path in encode_kitty, ignoring
					// DISAMBIGUATE_ESCAPE_CODES) and the release as a full Kitty CSI-u
					// sequence. These arrive concatenated as '\x1b\x1b[27;...u'.
					// The buffer would normally treat '\x1b\x1b' as a complete meta-key
					// sequence (ESC + single char), leaving '[27;...u' to be typed as
					// plain text. If the character immediately following '\x1b\x1b'
					// would begin a new escape sequence, emit only the first ESC and
					// restart from the second.
					if (candidate === "\x1b\x1b") {
						const nextChar = remaining[seqEnd];
						if (
							nextChar === "[" || // CSI
							nextChar === "]" || // OSC
							nextChar === "O" || // SS3
							nextChar === "P" || // DCS
							nextChar === "_" // APC
						) {
							sequences.push(ESC);
							pos += 1;
							break;
						}
					}
					sequences.push(candidate);
					pos += seqEnd;
					break;
				} else if (status === "incomplete") {
					seqEnd++;
				} else {
					// Should not happen when starting with ESC
					sequences.push(candidate);
					pos += seqEnd;
					break;
				}
			}

			if (seqEnd > remaining.length) {
				return { sequences, remainder: remaining };
			}
		} else {
			// Not an escape sequence - take a single character
			sequences.push(remaining[0]!);
			pos++;
		}
	}

	return { sequences, remainder: "" };
}

// A read can contain several reports for one physical key. Key-up
// reports are not additional actions. Allow ordinary arrow navigation.
function compoundRead(sequences: readonly string[]): boolean {
	if (sequences.length < 2) return false;
	let presses = 0;
	let navigation = true;
	for (const key of sequences) {
		if (isKeyRelease(key)) continue;
		presses++;
		if (key !== "\x1b[A" && key !== "\x1b[B" && key !== "\x1b[C" && key !== "\x1b[D") navigation = false;
		if (!navigation && presses > 1) return true;
	}
	return false;
}

// Keep coalesced printable Kitty presses editable, without dispatching a
// shortcut per character. Mirror the raw printable echo suppression below.
function readText(raw: string, keys: readonly string[], pending?: number): string | undefined {
	if (!pending && !TEXT_CONTROL_PATTERN.test(raw)) return raw;
	let text = "";
	for (const key of keys) {
		if (key.length === 1 && key.codePointAt(0) === pending) {
			pending = undefined;
			continue;
		}
		pending = parseUnmodifiedKittyPrintableCodepoint(key);
		if (isKeyRelease(key)) continue;
		const value = decodeTextInput(key);
		if (!value) return undefined;
		text += value;
	}
	return text;
}

export type StdinBufferOptions = {
	/**
	 * Maximum time to wait for an incomplete sequence such as CSI or mouse (default: 50ms).
	 */
	timeout?: number;
	/** Maximum time to wait after a lone ESC before treating it as Escape (default: 10ms). */
	escapeTimeout?: number;
};

export type StdinBufferEventMap = {
	data: [string];
	paste: [string];
	pasteStart: [];
	pasteIssue: [PasteIssue];
};

/**
 * Buffers stdin input and emits complete sequences via the 'data' event.
 * Handles partial escape sequences that arrive across multiple chunks.
 */
export class StdinBuffer extends EventEmitter<StdinBufferEventMap> {
	private buffer: string = "";
	private timeout: ReturnType<typeof setTimeout> | null = null;
	private readonly timeoutMs: number;
	private readonly escapeTimeoutMs: number;
	private readonly paste = new PasteBuffer();
	/** True during synchronous dispatch of ambiguous compound reads. */
	compound = false;
	private readonly onPasteIssue = (reason: PasteIssue): void => { this.emit("pasteIssue", reason); };
	/** Only present on the first dispatch of a plain multi-character read. */
	compoundText?: string;
	private lateSuffix = "";
	private candidate = "";
	private mixedTail = false;
	private readonly flushPending = (): void => {
		this.timeout = null;
		this.mixedTail = false;
		if (this.lateSuffix) {
			const literal = this.candidate;
			this.lateSuffix = this.candidate = "";
			// Never replay decision bytes from a possible stale paste.
			if (literal && !TEXT_CONTROL_PATTERN.test(literal)) this.process(literal);
			return;
		}
		// Deliver Escape once. Allow one bounded grace period for a delayed
		// paste marker, but return all tentative text on mismatch or timeout.
		const pending = this.buffer;
		this.buffer = "";
		this.pendingKittyPrintableCodepoint = undefined;
		if (pending && PASTE_START.startsWith(pending)) {
			this.lateSuffix = PASTE_START.slice(pending.length);
			this.timeout = setTimeout(this.flushPending, this.timeoutMs);
		}
		// An expired partial CSI must not re-arm a legacy component parser.
		if (pending === ESC || !this.lateSuffix) this.emitDataSequence(pending);
	};

	acceptPaste(value: string): void {
		this.pendingKittyPrintableCodepoint = undefined;
		this.emit("paste", value);
	}
	private pendingKittyPrintableCodepoint: number | undefined;

	constructor(options: StdinBufferOptions = {}) {
		super();
		this.timeoutMs = options.timeout ?? DEFAULT_SEQUENCE_TIMEOUT_MS;
		this.escapeTimeoutMs = options.escapeTimeout ?? DEFAULT_ESCAPE_TIMEOUT_MS;
	}

	public process(data: string | Buffer): void {
		// Handle high-byte conversion (for compatibility with parseKeypress)
		// If buffer has single byte > 127, convert to ESC + (byte - 128)
		let str: string;
		if (Buffer.isBuffer(data)) {
			if (data.length === 1 && data[0]! > 127) {
				const byte = data[0]! - 128;
				str = `\x1b${String.fromCharCode(byte)}`;
			} else {
				str = data.toString();
			}
		} else {
			str = data;
		}

		if (str.length === 0 && this.buffer.length === 0) {
			this.emitDataSequence("");
			return;
		}

		if (this.lateSuffix) {
			str = this.candidate + str;
			// A fast literal "[200~" after Escape is ambiguous too. Hold only
			// a small printable lookahead until the original grace deadline.
			if (this.lateSuffix.startsWith(str) || (str.length <= LATE_MARKER_LOOKAHEAD &&
				str.startsWith(this.lateSuffix) && !str.includes(PASTE_END))) {
				this.candidate = str;
				return;
			}
			if (str.startsWith(this.lateSuffix)) {
				this.paste.ignore();
				str = str.slice(this.lateSuffix.length);
			}
			this.lateSuffix = this.candidate = "";
		}
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		let rest = this.buffer ? this.buffer + str : str;
		this.buffer = "";
		try {
			while (rest) {
				if (this.paste.active) {
					this.compound = true;
					rest = this.paste.append(rest, this, this.onPasteIssue);
					continue;
				}
				const start = rest.indexOf(PASTE_START);
				const result = extractCompleteSequences(start < 0 ? rest : rest.slice(0, start));
				// A decision CSI can begin in a mixed read and finish in a later
				// chunk. Keep its origin through all fragments, but do not let
				// a partial Kitty release poison the next independent press.
				if (this.mixedTail && result.sequences.length && !isKeyRelease(result.sequences[0]!)) this.compound = true;
				if (!result.remainder || start >= 0) this.mixedTail = false;
				else if (!this.mixedTail) {
					for (const key of result.sequences) {
						if (!isKeyRelease(key)) { this.mixedTail = true; break; }
					}
				}
				if (!this.compound && start < 0 && compoundRead(result.sequences)) {
					this.compound = true;
					this.compoundText = readText(rest, result.sequences, this.pendingKittyPrintableCodepoint);
				}
				this.compound ||= start >= 0;
				for (const sequence of result.sequences) {
					this.emitDataSequence(sequence);
					this.compoundText = undefined;
				}
				if (start < 0) {
					this.buffer = result.remainder;
					break;
				}
				this.pendingKittyPrintableCodepoint = undefined;
				this.paste.active = true;
				this.emit("pasteStart");
				rest = rest.slice(start + PASTE_START.length);
			}
		} finally {
			this.compound = false;
			this.compoundText = undefined;
		}
		if (this.buffer) this.timeout = setTimeout(this.flushPending, this.buffer === ESC ? this.escapeTimeoutMs : this.timeoutMs);
	}

	private emitDataSequence(sequence: string): void {
		const rawCodepoint = sequence.length === 1 ? sequence.codePointAt(0) : undefined;
		if (rawCodepoint !== undefined && rawCodepoint === this.pendingKittyPrintableCodepoint) {
			this.pendingKittyPrintableCodepoint = undefined;
			return;
		}

		this.pendingKittyPrintableCodepoint = parseUnmodifiedKittyPrintableCodepoint(sequence);
		this.emit("data", sequence);
	}

	flush(): string[] {
		this.mixedTail = false;
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}

		if (this.lateSuffix) {
			const literal = this.candidate;
			this.lateSuffix = this.candidate = "";
			return literal && !TEXT_CONTROL_PATTERN.test(literal) ? [literal] : [];
		}
		if (!this.buffer) return [];

		const sequences = [this.buffer];
		this.buffer = "";
		this.pendingKittyPrintableCodepoint = undefined;
		return sequences;
	}

	clear(): void {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		this.buffer = "";
		this.paste.clear();
		this.mixedTail = false;
		this.lateSuffix = this.candidate = "";
		this.pendingKittyPrintableCodepoint = undefined;
	}

	getBuffer(): string {
		return this.buffer;
	}

	destroy(): void {
		this.clear();
	}
}
