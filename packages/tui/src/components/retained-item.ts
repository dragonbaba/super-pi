import {
	GET_COMPONENT_RENDER_CACHE_CHILD,
	RELEASE_COMPONENT_RENDER_CACHE,
} from "../component-cache.ts";
import {
	isLayoutFrameScopeActive,
	type LayoutFrameScopedOwner,
	registerLayoutFrameScopedOwner,
} from "../layout-frame-scope.ts";
import { TuiRenderInstrumentation, utf8ByteLength } from "../render-instrumentation.ts";
import { getKittyImageMetadata } from "../terminal-image.ts";
import { type Component, Container } from "../tui.ts";
import { Text } from "./text.ts";
import {
	LINE_VIEWPORT_COMPONENT,
	reflowOffset,
	type ViewportAnchor,
	type LineViewportComponent,
	type LineViewportMutationObservation,
} from "./viewport-container.ts";

export interface RetainedRenderContext {
	themeVersion: number;
	rendererVersion: number;
	expandVersion: number;
	settingsVersion: number;
}

const DEFAULT_CONTEXT: Readonly<RetainedRenderContext> = Object.freeze({
	themeVersion: 0,
	rendererVersion: 0,
	expandVersion: 0,
	settingsVersion: 0,
});

const MAX_ACTIVE_DIFF_LINES = 4096;
const MAX_ACTIVE_DIFF_CODE_UNITS = 512 * 1024;

function getDefaultRetainedContext(): Readonly<RetainedRenderContext> {
	return DEFAULT_CONTEXT;
}

export interface RetainedItemOptions {
	id: string;
	version: number;
	completed?: boolean;
	getContext?: () => Readonly<RetainedRenderContext>;
	instrumentation?: TuiRenderInstrumentation;
	onRenderStateChanged?: (item: RetainedItem) => void;
}

interface RetainedCacheKey extends RetainedRenderContext {
	width: number;
	otherWidth: number;
	otherHeight: number;
	version: number;
	visualGeneration: number;
}

/** Retains one completed render and one extra scalar height in the same context. */
export class RetainedItem implements Component {
	readonly id: string;
	private inner: Component | undefined;
	private logicalVersion: number;
	private visualGeneration = 0;
	private isCompleted: boolean;
	private frozenVersion: number | undefined;
	private readonly getContext: () => Readonly<RetainedRenderContext>;
	private readonly instrumentation: TuiRenderInstrumentation | undefined;
	private readonly onRenderStateChanged: ((item: RetainedItem) => void) | undefined;
	private cacheKey: RetainedCacheKey | undefined;
	private cachedLines: string[] | undefined;
	private isReleased = false;
	private activeLineSnapshot: string[] | undefined;
	private activeSnapshotWidth: number | undefined;
	private activeSnapshotVersion: number | undefined;
	private activeChangedStart: number | undefined;
	private activeChangedEnd: number | undefined;
	private activeChangeBaseVersion: number | undefined;

	/** @internal Exact bounds for the latest measured active version, or unknown. */
	get activeRenderChangedStart(): number | undefined { return this.activeChangedStart; }
	get activeRenderChangedEnd(): number | undefined { return this.activeChangedEnd; }
	get activeSnapshotLineCount(): number { return this.activeLineSnapshot?.length ?? 0; }
	get activeRenderedVersion(): number | undefined { return this.activeSnapshotVersion; }
	get activeRangeBaseVersion(): number | undefined { return this.activeChangeBaseVersion; }

	constructor(component: Component, options: RetainedItemOptions) {
		if (!options.id) throw new Error("Retained item id must not be empty");
		if (!Number.isSafeInteger(options.version) || options.version < 0) {
			throw new Error("Retained item version must be a non-negative safe integer");
		}
		this.id = options.id;
		this.inner = component;
		this.logicalVersion = options.version;
		this.isCompleted = options.completed ?? false;
		this.frozenVersion = this.isCompleted ? options.version : undefined;
		this.getContext = options.getContext ?? getDefaultRetainedContext;
		this.instrumentation = options.instrumentation;
		this.onRenderStateChanged = options.onRenderStateChanged;
	}

	get component(): Component | undefined {
		return this.inner;
	}

	get completed(): boolean {
		return this.isCompleted;
	}

	get completedVersion(): number | undefined {
		return this.frozenVersion;
	}

	get released(): boolean {
		return this.isReleased;
	}

	get cachedWidth(): number | undefined {
		return this.cacheKey?.width;
	}

	get cachedLineCount(): number {
		return this.cachedLines?.length ?? 0;
	}

	get estimatedCachedBytes(): number {
		let bytes = 0;
		if (this.cachedLines) {
			for (const line of this.cachedLines) bytes += utf8ByteLength(line);
		}
		return bytes;
	}

	updateVersion(version: number): void {
		if (this.isReleased) throw new Error(`Cannot update released retained item ${this.id}`);
		if (this.isCompleted) throw new Error(`Cannot update completed retained item ${this.id}`);
		if (!Number.isSafeInteger(version) || version < this.logicalVersion) {
			throw new Error(`Retained item ${this.id} version must increase monotonically`);
		}
		this.logicalVersion = version;
		this.onRenderStateChanged?.(this);
	}

	advanceVersion(): void {
		this.updateVersion(this.logicalVersion + 1);
	}

	complete(): void {
		if (this.isReleased) throw new Error(`Cannot complete released retained item ${this.id}`);
		if (this.isCompleted) return;
		this.isCompleted = true;
		this.frozenVersion = this.logicalVersion;
		this.cacheKey = undefined;
		this.cachedLines = undefined;
		// The next normal render compares the final output with the bounded
		// active snapshot, then transfers ownership to the completed cache.
		// Invalidating or releasing before that render still clears both.
		this.onRenderStateChanged?.(this);
	}

	private matchesContext(key: RetainedCacheKey, context: Readonly<RetainedRenderContext>): boolean {
		return key.version === this.logicalVersion &&
			key.visualGeneration === this.visualGeneration &&
			key.themeVersion === context.themeVersion &&
			key.rendererVersion === context.rendererVersion &&
			key.expandVersion === context.expandVersion &&
			key.settingsVersion === context.settingsVersion;
	}

	/** @internal Only composition needs the new lines if the exact height is known. */
	measureResizeHeight(width: number): number | undefined {
		const key = this.cacheKey;
		const component = this.inner;
		if (!key || !this.cachedLines || !this.isCompleted || !this.matchesContext(key, this.getContext())) return undefined;
		if (key.width === width) return this.cachedLines.length;
		if (key.otherWidth === width) return key.otherHeight;
		if (component instanceof Text && Object.getPrototypeOf(component) === Text.prototype &&
			component.render === Text.prototype.render) {
			const height = component.measureResizeHeight(width);
			if (height !== undefined) {
				key.otherWidth = width;
				key.otherHeight = height;
				return height;
			}
		}
		return undefined;
	}

	render(width: number): string[] {
		const component = this.inner;
		if (!component || this.isReleased) throw new Error(`Cannot render released retained item ${this.id}`);
		if (!this.isCompleted) {
			const lines = component.render(width);
			this.captureActiveLineChanges(lines, width);
			this.instrumentation?.recordTranscriptItemRender(false, lines.length);
			return lines;
		}

		const context = this.getContext();
		let key = this.cacheKey;
		const current = key !== undefined && this.matchesContext(key, context);
		if (current && this.cachedLines !== undefined && key?.width === width) {
			this.instrumentation?.recordRetainedCacheHit();
			return this.cachedLines;
		}

		const previousHeight = this.cachedLines?.length ?? 0;
		const lines = component.render(width);
		if (this.activeLineSnapshot) {
			this.captureActiveLineChanges(lines, width);
			this.activeLineSnapshot = undefined;
			this.activeSnapshotWidth = undefined;
			this.activeSnapshotVersion = undefined;
		}
		if (key) {
			key.otherWidth = current ? key.width : 0;
			key.otherHeight = current ? previousHeight : 0;
			key.width = width;
			key.version = this.logicalVersion;
			key.visualGeneration = this.visualGeneration;
			key.themeVersion = context.themeVersion;
			key.rendererVersion = context.rendererVersion;
			key.expandVersion = context.expandVersion;
			key.settingsVersion = context.settingsVersion;
		} else {
			key = {
				width,
				otherWidth: 0,
				otherHeight: 0,
				version: this.logicalVersion,
				visualGeneration: this.visualGeneration,
				themeVersion: context.themeVersion,
				rendererVersion: context.rendererVersion,
				expandVersion: context.expandVersion,
				settingsVersion: context.settingsVersion,
			};
			this.cacheKey = key;
		}
		this.cachedLines = lines;
		this.instrumentation?.recordRetainedCacheMiss();
		this.instrumentation?.recordTranscriptItemRender(true, lines.length);
		return lines;
	}

	invalidate(): void {
		if (this.isReleased) return;
		this.invalidateRetainedRender();
		this.inner?.invalidate();
	}

	[GET_COMPONENT_RENDER_CACHE_CHILD](): Component | undefined {
		return this.inner;
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.clearCache();
	}

	/** Invalidates only retained render state after the component has already updated itself. */
	invalidateRetainedRender(): void {
		if (this.isReleased) return;
		this.visualGeneration++;
		this.clearCache();
		this.onRenderStateChanged?.(this);
	}

	release(): void {
		if (this.isReleased) return;
		this.clearCache();
		this.inner = undefined;
		this.isReleased = true;
	}

	private clearCache(): void {
		this.cacheKey = undefined;
		this.cachedLines = undefined;
		this.activeLineSnapshot = undefined;
		this.activeSnapshotWidth = undefined;
		this.activeSnapshotVersion = undefined;
		this.activeChangedStart = undefined;
		this.activeChangedEnd = undefined;
		this.activeChangeBaseVersion = undefined;
	}

	private captureActiveLineChanges(lines: readonly string[], width: number): void {
		if (lines.length > MAX_ACTIVE_DIFF_LINES) {
			this.clearCache();
			return;
		}
		let units = 0;
		for (let index = 0; index < lines.length && units <= MAX_ACTIVE_DIFF_CODE_UNITS; index++) units += lines[index].length;
		if (units > MAX_ACTIVE_DIFF_CODE_UNITS) {
			this.clearCache();
			return;
		}
		let snapshot = this.activeLineSnapshot;
		let copyStart = 0;
		let copyEnd = lines.length;
		if (snapshot && this.activeSnapshotWidth === width) {
			let first = 0;
			const common = Math.min(snapshot.length, lines.length);
			while (first < common && snapshot[first] === lines[first]) first++;
			let last = Math.max(snapshot.length, lines.length);
			if (snapshot.length === lines.length) while (last > first && snapshot[last - 1] === lines[last - 1]) last--;
			copyStart = first;
			copyEnd = Math.min(last, lines.length);
			// Include the former last line on growth so the existing viewport
			// protocol can locate appends at an otherwise empty old tail.
			if (snapshot.length !== lines.length) first = Math.min(first, Math.max(0, snapshot.length - 1));
			if (this.activeSnapshotVersion === this.logicalVersion && !this.isCompleted) {
				this.activeChangedStart = Math.min(this.activeChangedStart ?? first, first);
				this.activeChangedEnd = Math.max(this.activeChangedEnd ?? last, last);
			} else {
				this.activeChangedStart = first;
				this.activeChangedEnd = last;
				this.activeChangeBaseVersion = this.activeSnapshotVersion;
			}
		} else {
			this.activeChangedStart = undefined;
			this.activeChangedEnd = undefined;
			this.activeChangeBaseVersion = undefined;
		}
		if (!snapshot) this.activeLineSnapshot = snapshot = [];
		// Own the bounded reference array: arbitrary Components may reuse and
		// mutate their returned array. Strings themselves are never copied.
		for (let index = copyStart; index < copyEnd; index++) snapshot[index] = lines[index];
		snapshot.length = lines.length;
		this.activeSnapshotWidth = width;
		this.activeSnapshotVersion = this.logicalVersion;
	}
}

export interface RetainedContainerOptions {
	getContext?: () => Readonly<RetainedRenderContext>;
	instrumentation?: TuiRenderInstrumentation;
}

export interface RetainedContainerStats {
	retainedItems: number;
	completedItems: number;
	activeItems: number;
	cachedItems: number;
	cachedLines: number;
	estimatedCachedBytes: number;
}

export interface RetainedViewportRender {
	/** Lines intersecting the requested range. */
	lines: string[];
	/** Absolute document line represented by lines[0]. */
	startLine: number;
	totalHeight: number;
	/** Number of item records touched while locating and composing this viewport. */
	visitedItems: number;
	/** Number of item heights refreshed before composing this viewport. */
	measuredItems: number;
	/** Number of per-item height reads used to locate the requested range. */
	targetHeightLookupProbes: number;
	/** Number of cumulative height blocks read to locate the requested range. */
	blockLookupProbes: number;
	/** Number of line references copied into this result. */
	copiedLines: number;
	leadingKittyImage?: { line: string; absoluteRow: number };
}

export interface RetainedViewportIndexStats {
	indexedItems: number;
	heightBlocks: number;
	dirtyItems: number;
	totalHeight: number;
	width: number | undefined;
	preparedItems: number;
}

/** Raw, non-rebuilding lifecycle diagnostics for derived viewport ownership. */
export interface RetainedViewportLifecycleReferenceCounts {
	children: number;
	retainedItems: number;
	retainedComponents: number;
	viewportRecords: number;
	viewportRecordComponentReferences: number;
	viewportRecordRetainedItemReferences: number;
	dirtyViewportRecords: number;
	preparedViewportRecords: number;
	viewportBlockHeights: number;
	preparedLineReferences: number;
	kittyLineReferences: number;
	viewportTotalHeight: number;
	viewportWidthDefined: 0 | 1;
}

interface RetainedViewportRecord {
	activeRangeBaseVersion?: number;
	component: Component;
	retained: RetainedItem | undefined;
	height: number;
	index: number;
	preparedLines?: string[];
	preparedWidth?: number;
	/** Flat [start, rows, ...] pairs for Kitty blocks in this item's cached render. */
	kittySpans?: number[];
	kittySpanLines?: readonly string[];
}

const VIEWPORT_HEIGHT_BLOCK_SIZE = 256;
const MAX_VIEWPORT_MUTATION_EVENTS = 64;
const VIEWPORT_MUTATION_RECORD = 1;
const VIEWPORT_MUTATION_APPEND = 2;
const VIEWPORT_MUTATION_UNSAFE = 3;

/** Container with session-local ownership and cleanup for retained children. */
export class RetainedContainer extends Container implements LineViewportComponent, LayoutFrameScopedOwner {
	readonly [LINE_VIEWPORT_COMPONENT] = true as const;
	private renderingChild?: Component;

	/** Direct transcript child being laid out, including measurements. Scoped to the render call. */
	getRenderingChild(): Component | undefined {
		return this.renderingChild;
	}

	private readonly retainedById = new Map<string, RetainedItem>();
	private readonly retainedByComponent = new Map<Component, RetainedItem>();
	private readonly options: RetainedContainerOptions;
	private viewportRecords: RetainedViewportRecord[] = [];
	private readonly viewportRecordByComponent = new Map<Component, RetainedViewportRecord>();
	private readonly dirtyViewportRecords = new Set<RetainedViewportRecord>();
	private readonly preparedViewportRecords = new Set<RetainedViewportRecord>();
	private viewportBlockHeights: number[] = [];
	private viewportTotalHeight = 0;
	private viewportWidth: number | undefined;
	private viewportStructureDirty = false;
	private itemRevision = 0;
	private readonly location = { index: 0, itemStart: 0, targetHeightLookupProbes: 0, blockLookupProbes: 0 };
	private viewportMeasuredItems = 0;
	private viewportMutationGeneration = 0;
	private readonly viewportMutationEventGenerations = new Float64Array(MAX_VIEWPORT_MUTATION_EVENTS);
	private readonly viewportMutationEventKinds = new Uint8Array(MAX_VIEWPORT_MUTATION_EVENTS);
	private readonly viewportMutationEventRecordIndices = new Float64Array(MAX_VIEWPORT_MUTATION_EVENTS);
	private readonly viewportMutationEventPreviousHeights = new Float64Array(MAX_VIEWPORT_MUTATION_EVENTS);
	private readonly viewportMutationEventAppendIndices = new Float64Array(MAX_VIEWPORT_MUTATION_EVENTS);
	private viewportMutationEventStart = 0;
	private viewportMutationEventCount = 0;
	private suppressRecordMutation = false;
	private layoutFrameScopeRegistered = false;
	private readonly retainedRenderStateChanged = (item: RetainedItem): void => {
		const component = item.component;
		if (!component) return;
		const record = this.viewportRecordByComponent.get(component);
		if (record) this.markViewportRecordDirty(record, !this.suppressRecordMutation);
	};

	constructor(options: RetainedContainerOptions = {}) {
		super();
		this.options = options;
	}

	override addChild(component: Component): void {
		super.addChild(component);
		this.appendViewportRecord(component, this.retainedByComponent.get(component));
	}

	addRetainedChild(component: Component, options: Omit<RetainedItemOptions, "getContext" | "instrumentation">): RetainedItem {
		this.assertCanRetain(component, options.id);
		const item = this.createRetainedItem(component, options);
		super.addChild(component);
		this.recordRetainedItem(component, item);
		this.appendViewportRecord(component, item);
		return item;
	}

	retainChild(component: Component, options: Omit<RetainedItemOptions, "getContext" | "instrumentation">): RetainedItem {
		if (!this.children.includes(component)) throw new Error("Cannot retain a component outside this container");
		this.assertCanRetain(component, options.id);
		const item = this.createRetainedItem(component, options);
		this.recordRetainedItem(component, item);
		const record = this.viewportRecordByComponent.get(component);
		if (record) {
			record.retained = item;
			this.markViewportRecordDirty(record, true);
		} else {
			this.markViewportStructureDirty();
		}
		return item;
	}

	private createRetainedItem(
		component: Component,
		options: Omit<RetainedItemOptions, "getContext" | "instrumentation">,
	): RetainedItem {
		return new RetainedItem(component, {
			...options,
			getContext: this.options.getContext,
			instrumentation: this.options.instrumentation,
			onRenderStateChanged: this.retainedRenderStateChanged,
		});
	}

	private recordRetainedItem(component: Component, item: RetainedItem): void {
		this.retainedById.set(item.id, item);
		this.retainedByComponent.set(component, item);
	}

	private assertCanRetain(component: Component, id: string): void {
		if (this.retainedById.has(id)) throw new Error(`Duplicate retained item id: ${id}`);
		if (this.retainedByComponent.has(component)) throw new Error("Component already has retained state");
	}

	getRetainedItem(component: Component): RetainedItem | undefined {
		return this.retainedByComponent.get(component);
	}

	/** Invalidates one child's sidecar cache without propagating back into the component. */
	invalidateRetainedChild(component: Component): boolean {
		const item = this.retainedByComponent.get(component);
		if (!item) return false;
		item.invalidateRetainedRender();
		return true;
	}

	/** Marks a dynamic plain or retained child for one targeted height refresh. */
	invalidateViewportChild(component: Component): boolean {
		this.ensureViewportStructure();
		const record = this.viewportRecordByComponent.get(component);
		if (!record) return false;
		if (record.retained?.completed) record.retained.invalidateRetainedRender();
		else this.markViewportRecordDirty(record, true);
		return true;
	}

	/** Invalidates height metadata at a presentation boundary without re-invalidating child renderers. */
	invalidateViewportHeights(): void {
		this.ensureViewportStructure();
		this.recordUnsafeViewportMutation();
		this.suppressRecordMutation = true;
		try {
			for (const record of this.viewportRecords) {
				if (record.retained?.completed) record.retained.invalidateRetainedRender();
				else this.markViewportRecordDirty(record, false);
			}
		} finally {
			this.suppressRecordMutation = false;
		}
	}

	getRetainedStats(): Readonly<RetainedContainerStats> {
		let completedItems = 0;
		let cachedItems = 0;
		let cachedLines = 0;
		let estimatedCachedBytes = 0;
		for (const item of this.retainedById.values()) {
			if (item.completed) completedItems++;
			if (item.cachedLineCount > 0) cachedItems++;
			cachedLines += item.cachedLineCount;
			estimatedCachedBytes += item.estimatedCachedBytes;
		}
		return Object.freeze({
			retainedItems: this.retainedById.size,
			completedItems,
			activeItems: this.retainedById.size - completedItems,
			cachedItems,
			cachedLines,
			estimatedCachedBytes,
		});
	}

	/** Marks direct children splice/replacement operations for one boundary rebuild. */
	notifyChildrenChanged(): void {
		this.markViewportStructureDirty();
	}

	getContentHeight(width: number): number {
		if (isLayoutFrameScopeActive()) {
			// Inside a layout frame the same frame's renderViewport consumes the
			// lines measured here, so an active item renders once per frame.
			// Anything left over is released when the frame scope ends. Register
			// before preparing so lines kept by a measurement that throws midway
			// are released too.
			if (!this.layoutFrameScopeRegistered) {
				this.layoutFrameScopeRegistered = true;
				registerLayoutFrameScopedOwner(this);
			}
			this.prepareViewportIndex(width, true);
			return this.totalViewportHeight();
		}
		try {
			this.prepareViewportIndex(width, false);
			return this.totalViewportHeight();
		} finally {
			this.clearPreparedViewportLines();
		}
	}

	releaseLayoutFrameScopedState(): void {
		this.layoutFrameScopeRegistered = false;
		this.clearPreparedViewportLines();
	}

	getViewportIndexStats(): Readonly<RetainedViewportIndexStats> {
		this.ensureViewportStructure();
		return Object.freeze({
			indexedItems: this.viewportRecords.length,
			heightBlocks: this.viewportBlockHeights.length,
			dirtyItems: this.dirtyViewportRecords.size,
			totalHeight: this.totalViewportHeight(),
			width: this.viewportWidth,
			preparedItems: this.preparedViewportRecords.size,
		});
	}

	/** Returns primitive raw counts without ensuring or rebuilding the viewport index. */
	getRetainedLifecycleReferenceCounts(): Readonly<RetainedViewportLifecycleReferenceCounts> {
		let viewportRecordRetainedItemReferences = 0;
		let preparedLineReferences = 0;
		let kittyLineReferences = 0;
		for (let index = 0; index < this.viewportRecords.length; index++) {
			const record = this.viewportRecords[index]!;
			if (record.retained !== undefined) viewportRecordRetainedItemReferences++;
			if (record.preparedLines !== undefined) preparedLineReferences++;
			if (record.kittySpanLines !== undefined) kittyLineReferences++;
		}
		return Object.freeze({
			children: this.children.length,
			retainedItems: this.retainedById.size,
			retainedComponents: this.retainedByComponent.size,
			viewportRecords: this.viewportRecords.length,
			viewportRecordComponentReferences: this.viewportRecordByComponent.size,
			viewportRecordRetainedItemReferences,
			dirtyViewportRecords: this.dirtyViewportRecords.size,
			preparedViewportRecords: this.preparedViewportRecords.size,
			viewportBlockHeights: this.viewportBlockHeights.length,
			preparedLineReferences,
			kittyLineReferences,
			viewportTotalHeight: this.viewportTotalHeight,
			viewportWidthDefined: this.viewportWidth === undefined ? 0 : 1,
		});
	}

	observeViewportMutation(
		width: number,
		previousToken?: unknown,
		result?: LineViewportMutationObservation,
	): LineViewportMutationObservation {
		this.getContentHeight(width);
		const token = this.viewportMutationGeneration;
		const observation = result ?? { token, kind: "none" };
		observation.token = token;
		observation.kind = "none";
		observation.earliestChangedLine = undefined;
		observation.latestChangedLine = undefined;
		observation.heightChanged = undefined;
		if (previousToken === token) return observation;
		if (typeof previousToken !== "number" || previousToken < 0 || previousToken > token) {
			observation.kind = "unsafe";
			return observation;
		}
		if (this.viewportMutationEventCount === 0) {
			observation.kind = "unsafe";
			return observation;
		}
		const firstGeneration = this.viewportMutationEventGenerations[this.viewportMutationEventStart];
		if (previousToken < firstGeneration - 1) {
			observation.kind = "unsafe";
			return observation;
		}

		let sawAppend = false;
		let appendFloorIndex = Number.POSITIVE_INFINITY;
		let sawRange = false;
		let heightChanged = false;
		let earliestChangedLine = Number.POSITIVE_INFINITY;
		let latestChangedLine = 0;
		for (let eventOffset = 0; eventOffset < this.viewportMutationEventCount; eventOffset++) {
			const eventIndex = (this.viewportMutationEventStart + eventOffset) % MAX_VIEWPORT_MUTATION_EVENTS;
			if (this.viewportMutationEventGenerations[eventIndex] <= previousToken) continue;
			const eventKind = this.viewportMutationEventKinds[eventIndex];
			if (eventKind === VIEWPORT_MUTATION_UNSAFE) {
				observation.kind = "unsafe";
				return observation;
			}
			if (eventKind === VIEWPORT_MUTATION_APPEND) {
				sawAppend = true;
				appendFloorIndex = Math.min(appendFloorIndex, this.viewportMutationEventAppendIndices[eventIndex]);
				continue;
			}
			const recordIndex = this.viewportMutationEventRecordIndices[eventIndex];
			const record = this.viewportRecords[recordIndex];
			if (!record || record.index !== recordIndex || this.viewportRecordByComponent.get(record.component) !== record) {
				observation.kind = "unsafe";
				return observation;
			}
			const recordHeightChanged = record.height !== this.viewportMutationEventPreviousHeights[eventIndex];
			if (sawAppend && record.index >= appendFloorIndex) continue;
			const lineStart = this.getViewportRecordLineStart(record.index);
			const exactSingleChange = this.viewportMutationEventGenerations[eventIndex] === token && token === previousToken + 1
				&& record.activeRangeBaseVersion !== undefined
				&& record.activeRangeBaseVersion === record.retained?.activeRangeBaseVersion;
			const changedStart = exactSingleChange ? record.retained?.activeRenderChangedStart : undefined;
			const changedEnd = exactSingleChange ? record.retained?.activeRenderChangedEnd : undefined;
			if (!recordHeightChanged && changedStart !== undefined && changedStart === changedEnd) continue;
			sawRange = true;
			earliestChangedLine = Math.min(earliestChangedLine, lineStart + (changedStart ?? 0));
			heightChanged ||= recordHeightChanged;
			latestChangedLine = Math.max(
				latestChangedLine,
				recordHeightChanged ? this.totalViewportHeight() : lineStart + (changedEnd ?? record.height),
			);
		}
		if (sawAppend && sawRange) {
			observation.kind = "unsafe";
			return observation;
		}
		if (sawAppend) {
			observation.kind = "tail-append";
			return observation;
		}
		if (sawRange) {
			observation.kind = "range";
			observation.earliestChangedLine = earliestChangedLine;
			observation.latestChangedLine = latestChangedLine;
			observation.heightChanged = heightChanged;
		}
		return observation;
	}

	renderViewport(width: number, startLine: number, height: number): RetainedViewportRender {
		try {
			this.prepareViewportIndex(width, true);
			const totalHeight = this.totalViewportHeight();
			const safeHeight = Math.max(0, Math.floor(height));
			const requestedStart = Math.max(0, Math.min(totalHeight, Math.floor(startLine)));
			if (safeHeight === 0 || requestedStart >= totalHeight) {
				this.options.instrumentation?.recordTranscriptViewport(0, 0);
				return this.emptyViewportRender(requestedStart, totalHeight);
			}
			const located = this.locateViewportLine(requestedStart);
			return this.composeViewport(
				width,
				located.index,
				located.itemStart,
				requestedStart,
				requestedStart + safeHeight,
				located.targetHeightLookupProbes,
				located.blockLookupProbes,
			);
		} finally {
			this.clearPreparedViewportLines();
		}
	}

	renderViewportTail(width: number, height: number): RetainedViewportRender {
		try {
			this.prepareViewportIndex(width, true);
			const totalHeight = this.totalViewportHeight();
			const safeHeight = Math.max(0, Math.floor(height));
			const requestedStart = Math.max(0, totalHeight - safeHeight);
			if (safeHeight === 0 || totalHeight === 0) {
				this.options.instrumentation?.recordTranscriptViewport(0, 0);
				return this.emptyViewportRender(requestedStart, totalHeight);
			}
			const located = this.locateViewportTail(requestedStart, totalHeight);
			return this.composeViewport(
				width,
				located.index,
				located.itemStart,
				requestedStart,
				totalHeight,
				located.targetHeightLookupProbes,
				located.blockLookupProbes,
			);
		} finally {
			this.clearPreparedViewportLines();
		}
	}

	private emptyViewportRender(startLine: number, totalHeight: number): RetainedViewportRender {
		return {
			lines: [],
			startLine,
			totalHeight,
			visitedItems: 0,
			measuredItems: this.viewportMeasuredItems,
			targetHeightLookupProbes: 0,
			blockLookupProbes: 0,
			copiedLines: 0,
		};
	}

	override render(width: number): string[] {
		this.ensureViewportStructure();
		const safeWidth = Math.max(1, Math.floor(width));
		this.viewportWidth = safeWidth;
		this.dirtyViewportRecords.clear();
		this.clearPreparedViewportLines();
		const lines: string[] = [];
		for (const record of this.viewportRecords) {
			const childLines = this.renderViewportRecord(record, safeWidth);
			record.height = childLines.length;
			for (const line of childLines) lines.push(line);
		}
		this.rebuildViewportBlockHeights();
		this.clearPreparedViewportLines();
		return lines;
	}

	override invalidate(): void {
		this.ensureViewportStructure();
		this.recordUnsafeViewportMutation();
		this.suppressRecordMutation = true;
		try {
			for (const record of this.viewportRecords) {
				const child = record.component;
				const retained = record.retained;
				this.markViewportRecordDirty(record, false);
				if (retained) retained.invalidate();
				else child.invalidate();
			}
		} finally {
			this.suppressRecordMutation = false;
		}
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		for (const item of this.retainedById.values()) item[RELEASE_COMPONENT_RENDER_CACHE]();
		this.itemRevision++;
		this.clearPreparedViewportLines();
		for (let index = 0; index < this.viewportRecords.length; index++) {
			const record = this.viewportRecords[index]!;
			record.kittySpans = undefined;
			record.kittySpanLines = undefined;
		}
		this.viewportRecords = [];
		this.viewportRecordByComponent.clear();
		this.dirtyViewportRecords.clear();
		this.preparedViewportRecords.clear();
		this.viewportBlockHeights = [];
		this.viewportTotalHeight = 0;
		this.viewportWidth = undefined;
		this.viewportMeasuredItems = 0;
		this.viewportStructureDirty = true;
		this.suppressRecordMutation = false;
		this.recordUnsafeViewportMutation();
	}

	override removeChild(component: Component): void {
		const last = this.children.length - 1;
		const index = this.children[last] === component && this.retainedByComponent.has(component) ? last : this.children.indexOf(component);
		if (index < 0) return;
		if (index === last) this.children.pop();
		else this.children.splice(index, 1);
		this.itemRevision++;
		this.recordUnsafeViewportMutation();
		this.removeViewportRecord(component);
		const retained = this.retainedByComponent.get(component);
		if (retained) {
			this.retainedByComponent.delete(component);
			this.retainedById.delete(retained.id);
			retained.release();
		}
	}

	override clear(): void {
		this.itemRevision++;
		if (this.children.length > 0) this.recordUnsafeViewportMutation();
		for (const item of this.retainedById.values()) item.release();
		this.retainedById.clear();
		this.retainedByComponent.clear();
		this.viewportRecords = [];
		this.viewportRecordByComponent.clear();
		this.dirtyViewportRecords.clear();
		this.clearPreparedViewportLines();
		this.viewportBlockHeights = [];
		this.viewportTotalHeight = 0;
		this.viewportWidth = undefined;
		this.viewportStructureDirty = false;
		super.clear();
	}

	private appendViewportRecord(component: Component, retained: RetainedItem | undefined): void {
		if (this.viewportStructureDirty) {
			this.recordUnsafeViewportMutation();
			return;
		}
		const record: RetainedViewportRecord = { component, retained, height: 0, index: this.viewportRecords.length };
		this.viewportRecords.push(record);
		this.viewportRecordByComponent.set(component, record);
		this.dirtyViewportRecords.add(record);
		this.recordViewportMutation(VIEWPORT_MUTATION_APPEND, record.index, 0, record.index);
		const blockIndex = Math.floor((this.viewportRecords.length - 1) / VIEWPORT_HEIGHT_BLOCK_SIZE);
		this.viewportBlockHeights[blockIndex] ??= 0;
	}

	private markViewportRecordDirty(record: RetainedViewportRecord, recordMutation: boolean): void {
		this.clearPreparedViewportRecord(record);
		if (recordMutation && !this.dirtyViewportRecords.has(record)) {
			record.activeRangeBaseVersion = record.retained?.activeRenderedVersion;
			this.recordViewportMutation(VIEWPORT_MUTATION_RECORD, record.index, record.height, -1);
		}
		this.dirtyViewportRecords.add(record);
	}

	private markViewportStructureDirty(): void {
		this.viewportStructureDirty = true;
		this.recordUnsafeViewportMutation();
	}

	private recordUnsafeViewportMutation(): void {
		this.viewportMutationEventStart = 0;
		this.viewportMutationEventCount = 0;
		this.recordViewportMutation(VIEWPORT_MUTATION_UNSAFE, -1, 0, -1);
	}

	private recordViewportMutation(
		kind: number,
		recordIndex: number,
		previousHeight: number,
		appendIndex: number,
	): void {
		this.options.instrumentation?.recordMutationEventWrite();
		this.viewportMutationGeneration++;
		let eventIndex: number;
		if (this.viewportMutationEventCount < MAX_VIEWPORT_MUTATION_EVENTS) {
			eventIndex =
				(this.viewportMutationEventStart + this.viewportMutationEventCount) % MAX_VIEWPORT_MUTATION_EVENTS;
			this.viewportMutationEventCount++;
		} else {
			eventIndex = this.viewportMutationEventStart;
			this.viewportMutationEventStart = (this.viewportMutationEventStart + 1) % MAX_VIEWPORT_MUTATION_EVENTS;
		}
		this.viewportMutationEventGenerations[eventIndex] = this.viewportMutationGeneration;
		this.viewportMutationEventKinds[eventIndex] = kind;
		this.viewportMutationEventRecordIndices[eventIndex] = recordIndex;
		this.viewportMutationEventPreviousHeights[eventIndex] = previousHeight;
		this.viewportMutationEventAppendIndices[eventIndex] = appendIndex;
	}

	private clearPreparedViewportRecord(record: RetainedViewportRecord): void {
		record.preparedLines = undefined;
		record.preparedWidth = undefined;
		this.preparedViewportRecords.delete(record);
	}

	private clearPreparedViewportLines(): void {
		if (this.preparedViewportRecords.size === 0) return;
		for (const record of this.preparedViewportRecords) {
			record.preparedLines = undefined;
			record.preparedWidth = undefined;
		}
		this.preparedViewportRecords.clear();
	}

	private removeViewportRecord(component: Component): void {
		if (this.viewportStructureDirty) return;
		const record = this.viewportRecordByComponent.get(component);
		if (!record) {
			this.markViewportStructureDirty();
			return;
		}
		const index = record.index;
		if (this.viewportRecords[index] !== record) {
			this.markViewportStructureDirty();
			return;
		}
		// A transient tool often disappears at the tail. Keep older height blocks intact.
		if (index === this.viewportRecords.length - 1) {
			this.viewportRecords.pop();
			const block = Math.floor(index / VIEWPORT_HEIGHT_BLOCK_SIZE);
			if (index % VIEWPORT_HEIGHT_BLOCK_SIZE === 0) this.viewportBlockHeights.pop();
			else this.viewportBlockHeights[block] -= record.height;
			this.viewportTotalHeight -= record.height;
		} else {
			this.viewportRecords.splice(index, 1);
			for (let nextIndex = index; nextIndex < this.viewportRecords.length; nextIndex++) {
				this.viewportRecords[nextIndex].index = nextIndex;
			}
			this.rebuildViewportBlockHeights();
		}
		this.viewportRecordByComponent.delete(component);
		this.dirtyViewportRecords.delete(record);
		this.clearPreparedViewportRecord(record);
	}

	private ensureViewportStructure(): void {
		if (!this.viewportStructureDirty && this.viewportRecords.length === this.children.length) return;
		this.itemRevision++;
		this.viewportRecords = [];
		this.viewportRecordByComponent.clear();
		this.dirtyViewportRecords.clear();
		this.clearPreparedViewportLines();
		this.viewportBlockHeights = [];
		this.viewportTotalHeight = 0;
		for (const component of this.children) {
			const record: RetainedViewportRecord = {
				component,
				retained: this.retainedByComponent.get(component),
				height: 0,
				index: this.viewportRecords.length,
			};
			this.viewportRecords.push(record);
			this.viewportRecordByComponent.set(component, record);
			this.dirtyViewportRecords.add(record);
		}
		this.viewportWidth = undefined;
		this.viewportStructureDirty = false;
		this.rebuildViewportBlockHeights();
	}

	private prepareViewportIndex(width: number, retainPreparedLines: boolean): void {
		this.ensureViewportStructure();
		const safeWidth = Math.max(1, Math.floor(width));
		this.viewportMeasuredItems = 0;
		if (this.viewportWidth !== safeWidth) {
			// Publish the width only after all heights are valid. An exception
			// must force a complete retry, including the unmeasured suffix.
			const resizing = this.viewportWidth !== undefined;
			this.viewportWidth = undefined;
			this.dirtyViewportRecords.clear();
			this.clearPreparedViewportLines();
			// Completed records hit their retained cache on the next render, so keep
			// lines only for uncached records near the tail, at most one height block.
			// The caller's composition consumes them; the rest are cleared with the
			// other prepared lines.
			const records = this.viewportRecords;
			const retainFrom = retainPreparedLines ? Math.max(0, records.length - VIEWPORT_HEIGHT_BLOCK_SIZE) : records.length;
			for (let index = 0; index < records.length; index++) {
				const record = records[index]!;
				const height = resizing ? record.retained?.measureResizeHeight(safeWidth) : undefined;
				if (height !== undefined) {
					record.height = height;
					continue;
				}
				this.measureViewportRecord(record, safeWidth, index >= retainFrom && record.retained?.completed !== true);
			}
			this.rebuildViewportBlockHeights();
			this.viewportWidth = safeWidth;
			return;
		}
		if (this.dirtyViewportRecords.size === 0) return;
		const retainMeasuredLines = retainPreparedLines && this.dirtyViewportRecords.size <= VIEWPORT_HEIGHT_BLOCK_SIZE;
		for (const record of this.dirtyViewportRecords) {
			if (this.viewportRecordByComponent.get(record.component) !== record) continue;
			this.measureViewportRecord(record, safeWidth, retainMeasuredLines);
		}
		this.dirtyViewportRecords.clear();
	}

	private measureViewportRecord(record: RetainedViewportRecord, width: number, retainPreparedLines: boolean): void {
		const previousHeight = record.height;
		const lines = this.renderViewportRecord(record, width);
		record.height = lines.length;
		// Active rows may change in place. Inspect them once, at the actual crop.
		if (record.retained?.completed) this.updateKittySpans(record, lines);
		this.clearPreparedViewportRecord(record);
		if (retainPreparedLines) {
			record.preparedLines = lines;
			record.preparedWidth = width;
			this.preparedViewportRecords.add(record);
		}
		this.viewportMeasuredItems++;
		if (this.viewportWidth === width && previousHeight !== record.height) {
			if (this.viewportRecords[record.index] === record) {
				const blockIndex = Math.floor(record.index / VIEWPORT_HEIGHT_BLOCK_SIZE);
				this.viewportBlockHeights[blockIndex] =
					(this.viewportBlockHeights[blockIndex] ?? 0) + record.height - previousHeight;
				this.viewportTotalHeight += record.height - previousHeight;
			}
		}
	}

	private renderViewportRecord(record: RetainedViewportRecord, width: number): string[] {
		if (record.preparedLines && record.preparedWidth === width) {
			const lines = record.preparedLines;
			this.clearPreparedViewportRecord(record);
			return lines;
		}
		this.clearPreparedViewportRecord(record);
		const previous = this.renderingChild;
		this.renderingChild = record.component;
		try {
			return record.retained ? record.retained.render(width) : record.component.render(width);
		} finally {
			this.renderingChild = previous;
		}
	}

	private rebuildViewportBlockHeights(): void {
		this.viewportBlockHeights = [];
		this.viewportTotalHeight = 0;
		for (let index = 0; index < this.viewportRecords.length; index++) {
			const blockIndex = Math.floor(index / VIEWPORT_HEIGHT_BLOCK_SIZE);
			this.viewportBlockHeights[blockIndex] =
				(this.viewportBlockHeights[blockIndex] ?? 0) + this.viewportRecords[index].height;
			this.viewportTotalHeight += this.viewportRecords[index].height;
		}
	}

	private totalViewportHeight(): number {
		return this.viewportTotalHeight;
	}

	private getViewportRecordLineStart(recordIndex: number): number {
		const blockIndex = Math.floor(recordIndex / VIEWPORT_HEIGHT_BLOCK_SIZE);
		const lastBlockIndex = this.viewportBlockHeights.length - 1;
		if (blockIndex > lastBlockIndex / 2) {
			let lineStart = this.viewportTotalHeight;
			for (let index = lastBlockIndex; index > blockIndex; index--) {
				lineStart -= this.viewportBlockHeights[index] ?? 0;
			}
			const blockEnd = Math.min(this.viewportRecords.length, (blockIndex + 1) * VIEWPORT_HEIGHT_BLOCK_SIZE);
			for (let index = blockEnd - 1; index >= recordIndex; index--) lineStart -= this.viewportRecords[index].height;
			return lineStart;
		}
		let lineStart = 0;
		for (let index = 0; index < blockIndex; index++) lineStart += this.viewportBlockHeights[index] ?? 0;
		const firstRecord = blockIndex * VIEWPORT_HEIGHT_BLOCK_SIZE;
		for (let index = firstRecord; index < recordIndex; index++) lineStart += this.viewportRecords[index].height;
		return lineStart;
	}

	captureViewportAnchor(row: number, anchor: ViewportAnchor): boolean {
		if (this.viewportStructureDirty || row >= this.viewportTotalHeight) return false;
		const located = this.locateViewportLine(row);
		anchor.item = located.index;
		anchor.itemRevision = this.itemRevision;
		anchor.offset = row - located.itemStart;
		anchor.height = this.viewportRecords[located.index]!.height;
		return true;
	}

	isViewportAnchorCurrent(anchor: ViewportAnchor): boolean {
		return this.itemRevision === anchor.itemRevision && !!this.viewportRecords[anchor.item]?.height;
	}

	resolveViewportAnchor(anchor: ViewportAnchor): number | undefined {
		const height = this.viewportRecords[anchor.item]?.height;
		if (this.itemRevision !== anchor.itemRevision || !height) return undefined;
		return this.getViewportRecordLineStart(anchor.item) + reflowOffset(anchor, height);
	}

	// Callers consume these four primitives synchronously before rendering any child.
	private locateViewportLine(line: number) {
		let itemStart = 0;
		let blockIndex = 0;
		let blockLookupProbes = 0;
		while (
			blockIndex < this.viewportBlockHeights.length &&
			itemStart + this.viewportBlockHeights[blockIndex] <= line
		) {
			blockLookupProbes++;
			itemStart += this.viewportBlockHeights[blockIndex];
			blockIndex++;
		}
		if (blockIndex < this.viewportBlockHeights.length) blockLookupProbes++;
		let index = blockIndex * VIEWPORT_HEIGHT_BLOCK_SIZE;
		let targetHeightLookupProbes = 0;
		while (index < this.viewportRecords.length) {
			const height = this.viewportRecords[index].height;
			targetHeightLookupProbes++;
			if (itemStart + height > line) break;
			itemStart += height;
			index++;
		}
		const result = this.location;
		result.index = Math.min(index, Math.max(0, this.viewportRecords.length - 1));
		result.itemStart = itemStart;
		result.targetHeightLookupProbes = targetHeightLookupProbes;
		result.blockLookupProbes = blockLookupProbes;
		return result;
	}

	private locateViewportTail(line: number, totalHeight: number): {
		index: number;
		itemStart: number;
		targetHeightLookupProbes: number;
		blockLookupProbes: number;
	} {
		let blockIndex = this.viewportBlockHeights.length - 1;
		let blockEndHeight = totalHeight;
		let targetHeightLookupProbes = 0;
		let blockLookupProbes = 0;
		while (blockIndex >= 0) {
			const blockHeight = this.viewportBlockHeights[blockIndex] ?? 0;
			const isLastBlock = blockIndex === this.viewportBlockHeights.length - 1;
			if (!isLastBlock || blockHeight === 0) blockLookupProbes++;
			if (blockHeight === 0) {
				blockIndex--;
				continue;
			}
			const blockStartHeight = blockEndHeight - blockHeight;
			if (blockStartHeight > line) {
				blockEndHeight = blockStartHeight;
				blockIndex--;
				continue;
			}
			let index = Math.min(
				this.viewportRecords.length - 1,
				(blockIndex + 1) * VIEWPORT_HEIGHT_BLOCK_SIZE - 1,
			);
			const firstIndex = blockIndex * VIEWPORT_HEIGHT_BLOCK_SIZE;
			let itemStart = blockEndHeight;
			while (index >= firstIndex) {
				itemStart -= this.viewportRecords[index].height;
				targetHeightLookupProbes++;
				if (itemStart <= line) {
					return { index, itemStart, targetHeightLookupProbes, blockLookupProbes };
				}
				index--;
			}
			blockEndHeight = blockStartHeight;
			blockIndex--;
		}
		return { index: 0, itemStart: 0, targetHeightLookupProbes, blockLookupProbes };
	}

	private composeViewport(
		width: number,
		startIndex: number,
		itemStart: number,
		requestedStart: number,
		requestedEnd: number,
		targetHeightLookupProbes: number,
		blockLookupProbes: number,
	): RetainedViewportRender {
		const lines: string[] = [];
		const resultStart = requestedStart;
		let index = startIndex;
		let visited = 0;
		let leadingKittyImage: RetainedViewportRender["leadingKittyImage"];
		while (index < this.viewportRecords.length && itemStart < requestedEnd) {
			const record = this.viewportRecords[index];
			const childLines = this.renderViewportRecord(record, width);
			visited++;
			if (childLines.length !== record.height) {
				const delta = childLines.length - record.height;
				record.height = childLines.length;
				const blockIndex = Math.floor(index / VIEWPORT_HEIGHT_BLOCK_SIZE);
				this.viewportBlockHeights[blockIndex] = (this.viewportBlockHeights[blockIndex] ?? 0) + delta;
				this.viewportTotalHeight += delta;
			}
			const localStart = Math.max(0, requestedStart - itemStart);
			const localEnd = Math.min(childLines.length, requestedEnd - itemStart);
			if (record.retained?.completed) this.updateKittySpans(record, childLines);
			if (!leadingKittyImage && localStart > 0 && !record.retained?.completed) {
				// Only the part above this crop can contain its leading image.
				for (let row = 0; row < localStart && row < childLines.length; row++) {
					const metadata = getKittyImageMetadata(childLines[row]);
					if (metadata && row + metadata.rows > localStart) {
						leadingKittyImage = { line: childLines[row], absoluteRow: itemStart + row };
						break;
					}
				}
			} else if (!leadingKittyImage && localStart > 0 && record.kittySpans) {
				for (let spanIndex = 0; spanIndex < record.kittySpans.length; spanIndex += 2) {
					const imageStart = record.kittySpans[spanIndex];
					const imageRows = record.kittySpans[spanIndex + 1];
					if (imageStart < localStart && imageStart + imageRows > localStart) {
						leadingKittyImage = { line: childLines[imageStart], absoluteRow: itemStart + imageStart };
						break;
					}
				}
			}
			for (let lineIndex = localStart; lineIndex < localEnd; lineIndex++) lines.push(childLines[lineIndex]);
			itemStart += childLines.length;
			index++;
		}
		this.options.instrumentation?.recordTranscriptViewport(
			visited,
			lines.length,
			targetHeightLookupProbes,
			blockLookupProbes,
			lines.length,
		);
		return {
			lines,
			startLine: resultStart,
			totalHeight: this.totalViewportHeight(),
			visitedItems: visited,
			measuredItems: this.viewportMeasuredItems,
			targetHeightLookupProbes,
			blockLookupProbes,
			copiedLines: lines.length,
			leadingKittyImage,
		};
	}

	private updateKittySpans(record: RetainedViewportRecord, lines: readonly string[]): void {
		if (record.kittySpanLines === lines) return;
		let spans: number[] | undefined;
		for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
			const metadata = getKittyImageMetadata(lines[lineIndex]);
			if (!metadata || metadata.rows <= 1) continue;
			spans ??= [];
			spans.push(lineIndex, metadata.rows);
		}
		record.kittySpans = spans;
		// Only alias a line array already owned by a completed retained cache.
		// Active/dynamic records must not turn Kitty metadata into a frame cache.
		record.kittySpanLines = record.retained?.completed ? lines : undefined;
	}
}
