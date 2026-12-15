import type { Input } from "@super-pi/tui";

/** Selection keys inside bracketed paste, even split markers, never become decisions. */
export class DialogPaste {
	private active = false;
	private prefix = "";

	consume(data: string, editor?: Input): boolean {
		if (!this.prefix && !data.includes("\x1b")) {
			if (this.active) editor?.handleInput(data);
			return this.active;
		}
		const joined = this.prefix ? this.prefix + data : data;
		// Input already buffers the contents and split end markers once it receives the start.
		if (this.active) editor?.handleInput(data);
		else if (joined.includes("\x1b[200~")) editor?.handleInput(joined);
		this.prefix = "";
		let consumed = this.active;
		let offset = 0;
		for (;;) {
			const marker = this.active ? "\x1b[201~" : "\x1b[200~";
			const index = joined.indexOf(marker, offset);
			if (index < 0) {
				// Single Esc is cancellation. Keep at most five marker bytes, never pasted text.
				for (let size = Math.min(marker.length - 1, joined.length - offset); size >= (this.active ? 1 : 2); size--) {
					if (joined.endsWith(marker.slice(0, size))) {
						this.prefix = marker.slice(0, size);
						return true;
					}
				}
				return consumed;
			}
			offset = index + marker.length;
			this.active = !this.active;
			consumed = true;
		}
	}
}
