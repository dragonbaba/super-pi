import { RELEASE_COMPONENT_RENDER_CACHE } from "../component-cache.ts";
import type { Component } from "../tui.ts";

const MAX_CACHED_SPACER_ROWS = 1024;

/**
 * Spacer component that renders empty lines
 */
export class Spacer implements Component {
	private lines: number;
	private cached?: string[];

	constructor(lines: number = 1) {
		this.lines = lines;
	}

	setLines(lines: number): void {
		if (this.lines === lines) return;
		this.cached = undefined;
		this.lines = lines;
	}

	invalidate(): void {
		this.cached = undefined;
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.cached = undefined;
	}

	/** Component-owned rows. Callers must copy before modifying. */
	render(_width: number): string[] {
		if (this.cached) return this.cached;
		const count = this.lines > 0 ? Math.ceil(this.lines) : 0;
		const result = new Array<string>(count).fill("");
		if (count <= MAX_CACHED_SPACER_ROWS) this.cached = result;
		return result;
	}
}
