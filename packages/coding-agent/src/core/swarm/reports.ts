import type { Board, Submission } from "./board.ts";
import { PAGE_BYTES, POST_BYTES, REPORT_BYTES } from "./protocol.ts";

const marker = "\n[… truncated …]\n";
const markerBytes = Buffer.byteLength(marker);

/** Only terminal text or a handoff, never a provider delta. Copy both edges, not a slice retaining the original. */
export function excerpt(text: string, limit = POST_BYTES): string {
	if (text.length <= limit && Buffer.byteLength(text) <= limit) return text;
	const half = Math.floor((limit - markerBytes) / 2);
	const head = Buffer.from(text.slice(0, half + 2));
	const tail = Buffer.from(text.slice(-half - 2));
	let end = half, start = tail.length - half;
	while ((head[end] & 0xc0) === 0x80) end--;
	while ((tail[start] & 0xc0) === 0x80) start++;
	return head.toString("utf8", 0, end) + marker + tail.toString("utf8", start);
}

export function conclusion(parts: readonly { type: string; text?: string }[]) {
	let text = "", bytes = 0, visible = false;
	for (const part of parts) {
		if (part.type !== "text" || !part.text) continue;
		const next = part.text;
		if (!visible && next.trim()) visible = true;
		if (next.includes("\0")) throw Error("Invalid Swarm report");
		if (text.length && text.charCodeAt(text.length - 1) >= 0xd800 && text.charCodeAt(text.length - 1) <= 0xdbff &&
			next.charCodeAt(0) >= 0xdc00 && next.charCodeAt(0) <= 0xdfff) bytes -= 2;
		bytes += Buffer.byteLength(next);
		// Only the first/last REPORT_BYTES code units can contribute to the final excerpt.
		if (text.length + next.length <= REPORT_BYTES * 2) text += next;
		else text = (text + next.slice(0, REPORT_BYTES)).slice(0, REPORT_BYTES) +
			(text.slice(-REPORT_BYTES) + next.slice(-REPORT_BYTES)).slice(-REPORT_BYTES);
	}
	if (!visible) return { text: "" };
	return bytes > REPORT_BYTES ? { text: excerpt(text, REPORT_BYTES), originalBytes: bytes } : { text };
}

function splitsSurrogate(text: string, offset: number): boolean {
	return (text.charCodeAt(offset) & 0xfc00) === 0xdc00 && (text.charCodeAt(offset - 1) & 0xfc00) === 0xd800;
}

// Paging here is independent of inbox acknowledgement. Only sealed, visible submissions reach these functions.
export function reportPage(item: Submission, offset = 0, board?: Board, limit?: number): string {
	if (item.expired) return JSON.stringify(item);
	const text = item.text;
	if (offset > 0 && (offset >= text.length || splitsSurrogate(text, offset)))
		throw Error("Use the returned report offset");
	if (!offset && text.length < PAGE_BYTES && (limit === undefined || text.length <= limit)) {
		const full = JSON.stringify(item);
		if (Buffer.byteLength(full) <= PAGE_BYTES) {
			board?.reported(item, 0, text.length);
			return full;
		}
	}
	// JSON can escape one UTF-16 unit as six ASCII bytes. Keep space for the envelope.
	const span = Math.min(limit ?? PAGE_BYTES, Math.floor(PAGE_BYTES / 8));
	let end = Math.min(text.length, offset + span);
	// A one-unit request must still return a whole supplementary character and make progress.
	if (splitsSurrogate(text, end)) end += span === 1 ? 1 : -1;
	const page = JSON.stringify({ ...item, text: text.slice(offset, end), offset, nextOffset: end < text.length ? end : undefined });
	board?.reported(item, offset, end);
	return page;
}

export function revealPage(items: readonly Submission[], offset = 0, board?: Board): string {
	if (offset >= items.length) throw Error("Use the returned reveal offset");
	let page = "[", remaining = PAGE_BYTES - 128;
	for (let i = offset; i < items.length; i++) {
		const item = items[i];
		let row = JSON.stringify(item);
		let bytes = Buffer.byteLength(row) + 1;
		const preview = bytes > PAGE_BYTES - 128;
		if (preview) {
			row = JSON.stringify({ ...item, text: excerpt(item.text, POST_BYTES / 2), preview: true });
			bytes = Buffer.byteLength(row) + 1;
		}
		remaining -= bytes;
		if (remaining < 0) {
			board?.revealedPage(items, offset, i);
			return '{"submissions":' + page + '],"nextOffset":' + i + '}';
		}
		if (!preview) board?.reported(item, 0, item.text.length);
		if (i !== offset) page += ",";
		page += row;
	}
	board?.revealedPage(items, offset, items.length);
	return offset ? '{"submissions":' + page + "]}" : page + "]";
}
