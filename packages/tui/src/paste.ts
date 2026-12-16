import { isKeyRelease, isKeyRepeat, matchesParsedKey, parseKeyId } from "./keys.ts";
import { TEXT_CONTROL_PATTERN as CONTROL } from "./regex.ts";
export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";
// Limit pending terminal text, not accepted editor content or tool input.
export const MAX_PASTE_UNITS = 4 * 1024 * 1024;
export type PasteIssue = "overflow" | "cancel";
export type PasteEvent = "start" | "text" | PasteIssue;

export interface PasteTarget {
	acceptPaste(text: string): void;
}

const CANCEL = parseKeyId("ctrl+c")!;
const CSI_LIMIT = 64;

// A fragmented end marker or encoded Ctrl+C can share a prefix with pasted text.
function partialControl(data: string): number {
	const pos = data.lastIndexOf("\x1b");
	if (pos < 0 || data.length - pos >= CSI_LIMIT) return data.length;
	if (pos + 1 < data.length && data[pos + 1] !== "[") return data.length;
	for (let i = pos + 2; i < data.length; i++) {
		const code = data.charCodeAt(i);
		if (code < 48 || code > 59) return data.length;
	}
	return pos;
}

// Recovery requires a bare press. Kitty may coalesce its repeat and release
// reports with the press in either order, including a previous key-up.
function recoveryPress(data: string, stop: number, pressed: boolean): boolean {
	for (let pos = 0; pos < stop;) {
		if (data.charCodeAt(pos) === 3) {
			if (pressed) return false;
			pressed = true;
			pos++;
			continue;
		}
		if (!data.startsWith("\x1b[", pos)) return false;
		let end = pos + 2;
		const limit = Math.min(stop, pos + CSI_LIMIT);
		while (end < limit && data.charCodeAt(end) >= 48 && data.charCodeAt(end) <= 59) end++;
		if (end === limit) return false;
		const key = data.slice(pos, ++end);
		if (!matchesParsedKey(key, CANCEL)) return false;
		if (!isKeyRelease(key) && !isKeyRepeat(key)) {
			if (pressed) return false;
			pressed = true;
		}
		pos = end;
	}
	return pressed;
}

function cancellation(data: string, stop: number): boolean {
	const raw = data.indexOf("\x03");
	if (raw >= 0 && raw < stop) return true;
	for (let pos = data.indexOf("\x1b["); pos >= 0 && pos < stop; pos = data.indexOf("\x1b[", pos + 2)) {
		const limit = Math.min(pos + CSI_LIMIT, stop);
		for (let i = pos + 2; i < limit; i++) {
			const code = data.charCodeAt(i);
			if (code >= 48 && code <= 59) continue;
			if (code === 117 || code === 126) {
				const key = data.slice(pos, i + 1);
				if (!isKeyRelease(key) && !isKeyRepeat(key) && matchesParsedKey(key, CANCEL)) {
					return true;
				}
			}
			break;
		}
	}
	return false;
}

/** One pending paste per input owner. Never replay an interrupted prefix or a discarded tail as keys. */
export class PasteBuffer {
	active = false;
	private discard = false;
	private recovering = false;
	private text = "";
	private tail = "";
	private prefix = "";

	ignore(): void {
		this.clear();
		this.active = this.discard = true;
	}

	clear(): void {
		this.active = this.discard = this.recovering = false;
		this.text = this.tail = this.prefix = "";
	}

	/** Returns unconsumed input after a complete marker. Keep only a possible marker prefix across chunks. */
	append(chunk: string, target: PasteTarget, onIssue?: (reason: PasteIssue) => void): string {
		this.active = true;
		const data = this.tail ? this.tail + chunk : chunk;
		const end = data.indexOf(PASTE_END);
		const stop = end < 0 ? partialControl(data) : end;
		this.tail = end < 0 ? data.slice(stop) : "";
		const cancel = cancellation(data, stop);
		if (this.recovering || cancel || (!this.discard && this.text.length + stop > MAX_PASTE_UNITS)) {
			// Defer recovery across an incomplete CSI. A split release belongs to
			// the press, while a new paste marker or mixed input stays quarantined.
			const pending = this.recovering;
			const reset = this.discard && recoveryPress(data, stop, pending);
			this.text = "";
			this.discard = true;
			this.recovering = reset && this.tail.length > 0;
			if (end >= 0 || (reset && !this.recovering)) this.clear();
			if (cancel || !pending) onIssue?.(cancel ? "cancel" : "overflow");
			return "";
		}
		if (!this.discard) this.text += data.slice(0, stop);
		if (end < 0) return "";
		const value = this.text;
		const discard = this.discard;
		this.clear();
		if (!discard) target.acceptPaste(value);
		return data.slice(end + PASTE_END.length);
	}

	/** Adapter for legacy terminals and direct calls to handleInput(string). */
	key(input: string, target: PasteTarget): string {
		if (!this.active && !this.prefix && !input.includes("\x1b")) return input;
		let data = this.prefix ? this.prefix + input : input;
		this.prefix = "";
		let pasted = this.active;
		while (data) {
			if (this.active) {
				data = this.append(data, target);
				continue;
			}
			const start = data.indexOf(PASTE_START);
			if (start >= 0) {
				if (start > 0) {
					const plain = data.slice(0, start);
					if (!CONTROL.test(plain)) target.acceptPaste(plain);
				}
				this.active = pasted = true;
				data = data.slice(start + PASTE_START.length);
				continue;
			}
			const esc = data.lastIndexOf("\x1b");
			if (esc >= 0 && data.length - esc < PASTE_START.length && PASTE_START.startsWith(data.slice(esc))) {
				// A delivered Escape belongs to this event only.
				if (data === "\x1b" && !pasted) return data;
				this.prefix = data.slice(esc);
				data = data.slice(0, esc);
			}
			if (!pasted) return data;
			if (data && !CONTROL.test(data)) target.acceptPaste(data);
			break;
		}
		return "";
	}
}
