import { LAYOUT_NODE, type ScrollLayoutNode } from "../layout-node.ts";
import { RELEASE_COMPONENT_RENDER_CACHE } from "../component-cache.ts";
import { type Component, Container } from "../tui.ts";
import { isLineViewportComponent, type ViewportAnchor } from "./viewport-container.ts";

function defaultScrollbarStyle(text: string): string {
	return `\x1b[100m${text}\x1b[49m`;
}

export type ScrollViewScrollbar = "hidden" | "auto" | "always";

export interface ScrollViewOptions {
	axis?: "vertical";
	follow?: "none" | "end";
	primary?: boolean;
	overscroll?: "chain" | "contain";
	scrollbar?: ScrollViewScrollbar;
	scrollbarStyle?: (text: string) => string;
	scrollbarHideDelayMs?: number;
}

export class ScrollView extends Container {
	private readonly child: Component;
	private readonly layoutNode: ScrollLayoutNode;
	private readonly followEnd: boolean;
	readonly primary: boolean;
	readonly overscroll: "chain" | "contain";
	readonly scrollbarStyle: (text: string) => string;
	private currentScrollbar: ScrollViewScrollbar;
	private readonly scrollbarHideDelayMs: number;
	private currentScrollTop = 0;
	private contentHeight = 0;
	private currentViewportHeight = 0;
	private followingEnd: boolean;
	private layoutWidth = 0;
	private measuredWidth = 0;
	private readonly anchor: ViewportAnchor = { section: 0, sectionRevision: 0, item: -1, itemRevision: 0, offset: 0, height: 0 };
	private anchored = false;
	private requestRenderCallback: (() => void) | undefined;
	private transientScrollbarVisible = false;
	private scrollbarActive = false;
	private scrollbarHideTimer: NodeJS.Timeout | undefined;
	private readonly hideScrollbar = (): void => {
		this.scrollbarHideTimer = undefined;
		this.transientScrollbarVisible = false;
		this.requestRenderCallback?.();
	};

	constructor(component: Component, options: ScrollViewOptions = {}) {
		super();
		if (options.axis !== undefined && options.axis !== "vertical") {
			throw new Error(`Unsupported ScrollView axis: ${options.axis}`);
		}
		this.child = component;
		this.layoutNode = { type: "scroll", component, state: this };
		this.children.push(component);
		this.followEnd = (options.follow ?? "none") === "end";
		this.followingEnd = this.followEnd;
		this.primary = options.primary ?? false;
		this.overscroll = options.overscroll ?? "chain";
		this.currentScrollbar = options.scrollbar ?? "hidden";
		this.scrollbarStyle = options.scrollbarStyle ?? defaultScrollbarStyle;
		this.scrollbarHideDelayMs = Math.max(0, Math.floor(options.scrollbarHideDelayMs ?? 1000));
	}

	get scrollTop(): number {
		return this.currentScrollTop;
	}

	get isFollowingEnd(): boolean {
		return this.followingEnd;
	}

	get viewportHeight(): number {
		return this.currentViewportHeight;
	}

	get scrollbar(): ScrollViewScrollbar {
		return this.currentScrollbar;
	}

	get isScrollbarVisible(): boolean {
		if (this.scrollbar === "always") return this.currentViewportHeight > 0;
		return (
			this.scrollbar === "auto" && this.contentHeight > this.currentViewportHeight && this.transientScrollbarVisible
		);
	}

	setScrollbar(scrollbar: ScrollViewScrollbar): void {
		if (scrollbar === this.currentScrollbar) return;
		this.currentScrollbar = scrollbar;
		if (scrollbar !== "auto") this.hideTransientScrollbar();
		else if (this.scrollbarActive) this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	/**
	 * Visible scrollbars ("auto" and "always") reserve the last column, so showing or hiding the bar
	 * never reflows content and full-width rows stay on the cached layout fast path.
	 */
	getContentWidth(width: number): number {
		return this.scrollbar !== "hidden" && width > 1 ? width - 1 : width;
	}

	private markScrollbarActivity(): void {
		if (this.scrollbar !== "auto" || this.contentHeight <= this.currentViewportHeight) return;
		this.transientScrollbarVisible = true;
		if (this.scrollbarHideTimer) {
			clearTimeout(this.scrollbarHideTimer);
			this.scrollbarHideTimer = undefined;
		}
		if (this.scrollbarActive) return;
		this.scrollbarHideTimer = setTimeout(this.hideScrollbar, this.scrollbarHideDelayMs);
		this.scrollbarHideTimer.unref();
	}

	private hideTransientScrollbar(): void {
		this.transientScrollbarVisible = false;
		if (!this.scrollbarHideTimer) return;
		clearTimeout(this.scrollbarHideTimer);
		this.scrollbarHideTimer = undefined;
	}

	/** Pointer hover/drag keeps an auto scrollbar visible; hovering its hidden column reveals it. */
	setScrollbarActive(active: boolean): void {
		if (active === this.scrollbarActive) return;
		const wasVisible = this.isScrollbarVisible;
		this.scrollbarActive = active;
		this.markScrollbarActivity();
		if (this.isScrollbarVisible !== wasVisible) this.requestRenderCallback?.();
	}

	scrollTo(scrollTop: number): void {
		const requested = Number.isFinite(scrollTop) ? Math.trunc(scrollTop) : this.currentScrollTop;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const next = Math.max(0, Math.min(maxScrollTop, requested));
		if (next === this.currentScrollTop && !this.anchored) return;
		this.anchored = false;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd && next === maxScrollTop;
		this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	scrollBy(lines: number): number {
		const requested = Number.isFinite(lines) ? Math.trunc(lines) : 0;
		if (requested === 0) return 0;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const start = this.followingEnd ? maxScrollTop : this.currentScrollTop;
		const next = Math.max(0, Math.min(maxScrollTop, start + requested));
		const moved = next - start;
		const wasFollowing = this.followingEnd;
		if (moved !== 0 || requested > 0) this.anchored = false;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd && next === maxScrollTop && !this.anchored;
		if (moved !== 0 || wasFollowing !== this.followingEnd) {
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
		return requested - moved;
	}

	scrollToStart(): void {
		this.anchored = false;
		const changed =
			this.currentScrollTop !== 0 ||
			this.followingEnd !== (this.followEnd && this.contentHeight <= this.currentViewportHeight);
		this.currentScrollTop = 0;
		this.followingEnd = this.followEnd && this.contentHeight <= this.currentViewportHeight;
		if (changed) {
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
	}

	scrollToEnd(): void {
		this.anchored = false;
		const next = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const changed = this.currentScrollTop !== next || this.followingEnd !== this.followEnd;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd;
		if (changed) {
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
	}

	/** Measure can precede layout in a stack. Capture before it overwrites the old height index. */
	prepareViewportMeasure(width: number): void {
		this.measuredWidth = width;
		if (width === this.layoutWidth || this.layoutWidth === 0 || this.followingEnd || this.anchored) return;
		if (isLineViewportComponent(this.child)) {
			this.anchored = this.child.captureViewportAnchor?.(this.currentScrollTop, this.anchor) ?? false;
		}
	}

	updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void {
		// Equal-height replacement can rebuild the index. Retire stale positions now,
		// while the next width measurement can still capture the current reading row.
		if (this.anchored && isLineViewportComponent(this.child) && this.child.isViewportAnchorCurrent?.(this.anchor) === false) {
			this.anchored = false;
		}
		// A taller window can also clamp the reading position without changing the line widths.
		if (!this.followingEnd && !this.anchored && this.measuredWidth === this.layoutWidth &&
			viewportHeight > this.currentViewportHeight && this.currentScrollTop + viewportHeight >= contentHeight &&
			isLineViewportComponent(this.child)) {
			this.anchored = this.child.captureViewportAnchor?.(this.currentScrollTop, this.anchor) ?? false;
		}
		if (this.anchored && isLineViewportComponent(this.child) &&
			(this.layoutWidth !== this.measuredWidth || this.contentHeight !== contentHeight || this.currentViewportHeight !== viewportHeight)) {
			const row = this.child.resolveViewportAnchor?.(this.anchor);
			if (row === undefined) this.anchored = false;
			else this.currentScrollTop = row;
		}
		this.layoutWidth = this.measuredWidth;
		this.contentHeight = Math.max(0, Math.floor(contentHeight));
		this.currentViewportHeight = Math.max(0, Math.floor(viewportHeight));
		this.requestRenderCallback = requestRender;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		if (this.followingEnd) this.currentScrollTop = maxScrollTop;
		else this.currentScrollTop = Math.max(0, Math.min(this.currentScrollTop, maxScrollTop));
		// A temporary clamp during reflow does not mean the reader chose to follow the tail.
		if (this.followEnd && !this.anchored && this.currentScrollTop === maxScrollTop) this.followingEnd = true;
		if (this.contentHeight <= this.currentViewportHeight) this.hideTransientScrollbar();
	}

	override addChild(_component: Component): void {
		throw new Error("ScrollView has exactly one child");
	}

	override removeChild(_component: Component): void {
		throw new Error("ScrollView child cannot be removed");
	}

	override clear(): void {
		throw new Error("ScrollView child cannot be cleared");
	}

	override render(width: number): string[] {
		const contentWidth = this.getContentWidth(width);
		const lines = this.child.render(contentWidth);
		if (contentWidth === width) return lines;
		const padded: string[] = [];
		for (const line of lines) padded.push(`${line} `);
		return padded;
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.anchored = false;
		this.layoutWidth = this.measuredWidth = 0;
		this.requestRenderCallback = undefined;
		this.scrollbarActive = false;
		this.hideTransientScrollbar();
	}

	[LAYOUT_NODE](): ScrollLayoutNode {
		return this.layoutNode;
	}
}
