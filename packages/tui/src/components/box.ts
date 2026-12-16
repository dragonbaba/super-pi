import {
	GET_COMPONENT_RENDER_CACHE_CHILDREN,
	RELEASE_COMPONENT_RENDER_CACHE,
} from "../component-cache.ts";
import type { Component } from "../tui.ts";
import { visibleWidth } from "../utils.ts";

type RenderCache = {
	childLines: string[];
	width: number;
	bgSample: string | undefined;
	lines: string[];
};

/**
 * Box component - a container that applies padding and background to all children
 */
export class Box implements Component {
	children: Component[] = [];
	private paddingX: number;
	private paddingY: number;
	private bgFn?: (text: string) => string;
	private readonly backgroundPolicy: "dynamic" | "invalidate";

	// Cache for rendered output
	private cache?: RenderCache;

	constructor(
		paddingX = 1,
		paddingY = 1,
		bgFn?: (text: string) => string,
		backgroundPolicy: "dynamic" | "invalidate" = "dynamic",
	) {
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.bgFn = bgFn;
		this.backgroundPolicy = backgroundPolicy;
	}

	[GET_COMPONENT_RENDER_CACHE_CHILDREN](): readonly Component[] {
		return this.children;
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.cache = undefined;
	}

	addChild(component: Component): void {
		this.children.push(component);
		this.invalidateCache();
	}

	removeChild(component: Component): void {
		const index = this.children.indexOf(component);
		if (index !== -1) {
			this.children.splice(index, 1);
			this.invalidateCache();
		}
	}

	clear(): void {
		this.children = [];
		this.invalidateCache();
	}

	setBgFn(bgFn?: (text: string) => string): void {
		this.bgFn = bgFn;
		this.invalidateCache();
	}

	setPaddingX(paddingX: number): void {
		if (this.paddingX === paddingX) return;
		this.paddingX = paddingX;
		this.invalidateCache();
	}

	private invalidateCache(): void {
		this.cache = undefined;
	}

	// Children may reuse mutable arrays. Compare their current strings against
	// our own snapshot, copying the matching prefix only on the first change.
	private matchCache(contentWidth: number): string[] {
		const previous = this.cache?.childLines;
		let snapshot = previous ?? [];
		let index = 0;
		for (let i = 0; i < this.children.length; i++) {
			const lines = this.children[i]!.render(contentWidth);
			for (let j = 0; j < lines.length; j++) {
				const line = lines[j]!;
				if (snapshot === previous && snapshot[index] !== line) snapshot = snapshot.slice(0, index);
				if (snapshot !== previous) snapshot.push(line);
				index++;
			}
		}
		return index === snapshot.length ? snapshot : snapshot.slice(0, index);
	}

	invalidate(): void {
		this.invalidateCache();
		for (const child of this.children) {
			child.invalidate?.();
		}
	}

	render(width: number): string[] {
		if (this.children.length === 0) {
			this.invalidateCache();
			return [];
		}

		const contentWidth = Math.max(1, width - this.paddingX * 2);
		const childLines = this.matchCache(contentWidth);

		if (childLines.length === 0) {
			this.invalidateCache();
			return [];
		}

		// Legacy callers may close over mutable colors without invalidating.
		const bgSample = this.backgroundPolicy === "dynamic" ? this.bgFn?.("test") : undefined;
		const cache = this.cache;
		if (cache && cache.width === width && cache.childLines === childLines && cache.bgSample === bgSample) {
			return cache.lines;
		}

		// Apply background and padding
		const result: string[] = [];

		// Top padding
		for (let i = 0; i < this.paddingY; i++) {
			result.push(this.applyBg("", width));
		}

		// Content
		const leftPad = " ".repeat(this.paddingX);
		for (const line of childLines) {
			result.push(this.applyBg(leftPad + line, width));
		}

		// Bottom padding
		for (let i = 0; i < this.paddingY; i++) {
			result.push(this.applyBg("", width));
		}

		// Update cache
		this.cache = { childLines, width, bgSample, lines: result };

		return result;
	}

	private applyBg(line: string, width: number): string {
		const visLen = line.length === 0 ? 0 : visibleWidth(line);
		const padNeeded = Math.max(0, width - visLen);
		const padded = line + " ".repeat(padNeeded);

		const bgFn = this.bgFn;
		return bgFn ? bgFn(padded) : padded;
	}
}
