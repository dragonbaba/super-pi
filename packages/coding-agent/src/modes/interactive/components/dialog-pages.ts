import { wrapTextWithAnsi } from "@super-pi/tui";

// Leave one code unit for a surrogate pair crossing the boundary.
export const DETAIL_WINDOW_STRIDE = 4095;

export function detailWindowBoundary(value: string, page: number): number {
 let offset = Math.min(value.length, page * DETAIL_WINDOW_STRIDE);
 if (offset > 0 && offset < value.length) {
  const current = value.charCodeAt(offset);
  const previous = value.charCodeAt(offset - 1);
  if (current >= 0xdc00 && current <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) offset--;
 }
 return offset;
}

/** One bounded source window for a sanitized label or prompt. */
export class DialogPages {
	private source = "";
	private width = -1;
	private page = 0;
	private cached = -1;
	private capacity = 1;
	lines: string[] = [];
	offset = 0;

	reset(source = ""): void {
		this.source = source;
		this.lines = [];
		this.cached = -1;
		this.page = this.offset = 0;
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
		this.offset = Math.max(0, Math.min(this.offset, this.lines.length - this.capacity));
	}

	get overflowing(): boolean { return this.lines.length > this.capacity || this.source.length > DETAIL_WINDOW_STRIDE; }
	get end(): number { return Math.min(this.lines.length, this.offset + this.capacity); }
	get position(): string {
		const range = (this.offset + 1) + "–" + this.end + "/" + this.lines.length;
		return this.source.length <= DETAIL_WINDOW_STRIDE ? range :
			"段 " + (this.page + 1) + "/" + Math.ceil(this.source.length / DETAIL_WINDOW_STRIDE) + "  行 " + range;
	}

	move(forward: boolean, single = false): void {
		if (this.cached !== this.page) return;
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
