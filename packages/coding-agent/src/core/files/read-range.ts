import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../tools/truncate.ts";
import type { ReadWindowResult } from "../tools/read-window.ts";

/** Producer and edit evidence must agree on exactly which bytes are display metadata. */
export function truncatedReadNotice(first: number, last: number, total: number, by: "bytes" | "lines"): string {
	const limit = by === "bytes" ? `${DEFAULT_MAX_BYTES} B` : `${DEFAULT_MAX_LINES} lines`;
	return `[Showing lines ${first}-${last} of ${total} (${limit} limit). Lines ${last + 1}-${total} omitted. Continue with offset=${last + 1}.]`;
}

type WindowRange = Pick<ReadWindowResult, "nextByte" | "fileBytes" | "partial" | "nextLine">;

export function windowReadNotice(window: WindowRange): string {
	const last = window.partial ? `Line ${window.nextLine} is partial` : `Read through line ${window.nextLine - 1}`;
	const remaining = window.nextByte === window.fileBytes ? "Final empty line remains" : `Bytes [${window.nextByte}, ${window.fileBytes}) remain`;
	return `[${last}. ${remaining}. Continue with the same path and cursor below.]`;
}

export function previewWindow(window: ReadWindowResult): string {
	const range = `[Preview: bytes [${window.startByte}, ${window.endByte}) of ${window.fileBytes}.`;
	if (window.done) return range + " End of file.]";
	return range + ` Next byte ${window.nextByte}${window.partial ? " (partial line)" : ""}. Use the cursor from the actual read.]`;
}
