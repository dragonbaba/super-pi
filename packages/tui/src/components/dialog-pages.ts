import { wrapTextWithAnsi, getGraphemeSegmenter } from "../utils.ts";

// Resolve both sides of a page from the same bounded source neighborhood.
export const DETAIL_WINDOW_STRIDE = 4095;

function regionalIndicator(value: string, pos: number): boolean {
	const point = value.codePointAt(pos);
	return point !== undefined && point >= 0x1f1e6 && point <= 0x1f1ff;
}

export function detailWindowBoundary(value: string, page: number): number {
	const offset = Math.min(value.length, page * DETAIL_WINDOW_STRIDE);
	if (offset <= 0 || offset === value.length) return offset;
	let start = Math.max(0, offset - DETAIL_WINDOW_STRIDE);
	const first = value.charCodeAt(start);
	if (start && first >= 0xdc00 && first <= 0xdfff) start--;
	// A run of regional indicators pairs from its original beginning. Restore
	// its parity without materializing any preceding text or segment array.
	if (start >= 2 && regionalIndicator(value, start)) {
		let run = start;
		while (run >= 2 && regionalIndicator(value, run - 2)) run -= 2;
		if ((start - run) % 4 !== 0) start -= 2;
	}
	const context = value.slice(start, offset + DETAIL_WINDOW_STRIDE);
	const cluster = getGraphemeSegmenter().segment(context).containing(offset - start);
	return cluster ? start + cluster.index : offset;
}

/** One bounded source window for a sanitized label or prompt. */
export class DialogPages {
	private source = "";
	private width = -1;
	private page = 0;
	private cached = -1;
	private capacity = 1;
	private displayedOffset = 0;
	lines: string[] = [];
	offset = 0;

	reset(source = ""): void {
		this.source = source;
		this.lines = [];
		this.cached = -1;
		this.page = this.offset = 0;
	}

	update(source: string): void {
		if (this.source === source) return;
		this.source = source;
		this.page = Math.min(this.page, Math.max(0, Math.ceil(source.length / DETAIL_WINDOW_STRIDE) - 1));
		this.cached = -1;
	}

	layout(width: number, capacity: number): void {
		this.capacity = Math.max(1, capacity);
		if (this.cached !== this.page || this.width !== width) {
			const start = detailWindowBoundary(this.source, this.page);
			const end = detailWindowBoundary(this.source, this.page + 1);
			this.lines = wrapTextWithAnsi(this.source.slice(start, end), Math.max(1, width));
			this.cached = this.page;
			this.width = width;
		}
		this.displayedOffset = this.offset = Math.max(0, Math.min(this.offset, this.lines.length - this.capacity));
	}

	get overflowing(): boolean { return this.lines.length > this.capacity || this.source.length > DETAIL_WINDOW_STRIDE; }
	get end(): number { return Math.min(this.lines.length, this.offset + this.capacity); }
	get position(): string {
		const range = (this.offset + 1) + "–" + this.end + "/" + this.lines.length;
		return this.source.length <= DETAIL_WINDOW_STRIDE ? range :
			"段 " + (this.page + 1) + "/" + Math.ceil(this.source.length / DETAIL_WINDOW_STRIDE) + "  行 " + range;
	}

	move(forward: boolean, single = false): void {
		if (this.cached !== this.page || this.displayedOffset !== this.offset) return;
		const step = single ? 1 : this.capacity;
		if (forward) {
			if (this.end < this.lines.length) this.offset += step;
			else if ((this.page + 1) * DETAIL_WINDOW_STRIDE < this.source.length) {
				this.page++;
				this.offset = 0;
			}
		} else if (this.offset > 0) this.offset = Math.max(0, this.offset - step);
		else if (this.page > 0) {
			this.page--;
			this.offset = Number.MAX_SAFE_INTEGER;
		}
	}
}
