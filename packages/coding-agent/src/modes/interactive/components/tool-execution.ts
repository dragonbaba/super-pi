import {
	Box,
	type Component,
	Container,
	getCapabilities,
	GET_COMPONENT_RENDER_CACHE_CHILD,
	Image,
	RELEASE_COMPONENT_RENDER_CACHE,
	Spacer,
	Text,
	type TUI,
} from "@super-pi/tui";
import type { StreamedToolArgumentOwnership } from "@super-pi/ai";
import type { ToolDefinition, ToolRenderContext, ToolRenderers } from "../../../core/extensions/types.ts";
import type { ToolResultPresentation } from "../../../core/tool-result-presentation.ts";
import type { SessionMessageEntry } from "../../../core/session-manager.ts";
import { acceptedShellTaskId } from "../../../core/codemode-display.ts";
import { renderEditHeader } from "../../../core/tools/edit.ts";
import { createAllToolDefinitions, type ToolName } from "../../../core/tools/index.ts";
import { getTextOutput as getRenderedTextOutput } from "../../../core/tools/render-utils.ts";
import { isCleanShellCancellation, readShellExecution } from "../../../core/tools/shell-execution.ts";
import {
	RELEASE_TOOL_RENDER_DERIVED_STATE,
	TOOL_RENDER_LIFECYCLE_GENERATION,
	borrowsResultInputs,
	type ToolRenderLifecycleState,
} from "../../../core/tools/tool-render-lifecycle.ts";
import {
	convertToPng,
	convertToPngWithLoadedConverter,
	loadPngConverter,
	type LoadedPngConverter,
} from "../../../utils/image-convert.ts";
import { ObjectPool } from "../../../utils/object-pool.ts";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";
import { CodemodeTreeComponent } from "./codemode-tree.ts";
import { READ_GROUP_BACKSLASH_PATTERN, READ_GROUP_IMAGE_EXTENSION_PATTERN } from "./tool-execution-regex.ts";

const READ_GROUP_SPECIAL_BASENAMES = new Set(["skill.md", "agents.md", "agents.override.md", "claude.md"]);
const READ_GROUP_MAX_PREVIEW_CHARS = 4000;
const READ_GROUP_MAX_PREVIEW_LINES = 50;
const toolPendingBackground = (text: string): string => theme.bg("toolPendingBg", text);
const toolErrorBackground = (text: string): string => theme.bg("toolErrorBg", text);
const toolSuccessBackground = (text: string): string => theme.bg("toolSuccessBg", text);
const toolImageFallbackColor = (text: string): string => theme.fg("toolOutput", text);
type ToolArgsGeneration = string | number | undefined;
const READ_GROUP_SELECTOR_SET_POOL = new ObjectPool(
	() => new Set<string>(),
	(selectors) => selectors.clear(),
	4,
	(selectors) => selectors.size <= 128,
);

type ToolResultLike = {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	isError?: boolean;
	details?: any;
	durationMs?: number;
};

/** Display-only outcome for a tool call interrupted before the assistant finished submitting it. */
export const UNDISPATCHED_TOOL_CALL: ToolResultLike = { content: [] };

// Four immutable combinations, shared only by renderers that opt into borrowing.
const RESULT_OPTIONS = [
	Object.freeze({ expanded: false, isPartial: false }),
	Object.freeze({ expanded: false, isPartial: true }),
	Object.freeze({ expanded: true, isPartial: false }),
	Object.freeze({ expanded: true, isPartial: true }),
] as const;

type ConvertedTerminalImage = { data: string; mimeType: string };

type ReadGroupImageConversionState = {
	result: ToolResultLike;
	discoveryIdentity: string;
	sourceData: string;
	sourceMimeType: string;
	passGeneration: number;
	rejected: boolean;
	converted: ConvertedTerminalImage | undefined;
};

class ReadGroupConverterLoaderTask {
	readonly component: WeakRef<ReadToolGroupComponent>;
	readonly generation: number;

	constructor(component: ReadToolGroupComponent, generation: number) {
		this.component = new WeakRef(component);
		this.generation = generation;
	}

	readonly fulfilled = (converter: LoadedPngConverter | null): void => {
		this.component.deref()?.completeGroupedImageConverterLoad(this, converter);
	};

	readonly rejected = (): void => {
		this.component.deref()?.rejectGroupedImageConverterLoad(this);
	};
}

export interface ToolResultPresentationDiscoveryState {
	readonly identity: string;
	readonly cursor: string;
	readonly artifactId?: string;
	readonly originalEstimatedTokens: number;
	readonly modelEstimatedTokens: number;
}

function createToolResultDiscovery(
	presentation: ToolResultPresentation,
): ToolResultPresentationDiscoveryState | undefined {
	if (presentation.version !== 2) return undefined;
	return {
		identity: presentation.artifact?.id ?? presentation.continuation.cursor,
		cursor: presentation.continuation.cursor,
		artifactId: presentation.artifact?.id,
		originalEstimatedTokens: presentation.truncation.originalEstimatedTokens,
		modelEstimatedTokens: presentation.truncation.modelEstimatedTokens,
	};
}

function formatToolResultDiscovery(
	discovery: ToolResultPresentationDiscoveryState,
	expanded: boolean,
): string {
	const budget = `${discovery.modelEstimatedTokens}/${discovery.originalEstimatedTokens} estimated tokens`;
	const availability = `Continuation: available · Session artifact: ${discovery.artifactId ? "available" : "unavailable"}.`;
	if (expanded) {
		return theme.fg(
			"muted",
			`Model received a bounded view (${budget}). Full canonical result is shown. ${availability}`,
		);
	}
	return (
		theme.fg("muted", `Model received a bounded view (${budget}); `) +
		keyHint("app.tools.expand", "to show full result") +
		theme.fg("muted", ".")
	);
}

type ReadGroupRow = {
	args: any;
	started: boolean;
	argsComplete: boolean;
	result?: ToolResultLike;
	resultIsError: boolean;
	isPartial: boolean;
	toolResultDiscovery?: ToolResultPresentationDiscoveryState;
};
type ReadGroupEntry = { toolCallId: string; row: ReadGroupRow };
type ReadGroupDisplayRow = { entries: ReadGroupEntry[] };

const READ_GROUP_PATH_MAP_POOL = new ObjectPool(
	() => new Map<string, ReadGroupDisplayRow>(),
	(groups) => groups.clear(),
	4,
	(groups) => groups.size <= 128,
);

function getReadGroupPath(args: any): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const value = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
	return value && value.trim() ? value : undefined;
}

function getReadGroupBasename(filePath: string): string {
	const normalized = filePath.replace(READ_GROUP_BACKSLASH_PATTERN, "/");
	return normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
}

function getReadGroupSelector(args: any): string {
	if (args?.offset === undefined && args?.limit === undefined) return "";
	const start = args.offset ?? 1;
	const end = args.limit === undefined ? "" : start + args.limit - 1;
	return `:${start}${end ? `-${end}` : ""}`;
}

function normalizeReadGroupPath(filePath: string): string {
	let normalized = filePath.replace(READ_GROUP_BACKSLASH_PATTERN, "/");
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	return normalized;
}

function getReadGroupResultText(result: ToolResultLike | undefined, maxChars?: number): string {
	if (!Array.isArray(result?.content)) return "";
	let text = "";
	for (let index = 0; index < result.content.length; index++) {
		const block = result.content[index];
		if (block?.type !== "text" || typeof block.text !== "string") continue;
		if (text) {
			if (maxChars !== undefined && text.length >= maxChars) return text;
			text += "\n";
		}
		if (maxChars === undefined) {
			text += block.text;
			continue;
		}
		const remaining = maxChars - text.length;
		if (remaining <= 0) return text;
		text += block.text.length <= remaining ? block.text : block.text.slice(0, remaining);
		if (text.length >= maxChars) return text;
	}
	return text;
}

function boundReadGroupPreview(text: string, maxLines: number): string {
	const bounded = text.length > READ_GROUP_MAX_PREVIEW_CHARS ? `${text.slice(0, READ_GROUP_MAX_PREVIEW_CHARS)}\n[… truncated]` : text;
	const lines = bounded.split("\n");
	return lines.length <= maxLines ? bounded : `${lines.slice(0, maxLines).join("\n")}\n[… ${lines.length - maxLines} more lines]`;
}

export function isGroupableReadCall(args: any): boolean {
	const filePath = getReadGroupPath(args);
	if (!filePath) return false;
	const basename = getReadGroupBasename(filePath);
	return !READ_GROUP_SPECIAL_BASENAMES.has(basename) && !READ_GROUP_IMAGE_EXTENSION_PATTERN.test(basename);
}

export function getReadGroupingDisposition(content: any, executedEarly = false): "boundary" | "ignore" | "group-read" {
	if ((content?.type === "text" && content.text.trim()) || (content?.type === "thinking" && content.thinking.trim())) return "boundary";
	if (content?.type !== "toolCall") return "ignore";
	if (content.name !== "read" || executedEarly || !isGroupableReadCall(content.arguments)) return "boundary";
	return "group-read";
}

export function replaceToolPlaceholder(children: Component[], placeholder: Component, component: Component): boolean {
	let placeholderIndex = children.indexOf(placeholder);
	if (placeholderIndex < 0) return false;
	const componentIndex = children.indexOf(component);
	if (componentIndex >= 0 && componentIndex !== placeholderIndex) {
		children.splice(componentIndex, 1);
		if (componentIndex < placeholderIndex) placeholderIndex--;
	}
	children.splice(placeholderIndex, 1, component);
	return true;
}

export class ReadToolGroupComponent extends Container {
	private readonly rows = new Map<string, ReadGroupRow>();
	private expanded = false;
	private finalized = false;
	private outputPad: number;
	private showImages: boolean;
	private imageWidthCells: number;
	private readonly onVisualInvalidate: ((component: ReadToolGroupComponent) => void) | undefined;
	private imageConversions: Map<ReadGroupRow, Array<ReadGroupImageConversionState | undefined>> | undefined;
	private imagePassGeneration = 0;
	private imageConverter: LoadedPngConverter | undefined;
	private imageConverterLoadTask: ReadGroupConverterLoaderTask | undefined;
	private imageConverterLoadGeneration = 0;
	private imageConverterUnavailable = false;
	private activeImageConverterLoaders = 0;
	private activeImageConverterLoadersHighWaterMark = 0;
	private imageConverterLoaderRequests = 0;
	private imageConverterLoaderTasksCreated = 0;
	private imageConverterLoaderSourceAcquisitions = 0;
	private imageConverterLoaderTasksDropped = 0;
	private imageConversionsScheduled = 0;
	private imageConversionsAccepted = 0;
	private imageConversionsDropped = 0;
	private imageConversionRejections = 0;
	private imageConversionBase64Decodes = 0;
	private imageConversionTypedArrays = 0;
	private imageConversionResultObjects = 0;

	constructor(
		showImages = true,
		imageWidthCells = 60,
		onVisualInvalidate?: (component: ReadToolGroupComponent) => void,
		outputPad = 1,
	) {
		super();
		this.outputPad = outputPad;
		this.showImages = showImages;
		this.imageWidthCells = Math.max(1, Math.floor(imageWidthCells));
		this.onVisualInvalidate = onVisualInvalidate;
	}

	canAccept(args: any): boolean { return !this.finalized && isGroupableReadCall(args); }
	updateArgs(toolCallId: string, args: any): boolean {
		let row = this.rows.get(toolCallId);
		if (!row) {
			if (this.finalized) return false;
			row = { args, started: false, argsComplete: false, result: undefined, resultIsError: false, isPartial: true };
			this.rows.set(toolCallId, row);
		} else row.args = args;
		this.rebuild();
		return true;
	}
	markExecutionStarted(toolCallId: string): void { const row = this.rows.get(toolCallId); if (row) { row.started = true; this.rebuild(); } }
	setArgsComplete(toolCallId: string): void { const row = this.rows.get(toolCallId); if (row) { row.argsComplete = true; this.rebuild(); } }
	updateResult(toolCallId: string, result: ToolResultLike, isPartial = false, isError = result.isError === true): void { const row = this.rows.get(toolCallId); if (row) { row.result = result; row.resultIsError = isError; row.isPartial = isPartial; this.rebuild(); } }
	finalize(): void { if (!this.finalized) { this.finalized = true; this.rebuild(); } }
	canFreezeRender(): boolean {
		if (!this.finalized || this.rows.size === 0) return false;
		for (const row of this.rows.values()) {
			if (!row.result || row.isPartial) return false;
		}
		return true;
	}
	setExpanded(expanded: boolean): void { if (this.expanded !== expanded) { this.expanded = expanded; if (!expanded) this.clearGroupedImageConversions(); this.rebuild(); } }
	setOutputPad(outputPad: number): void {
		if (this.outputPad === outputPad) return;
		this.outputPad = outputPad;
		this.rebuild();
	}
	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		if (!show) this.clearGroupedImageConversions();
		this.rebuild();
	}
	setImageWidthCells(width: number): void {
		const nextWidth = Math.max(1, Math.floor(width));
		if (this.imageWidthCells === nextWidth) return;
		this.imageWidthCells = nextWidth;
		this.rebuild();
	}
	override invalidate(): void { super.invalidate(); this.rebuild(); }
	setToolResultPresentation(toolCallId: string, presentation: ToolResultPresentation): string | undefined {
		const row = this.rows.get(toolCallId);
		if (!row) return undefined;
		row.toolResultDiscovery = createToolResultDiscovery(presentation);
		this.rebuild();
		return row.toolResultDiscovery?.identity;
	}
	clearToolResultPresentation(toolCallId: string, identity?: string): void {
		if (!this.detachToolResultPresentation(toolCallId, identity)) return;
		this.rebuild();
	}
	detachToolResultPresentation(toolCallId: string, identity?: string): boolean {
		const row = this.rows.get(toolCallId);
		if (!row?.toolResultDiscovery || (identity !== undefined && row.toolResultDiscovery.identity !== identity)) return false;
		row.toolResultDiscovery = undefined;
		this.clearGroupedImageConversionsForRow(row);
		return true;
	}
	getToolResultPresentationDiscovery(toolCallId: string): ToolResultPresentationDiscoveryState | undefined {
		return this.rows.get(toolCallId)?.toolResultDiscovery;
	}
	/** Explicit budget-change rediscovery; exact canonical source identity only. */
	hasToolResultSourceForUi(toolCallId: string, content: readonly unknown[]): boolean {
		return this.rows.get(toolCallId)?.result?.content === content;
	}

	/** @internal Rebuild the current sidecar view exactly once after batch detach. */
	refreshToolResultPresentationView(): void {
		this.rebuild();
	}

	/** Deterministic grouped loader seam; it must never receive or capture image source data. */
	protected loadImageConverterForTerminal(): Promise<LoadedPngConverter | null> {
		return loadPngConverter();
	}

	/** Deterministic warm-conversion seam; called only after converter readiness. */
	protected convertImageWithLoadedConverter(
		converter: LoadedPngConverter,
		data: string,
		mimeType: string,
	): ConvertedTerminalImage | null {
		return convertToPngWithLoadedConverter(converter, data, mimeType);
	}

	private clearGroupedImageConversionState(state: ReadGroupImageConversionState): void {
		state.converted = undefined;
	}

	private clearGroupedImageConversionsForRow(row: ReadGroupRow): void {
		const conversions = this.imageConversions;
		const states = conversions?.get(row);
		if (!conversions || !states) return;
		for (let index = 0; index < states.length; index++) {
			const state = states[index];
			if (state) this.clearGroupedImageConversionState(state);
		}
		conversions.delete(row);
		if (conversions.size === 0) this.imageConversions = undefined;
	}

	private clearGroupedImageConversions(): void {
		const conversions = this.imageConversions;
		if (!conversions) return;
		for (const states of conversions.values()) {
			for (let index = 0; index < states.length; index++) {
				const state = states[index];
				if (state) this.clearGroupedImageConversionState(state);
			}
		}
		conversions.clear();
		this.imageConversions = undefined;
	}

	private ensureGroupedImageConverterLoad(): LoadedPngConverter | undefined {
		if (this.imageConverter) return this.imageConverter;
		if (this.imageConverterUnavailable || this.imageConverterLoadTask) return undefined;
		const task = new ReadGroupConverterLoaderTask(this, ++this.imageConverterLoadGeneration);
		this.imageConverterLoadTask = task;
		this.imageConverterLoaderRequests++;
		this.imageConverterLoaderTasksCreated++;
		this.activeImageConverterLoaders = 1;
		if (this.activeImageConverterLoadersHighWaterMark === 0) this.activeImageConverterLoadersHighWaterMark = 1;
		void this.loadImageConverterForTerminal().then(task.fulfilled, task.rejected);
		return undefined;
	}

	private hasVisibleGroupedImageConversionCandidate(): boolean {
		if (!this.expanded || !this.showImages || getCapabilities().images !== "kitty") return false;
		for (const row of this.rows.values()) {
			if (!row.result || !row.toolResultDiscovery) continue;
			for (let index = 0; index < row.result.content.length; index++) {
				const block = row.result.content[index];
				if (block?.type === "image" && block.data && block.mimeType && block.mimeType !== "image/png") return true;
			}
		}
		return false;
	}

	/** @internal Completion target for the source-free weak loader task. */
	completeGroupedImageConverterLoad(
		task: ReadGroupConverterLoaderTask,
		converter: LoadedPngConverter | null,
	): void {
		if (this.imageConverterLoadTask !== task || this.imageConverterLoadGeneration !== task.generation) {
			this.imageConverterLoaderTasksDropped++;
			return;
		}
		this.imageConverterLoadTask = undefined;
		this.activeImageConverterLoaders = 0;
		if (!converter) {
			this.imageConverterUnavailable = true;
			this.imageConversionRejections++;
			return;
		}
		this.imageConverter = converter;
		if (!this.hasVisibleGroupedImageConversionCandidate()) return;
		this.rebuild();
		this.onVisualInvalidate?.(this);
	}

	/** @internal Rejection target for the source-free weak loader task. */
	rejectGroupedImageConverterLoad(task: ReadGroupConverterLoaderTask): void {
		if (this.imageConverterLoadTask !== task || this.imageConverterLoadGeneration !== task.generation) {
			this.imageConverterLoaderTasksDropped++;
			return;
		}
		this.imageConverterLoadTask = undefined;
		this.activeImageConverterLoaders = 0;
		this.imageConverterUnavailable = true;
		this.imageConversionRejections++;
	}

	private releaseGroupedImageConverterOwnership(): void {
		if (this.imageConverterLoadTask) {
			this.imageConverterLoadTask = undefined;
			this.activeImageConverterLoaders = 0;
		}
		this.imageConverterLoadGeneration++;
		this.imageConverter = undefined;
		this.imageConverterUnavailable = false;
	}

	private getGroupedImageForKitty(
		row: ReadGroupRow,
		imageOrdinal: number,
		data: string,
		mimeType: string,
		passGeneration: number,
	): ConvertedTerminalImage | undefined {
		const result = row.result;
		const discovery = row.toolResultDiscovery;
		if (!result || !discovery) return undefined;
		const converter = this.ensureGroupedImageConverterLoad();
		if (!converter) return undefined;
		let conversions = this.imageConversions;
		if (!conversions) {
			conversions = new Map();
			this.imageConversions = conversions;
		}
		let states = conversions.get(row);
		if (!states) {
			states = [];
			conversions.set(row, states);
		}
		let state = states[imageOrdinal];
		if (
			state &&
			state.result === result &&
			state.discoveryIdentity === discovery.identity &&
			state.sourceData === data &&
			state.sourceMimeType === mimeType
		) {
			state.passGeneration = passGeneration;
			return state.converted;
		}
		if (state) this.clearGroupedImageConversionState(state);
		this.imageConverterLoaderSourceAcquisitions++;
		this.imageConversionsScheduled++;
		this.imageConversionBase64Decodes++;
		this.imageConversionTypedArrays++;
		let converted: ConvertedTerminalImage | null = null;
		try {
			converted = this.convertImageWithLoadedConverter(converter, data, mimeType);
		} catch {
			converted = null;
		}
		state = {
			result,
			discoveryIdentity: discovery.identity,
			sourceData: data,
			sourceMimeType: mimeType,
			passGeneration,
			rejected: converted === null || converted.mimeType !== "image/png",
			converted: converted?.mimeType === "image/png" ? converted : undefined,
		};
		states[imageOrdinal] = state;
		if (state.rejected) {
			this.imageConversionRejections++;
		} else {
			this.imageConversionsAccepted++;
			this.imageConversionResultObjects++;
		}
		return state.converted;
	}

	private pruneGroupedImageConversions(passGeneration: number): void {
		const conversions = this.imageConversions;
		if (!conversions) return;
		for (const [row, states] of conversions) {
			let retained = 0;
			for (let index = 0; index < states.length; index++) {
				const state = states[index];
				if (!state) continue;
				if (state.passGeneration !== passGeneration) {
					this.clearGroupedImageConversionState(state);
					states[index] = undefined;
				} else {
					retained++;
				}
			}
			if (retained === 0) conversions.delete(row);
		}
		if (conversions.size === 0) this.imageConversions = undefined;
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.clearGroupedImageConversions();
		this.releaseGroupedImageConverterOwnership();
		for (const row of this.rows.values()) row.toolResultDiscovery = undefined;
	}

	/** Low-frequency lifecycle diagnostics; never called from rebuild/render. */
	getGroupedImageConversionLifecycleCounts(): {
		activePending: number;
		activePendingHighWaterMark: number;
		scheduled: number;
		accepted: number;
		dropped: number;
		rejected: number;
		convertedImages: number;
		imageComponents: number;
		sourceReferences: number;
		loaderRequests: number;
		loaderTasksCreated: number;
		loaderSourceAcquisitions: number;
		loaderTasksDropped: number;
		loaderWaiters: number;
		loaderWaiterHighWaterMark: number;
		base64Decodes: number;
		typedArrays: number;
		convertedResultObjects: number;
	} {
		let convertedImages = 0;
		let sourceReferences = 0;
		const conversions = this.imageConversions;
		if (conversions) for (const states of conversions.values()) {
			for (let index = 0; index < states.length; index++) {
				const state = states[index];
				if (!state) continue;
				sourceReferences += 2;
				if (state.converted) convertedImages++;
			}
		}
		let imageComponents = 0;
		for (let index = 0; index < this.children.length; index++) {
			if (this.children[index] instanceof Image) imageComponents++;
		}
		return {
			activePending: 0,
			activePendingHighWaterMark: 0,
			scheduled: this.imageConversionsScheduled,
			accepted: this.imageConversionsAccepted,
			dropped: this.imageConversionsDropped,
			rejected: this.imageConversionRejections,
			convertedImages,
			imageComponents,
			sourceReferences,
			loaderRequests: this.imageConverterLoaderRequests,
			loaderTasksCreated: this.imageConverterLoaderTasksCreated,
			loaderSourceAcquisitions: this.imageConverterLoaderSourceAcquisitions,
			loaderTasksDropped: this.imageConverterLoaderTasksDropped,
			loaderWaiters: this.activeImageConverterLoaders,
			loaderWaiterHighWaterMark: this.activeImageConverterLoadersHighWaterMark,
			base64Decodes: this.imageConversionBase64Decodes,
			typedArrays: this.imageConversionTypedArrays,
			convertedResultObjects: this.imageConversionResultObjects,
		};
	}

	private getDisplayRows(): ReadGroupDisplayRow[] {
		const displayRows: ReadGroupDisplayRow[] = [];
		if (!this.finalized) {
			for (const [toolCallId, row] of this.rows) displayRows.push({ entries: [{ toolCallId, row }] });
			return displayRows;
		}

		const byPath = READ_GROUP_PATH_MAP_POOL.acquire();
		try {
			for (const [toolCallId, row] of this.rows) {
				const entry = { toolCallId, row };
				const filePath = getReadGroupPath(entry.row.args);
				const mergeable = filePath && entry.row.argsComplete && entry.row.result && entry.row.result !== UNDISPATCHED_TOOL_CALL && !entry.row.isPartial && !entry.row.resultIsError;
				if (!mergeable) { displayRows.push({ entries: [entry] }); continue; }
				const key = normalizeReadGroupPath(filePath);
				const existing = byPath.get(key);
				if (existing) existing.entries.push(entry);
				else { const group = { entries: [entry] }; byPath.set(key, group); displayRows.push(group); }
			}
			return displayRows;
		} finally {
			READ_GROUP_PATH_MAP_POOL.release(byPath);
		}
	}

	private rebuild(): void {
		this.clear();
		const callCount = this.rows.size;
		if (callCount === 0) return;
		const imageProtocol = getCapabilities().images;
		const imagePassGeneration = ++this.imagePassGeneration;
		if (!this.expanded || !this.showImages || imageProtocol !== "kitty") {
			this.clearGroupedImageConversions();
		}
		this.addChild(new Spacer(1));
		const displayRows = this.getDisplayRows();
		if (callCount > 1) this.addChild(new Text(theme.fg("toolTitle", theme.bold(`• Read (${callCount})`)), this.outputPad, 0));
		for (let index = 0; index < displayRows.length; index++) {
			const group = displayRows[index];
			const first = group.entries[0].row;
			const filePath = getReadGroupPath(first.args) ?? "";
			const selectors = READ_GROUP_SELECTOR_SET_POOL.acquire();
			let selectorText = "";
			let isError = false;
			let isPending = false;
			try {
				for (const entry of group.entries) {
					const selector = getReadGroupSelector(entry.row.args);
					if (selector && !selectors.has(selector)) {
						selectors.add(selector);
						selectorText += selectorText ? `,${selector}` : selector;
					}
					if (entry.row.resultIsError) isError = true;
					if (!entry.row.result || entry.row.isPartial) isPending = true;
				}
			} finally {
				READ_GROUP_SELECTOR_SET_POOL.release(selectors);
			}
			const icon = isError ? theme.fg("error", "✗") : isPending ? theme.fg("muted", "○") : theme.fg("muted", "•");
			const branch = callCount > 1 ? (index === displayRows.length - 1 ? "└─ " : "├─ ") : "";
			const label = branch + icon + " " + (callCount === 1 ? theme.fg("toolTitle", theme.bold("Read")) + " " : "") + theme.fg("accent", filePath) + theme.fg("warning", selectorText);
			this.addChild(new Text(first.result === UNDISPATCHED_TOOL_CALL ? label + theme.fg("muted", " — not executed") : label, this.outputPad + (callCount > 1 ? 1 : 0), 0));
			for (const entry of group.entries) {
				const showFullCanonical = this.expanded && entry.row.toolResultDiscovery !== undefined;
				const output = getReadGroupResultText(
					entry.row.result,
					showFullCanonical ? undefined : READ_GROUP_MAX_PREVIEW_CHARS + 1,
				);
				if (!output || (!this.expanded && !entry.row.resultIsError)) continue;
				const preview = showFullCanonical
					? output
					: boundReadGroupPreview(output, this.expanded ? READ_GROUP_MAX_PREVIEW_LINES : 10);
				this.addChild(new Text(theme.fg(entry.row.resultIsError ? "error" : "toolOutput", preview), this.outputPad + (callCount > 1 ? 3 : 1), 0));
				if (
					this.expanded &&
					entry.row.toolResultDiscovery &&
					entry.row.result &&
					this.showImages &&
					imageProtocol !== null
				) {
					let imageOrdinal = 0;
					for (let blockIndex = 0; blockIndex < entry.row.result.content.length; blockIndex++) {
						const block = entry.row.result.content[blockIndex];
						if (block?.type !== "image" || !block.data || !block.mimeType) continue;
						let imageData = block.data;
						let imageMimeType = block.mimeType;
						if (imageProtocol === "kitty" && imageMimeType !== "image/png") {
							const converted = this.getGroupedImageForKitty(
								entry.row,
								imageOrdinal++,
								imageData,
								imageMimeType,
								imagePassGeneration,
							);
							if (!converted) continue;
							imageData = converted.data;
							imageMimeType = converted.mimeType;
						} else {
							imageOrdinal++;
						}
						this.addChild(new Image(
							imageData,
							imageMimeType,
							{ fallbackColor: toolImageFallbackColor },
							{ maxWidthCells: this.imageWidthCells, paddingX: this.outputPad + (callCount > 1 ? 3 : 1) },
						));
					}
				}
			}
			for (const entry of group.entries) {
				const discovery = entry.row.toolResultDiscovery;
				if (!discovery) continue;
				this.addChild(new Text(formatToolResultDiscovery(discovery, this.expanded), this.outputPad + (callCount > 1 ? 3 : 1), 0));
			}
		}
		if (imageProtocol === "kitty") this.pruneGroupedImageConversions(imagePassGeneration);
	}
}

let cachedBuiltInToolDefinitions: ReturnType<typeof createAllToolDefinitions> | undefined;
let cachedBuiltInToolDefinitionsCwd: string | undefined;
function getBuiltInToolDefinition(cwd: string, toolName: ToolName): ToolDefinition<any, any> | undefined {
	if (cachedBuiltInToolDefinitionsCwd !== cwd || !cachedBuiltInToolDefinitions) {
		cachedBuiltInToolDefinitionsCwd = cwd;
		cachedBuiltInToolDefinitions = createAllToolDefinitions(cwd);
	}
	return cachedBuiltInToolDefinitions[toolName];
}

/** Archived host decisions are local to one rebuild. Never trust fields from tool details. */
export function archivedControlCall(assistant: SessionMessageEntry | undefined, entry: SessionMessageEntry,
	controls: Map<object, "hide" | "redact">): string | true | undefined {
	if (!assistant || assistant.message.role !== "assistant") return;
	const result = entry.message;
	const mark = entry.swarmRedaction;
	const interrupted = assistant.message.stopReason === "error" || assistant.message.stopReason === "aborted";
	if (mark) {
		if (entry.swarmCallEntryId || assistant.id !== mark.assistantId || !Array.isArray(mark.callIds) ||
			!mark.callIds.length || mark.callIds.length > assistant.message.content.length) return;
		if (interrupted && assistant === entry) {
			const ids = new Set(mark.callIds);
			for (const part of assistant.message.content) {
				if (part.type === "toolCall" && part.name === mark.toolName && ids.has(part.id)) controls.set(part, "redact");
			}
			return;
		}
		if (result.role !== "toolResult" || !result.isError || result.toolName !== mark.toolName ||
			mark.callIds.length !== 1 || result.toolCallId !== mark.callIds[0]) return;
	} else if (!entry.swarmCallEntryId || assistant.id !== entry.swarmCallEntryId ||
		result.role !== "toolResult" || result.isError || result.details !== undefined ||
		result.content?.length !== 1 || result.content[0]?.type !== "text") return;
	if (interrupted) return;
	let match;
	for (const part of assistant.message.content ?? []) {
		if (part.type !== "toolCall" || part.id !== result.toolCallId) continue;
		if (match || part.name !== result.toolName) return;
		match = part;
	}
	if (match) {
		controls.set(match, mark ? "redact" : "hide");
		if (!mark && match.name === "swarm" && match.arguments?.action === "spawn") return match.id;
		if (entry.swarmVerificationId && match.name === "swarm" && match.arguments?.action === "verify") return true;
	}
}

export interface ToolExecutionOptions {
	outputPad?: number;
	showImages?: boolean;
	imageWidthCells?: number;
	/** An independent resolver selected this row instead of its registered renderer. */
	rendererOverride?: boolean;
	/** Clears this component's retained sidecar after a late visual update. */
	onVisualInvalidate?: (component: ToolExecutionComponent) => void;
	/** Optional benchmark counters. The component only mutates primitive fields. */
	allocationMetrics?: ToolExecutionAllocationMetrics;
}

export interface ToolExecutionAllocationMetrics {
	updateDisplayCalls: number;
	callRendererCalls: number;
	resultRendererCalls: number;
	componentCreations: number;
	renderContextObjects: number;
	internalWrapperObjects: number;
	imageScans: number;
	argsSerializations: number;
	toolArgsGenerationUpdates: number;
	toolArgsReplacementUpdates: number;
	toolArgsSemanticFallbackComparisons: number;
	/** Compatibility-boundary deliveries missing adapter ownership/generation metadata. */
	toolArgsMissingGenerationUpdates: number;
	/** Per-tool stream finalization boundaries accepted by this component. */
	toolArgsFinalizations: number;
	imageConversionsScheduled?: number;
	imageConversionsAccepted?: number;
	imageConversionsDropped?: number;
	imageConversionRejections?: number;
}

// Retain only small tool cards. Larger results still render in full.
const MAX_SELF_ROWS = 1024;
const MAX_SELF_CODE_UNITS = 64 * 1024;

// As in Container, flatten ordinary nested containers but respect render overrides.
// A number tracks the matching prefix (including the initial spacer). On the first
// changed row switch to a fresh array, never mutating a previously published frame.
function collectSelfRows(
	container: Container, width: number, previous: string[] | undefined, output: number | string[],
): number | string[] {
	for (let i = 0; i < container.children.length; i++) {
		const child = container.children[i]!;
		if (child instanceof Container && child.render === Container.prototype.render) {
			output = collectSelfRows(child, width, previous, output);
			continue;
		}
		const rows = child.render(width);
		for (let j = 0; j < rows.length; j++) {
			const row = rows[j]!;
			if (typeof output === "number") {
				if (previous && output < previous.length && previous[output] === row) {
					output++;
					continue;
				}
				output = previous && output > 1 ? previous.slice(0, output) : [""];
			}
			output.push(row);
		}
	}
	return output;
}

function canKeepSelfRows(rows: string[]): boolean {
	if (rows.length > MAX_SELF_ROWS) return false;
	let remaining = MAX_SELF_CODE_UNITS;
	for (let i = 1; i < rows.length; i++) {
		remaining -= rows[i]!.length;
		if (remaining < 0) return false;
	}
	return true;
}

export class ToolExecutionComponent extends Container {
	private codemodeTree?: CodemodeTreeComponent;
	private codemodeDiscovery?: Text;
	private contentBox: Box;
	private contentText?: Text;
	private selfRenderContainer?: Container;
	private selfRows?: string[];
	private selfWidth = 0;
	private callRendererComponent?: Component;
	private resultRendererComponent?: Component;
	private readonly borrowedRenderer?: ToolRenderers["renderResult"];
	private readonly resultView?: { content: ToolResultLike["content"] | undefined; details: unknown };
	private rendererState: any = {};
	private renderLifecycleGeneration = 1;
	private imageComponents: Image[] = [];
	private imageSpacers: Spacer[] = [];
	private imageSourceData: string[] = [];
	private imageSourceMimeTypes: string[] = [];
	private pendingImageSourceData: Array<string | undefined> = [];
	private pendingImageSourceMimeTypes: Array<string | undefined> = [];
	private pendingImageTaskGenerations: number[] = [];
	private nextImageTaskGeneration = 0;
	private activeImageConversions = 0;
	private activeImageConversionsHighWaterMark = 0;
	private imageConversionsScheduled = 0;
	private imageConversionsAccepted = 0;
	private imageConversionsDropped = 0;
	private imageConversionRejections = 0;
	private toolName: string;
	private toolCallId: string;
	private args: any;
	private argsGeneration: ToolArgsGeneration;
	private argsSemanticJson: string | undefined;
	private argsStreamFinalized = false;
	private expanded = false;
	private showImages: boolean;
	private imageWidthCells: number;
	private isPartial = true;
	private toolDefinition?: ToolRenderers;
	private builtInToolDefinition?: ToolDefinition<any, any>;
	private ui: TUI;
	private cwd: string;
	private executionStarted = false;
	private argsComplete = false;
	private incompleteArguments = false;
	private result?: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		isError?: boolean;
		details?: any;
	};
	private resultIsError = false;
	private shellCancelled = false;
	private undispatchedLabel?: Text;
	private resultDurationMs: number | undefined;
	private outputPad: number;
	private toolResultDiscovery: ToolResultPresentationDiscoveryState | undefined;
	private convertedImages: Map<number, { data: string; mimeType: string }> = new Map();
	private callRendererDirty = true;
	private argsDisplayDirty = true;
	private argsDisplayJson = "";
	private imageTreeShowImages = false;
	private imageTreeWidthCells = 0;
	private imageTreeProtocol: ReturnType<typeof getCapabilities>["images"] = null;
	private imageConversionGeneration = 0;
	private imageTreeConversionGeneration = -1;
	private hiddenReason?: "task" | "empty";
	get isModelOnlyTask(): boolean { return this.hiddenReason === "task"; }
	private readonly taskView?: "control" | "subagent" | "shell";
	/** The host mounts a task control only if its invocation fails. */
	get isTaskControl(): boolean { return this.taskView === "control"; }
	private readonly allocationMetrics: ToolExecutionAllocationMetrics | undefined;
	private readonly onVisualInvalidate: ((component: ToolExecutionComponent) => void) | undefined;
	private readonly renderContextInvalidate = (): void => {
		this.invalidate();
		this.notifyVisualInvalidation();
	};
	private readonly renderContextRefreshResult = (): void => {
		// Preserve outstanding call dirtiness; do not recursively invalidate its Text cache.
		this.updateDisplay();
		this.notifyVisualInvalidation();
	};

	constructor(
		toolName: string,
		toolCallId: string,
		args: any,
		options: ToolExecutionOptions = {},
		toolDefinition: ToolRenderers | undefined,
		ui: TUI,
		cwd: string,
	) {
		super();
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		if (!options.rendererOverride) {
			if (toolName === "tasks" || toolName === "subagent_tasks") this.taskView = "control";
			else if (toolName === "subagent") this.taskView = "subagent";
			else if (toolName === "bash" || toolName === "powershell") this.taskView = "shell";
		}
		this.args = args;
		this.argsGeneration = undefined;
		this.argsSemanticJson = undefined;
		this.toolDefinition = toolDefinition;
		this.showImages = options.showImages ?? true;
		this.outputPad = options.outputPad ?? 1;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.onVisualInvalidate = options.onVisualInvalidate;
		this.allocationMetrics = options.allocationMetrics;
		this.ui = ui;
		this.cwd = cwd;
		(this.rendererState as ToolRenderLifecycleState)[TOOL_RENDER_LIFECYCLE_GENERATION] =
			this.renderLifecycleGeneration;

		this.addChild(new Spacer(1));

		this.contentBox = new Box(this.outputPad, 1, toolPendingBackground, "invalidate");

		if (toolName === "codemode" && !options.rendererOverride) {
			this.codemodeTree = new CodemodeTreeComponent(this.renderContextRefreshResult);
			this.codemodeDiscovery = new Text("", 0, 0);
			this.contentBox.addChild(this.codemodeTree);
			this.contentBox.addChild(this.codemodeDiscovery);
			this.addChild(this.contentBox);
		} else {
			this.builtInToolDefinition = getBuiltInToolDefinition(cwd, toolName as ToolName);
			const renderer = this.getResultRenderer();
			if (borrowsResultInputs(renderer)) {
				this.borrowedRenderer = renderer;
				this.resultView = { content: undefined, details: undefined };
			}
			if (!this.hasRendererDefinition()) {
				this.contentText = new Text("", this.outputPad, 1, toolPendingBackground);
				this.addChild(this.contentText);
			} else {
				this.selfRenderContainer = new Container();
				this.addChild(this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox);
			}
		}

		this.updateDisplay();
	}

	startNestedTool(toolCallId: string, toolName: string, args: unknown): boolean {
		if (!this.codemodeTree) return false;
		this.codemodeTree.startChild(toolCallId, toolName, args);
		return true;
	}

	updateNestedTool(toolCallId: string, result: ToolResultLike, partial: boolean, failed: boolean): boolean {
		if (!this.codemodeTree) return false;
		this.codemodeTree.updateChild(toolCallId, result, partial, failed);
		return true;
	}

	private getCallRenderer(): ToolDefinition<any, any>["renderCall"] | undefined {
		if (!this.builtInToolDefinition) {
			return this.toolDefinition?.renderCall;
		}
		if (!this.toolDefinition) {
			return this.builtInToolDefinition.renderCall;
		}
		if (this.toolName === "edit" && !this.toolDefinition.renderCall) return renderEditHeader;
		return this.toolDefinition.renderCall ?? this.builtInToolDefinition.renderCall;
	}

	private getResultRenderer(): ToolDefinition<any, any>["renderResult"] | undefined {
		if (!this.builtInToolDefinition) {
			return this.toolDefinition?.renderResult;
		}
		if (!this.toolDefinition) {
			return this.builtInToolDefinition.renderResult;
		}
		return this.toolDefinition.renderResult ?? this.builtInToolDefinition.renderResult;
	}

	private isCallRendererArgsOnly(): boolean {
		if (!this.toolDefinition?.renderCall) return true;
		return this.toolDefinition.renderCallStability === "args-only";
	}

	private hasRendererDefinition(): boolean {
		return this.builtInToolDefinition !== undefined || this.toolDefinition !== undefined;
	}

	private getRenderShell(): "default" | "self" {
		if (!this.builtInToolDefinition) {
			return this.toolDefinition?.renderShell ?? "default";
		}
		if (!this.toolDefinition) {
			return this.builtInToolDefinition.renderShell ?? "default";
		}
		return this.toolDefinition.renderShell ?? this.builtInToolDefinition.renderShell ?? "default";
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext {
		if (this.allocationMetrics) this.allocationMetrics.renderContextObjects++;
		return {
			args: this.args,
			toolCallId: this.toolCallId,
			invalidate: this.renderContextInvalidate,
			refreshResult: this.renderContextRefreshResult,
			lastComponent,
			state: this.rendererState,
			cwd: this.cwd,
			executionStarted: this.executionStarted,
			argsComplete: this.argsComplete,
			isPartial: this.isPartial,
			expanded: this.expanded,
			showImages: this.showImages,
			isError: this.resultIsError,
			durationMs: this.resultDurationMs,
			outputPad: this.outputPad,
		};
	}

	private renderToolResult(renderer: NonNullable<ToolRenderers["renderResult"]>, result: ToolResultLike): Component {
		if (this.allocationMetrics) this.allocationMetrics.resultRendererCalls++;
		const view = this.resultView;
		// A synchronous refresh can re-enter while the outer invocation still reads the view.
		if (view && renderer === this.borrowedRenderer && view.content === undefined) {
			try {
				view.content = result.content;
				view.details = result.details;
				return renderer(view as Parameters<typeof renderer>[0], RESULT_OPTIONS[(this.expanded ? 2 : 0) + (this.isPartial ? 1 : 0)],
					theme, this.getRenderContext(this.resultRendererComponent));
			} finally {
				view.content = undefined;
				view.details = undefined;
			}
		}
		if (this.allocationMetrics) this.allocationMetrics.internalWrapperObjects += 2;
		return renderer({ content: result.content as any, details: result.details },
			{ expanded: this.expanded, isPartial: this.isPartial }, theme, this.getRenderContext(this.resultRendererComponent));
	}

	private createCallFallback(): Component {
		if (this.allocationMetrics) this.allocationMetrics.componentCreations++;
		return new Text(theme.fg("toolTitle", theme.bold(this.toolName)), 0, 0);
	}

	private createResultFallback(): Component | undefined {
		const output = this.getTextOutput();
		if (!output) {
			return undefined;
		}
		if (this.allocationMetrics) this.allocationMetrics.componentCreations++;
		if (this.expanded) return new Text(theme.fg("toolOutput", output), 0, 0);
		let previewEnd = -1;
		for (let line = 0; line < 10; line++) {
			previewEnd = output.indexOf("\n", previewEnd + 1);
			if (previewEnd === -1) return new Text(theme.fg("toolOutput", output), 0, 0);
		}
		let remaining = 1;
		for (let cursor = output.indexOf("\n", previewEnd + 1); cursor !== -1; cursor = output.indexOf("\n", cursor + 1)) remaining++;
		const preview = theme.fg("toolOutput", output.slice(0, previewEnd));
		const suffix = theme.fg("muted", `\n... (${remaining} more lines,`) + ` ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
		return new Text(preview + suffix, 0, 0);
	}

	/**
	 * `generation` is the provider's transient partial-JSON buffer identity.
	 * It makes same-object streaming mutations observable without serializing
	 * unchanged arguments. New object identities are compared semantically so a
	 * replacement with identical JSON does not rebuild the call renderer.
	 */
	updateArgs(
		args: any,
		generation?: ToolArgsGeneration,
		ownership?: StreamedToolArgumentOwnership,
		finalized = false,
	): boolean {
		if (this.argsStreamFinalized) return false;
		if (finalized) {
			this.argsStreamFinalized = true;
			if (this.allocationMetrics) this.allocationMetrics.toolArgsFinalizations++;
			this.args = args;
			this.argsGeneration = undefined;
			this.argsSemanticJson = undefined;
			this.callRendererDirty = true;
			this.argsDisplayDirty = true;
			this.updateDisplay();
			return true;
		}
		if (ownership === "mutation-with-generation") {
			if (generation === undefined) {
				if (this.allocationMetrics) this.allocationMetrics.toolArgsMissingGenerationUpdates++;
				this.args = args;
				this.argsGeneration = undefined;
				this.argsSemanticJson = undefined;
				this.callRendererDirty = true;
				this.argsDisplayDirty = true;
				this.updateDisplay();
				return true;
			}
			if (Object.is(this.argsGeneration, generation)) {
				this.args = args;
				return false;
			}
			if (this.allocationMetrics) this.allocationMetrics.toolArgsGenerationUpdates++;
			this.args = args;
			this.argsGeneration = generation;
			this.argsSemanticJson = undefined;
			this.callRendererDirty = true;
			this.argsDisplayDirty = true;
			this.updateDisplay();
			return true;
		}
		if (ownership === "replacement-object") {
			if (this.args === args) return false;
			if (this.allocationMetrics) this.allocationMetrics.toolArgsReplacementUpdates++;
		} else {
			if (this.allocationMetrics) this.allocationMetrics.toolArgsMissingGenerationUpdates++;
			if (generation !== undefined && Object.is(this.argsGeneration, generation)) {
				this.args = args;
				return false;
			}
			if (generation !== undefined) {
				this.args = args;
				this.argsGeneration = generation;
				this.argsSemanticJson = undefined;
				this.callRendererDirty = true;
				this.argsDisplayDirty = true;
				this.updateDisplay();
				return true;
			}
			if (this.args === args) {
				this.argsGeneration = undefined;
				this.argsSemanticJson = undefined;
				this.callRendererDirty = true;
				this.argsDisplayDirty = true;
				this.updateDisplay();
				return true;
			}
			if (this.allocationMetrics) this.allocationMetrics.toolArgsSemanticFallbackComparisons++;
		}
		if (this.args !== args) {
			const previousJson = this.argsSemanticJson ?? this.serializeArgs(this.args);
			const nextJson = this.serializeArgs(args);
			this.args = args;
			this.argsGeneration = generation;
			this.argsSemanticJson = nextJson;
			if (previousJson !== undefined && previousJson === nextJson) {
				this.argsDisplayJson = nextJson;
				this.argsDisplayDirty = false;
				return false;
			}
			if (nextJson !== undefined) {
				this.argsDisplayJson = nextJson;
				this.argsDisplayDirty = false;
			} else {
				this.argsDisplayDirty = true;
			}
		} else {
			this.argsGeneration = generation;
			this.argsSemanticJson = undefined;
			this.argsDisplayDirty = true;
		}
		this.callRendererDirty = true;
		this.updateDisplay();
		return true;
	}

	private serializeArgs(args: any): string | undefined {
		try {
			if (this.allocationMetrics) this.allocationMetrics.argsSerializations++;
			return JSON.stringify(args, null, 2) ?? "";
		} catch {
			return undefined;
		}
	}

	markExecutionStarted(): void {
		if (this.executionStarted) return;
		this.executionStarted = true;
		this.callRendererDirty = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	setArgsComplete(): void {
		if (this.argsComplete) return;
		this.argsComplete = true;
		this.callRendererDirty = true;
		this.updateDisplay();
		this.ui.requestRender();
	}

	updateResult(
		result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			details?: any;
			isError?: boolean;
			durationMs?: number;
		},
		isPartial = false,
		isError = result.isError === true,
		durationMs: number | undefined = result.durationMs,
	): void {
		this.result = result;
		const shell = !isPartial && isError && (this.toolName === "bash" || this.toolName === "powershell")
			? readShellExecution(result.details) : undefined;
		this.shellCancelled = shell !== undefined && isCleanShellCancellation(shell);
		this.resultIsError = isError && !this.shellCancelled;
		this.resultDurationMs = isPartial ? undefined : durationMs;
		this.isPartial = isPartial;
		const incompleteArguments = !isPartial && isError && result.content[0]?.text?.startsWith("[TOOL_ARGS_INCOMPLETE]") === true;
		if (this.incompleteArguments !== incompleteArguments) {
			this.incompleteArguments = incompleteArguments;
			this.callRendererDirty = true;
		}
		this.updateDisplay();
		this.maybeConvertImagesForKitty();
	}

	private maybeConvertImagesForKitty(): void {
		const caps = getCapabilities();
		if (caps.images !== "kitty") return;
		if (!this.result) return;

		let imageIndex = 0;
		for (let blockIndex = 0; blockIndex < this.result.content.length; blockIndex++) {
			const img = this.result.content[blockIndex];
			if (img.type !== "image") continue;
			if (!img.data || !img.mimeType) continue;
			const index = imageIndex++;
			if (img.mimeType === "image/png") continue;
			if (this.convertedImages.has(index)) continue;
			if (
				this.pendingImageSourceData[index] === img.data &&
				this.pendingImageSourceMimeTypes[index] === img.mimeType
			) continue;

			this.cancelPendingImageConversion(index);
			const generation = ++this.nextImageTaskGeneration;
			const sourceData = img.data;
			const sourceMimeType = img.mimeType;
			this.pendingImageSourceData[index] = sourceData;
			this.pendingImageSourceMimeTypes[index] = sourceMimeType;
			this.pendingImageTaskGenerations[index] = generation;
			this.activeImageConversions++;
			if (this.activeImageConversions > this.activeImageConversionsHighWaterMark) {
				this.activeImageConversionsHighWaterMark = this.activeImageConversions;
			}
			this.imageConversionsScheduled++;
			if (this.allocationMetrics) {
				this.allocationMetrics.imageConversionsScheduled =
					(this.allocationMetrics.imageConversionsScheduled ?? 0) + 1;
			}
			void this.convertImageForTerminal(sourceData, sourceMimeType).then(
				(converted) => this.completeImageConversion(index, generation, converted),
				() => this.rejectImageConversion(index, generation),
			);
		}
	}

	private cancelPendingImageConversion(index: number): void {
		if ((this.pendingImageTaskGenerations[index] ?? 0) === 0) return;
		this.pendingImageTaskGenerations[index] = 0;
		this.pendingImageSourceData[index] = undefined;
		this.pendingImageSourceMimeTypes[index] = undefined;
		this.activeImageConversions--;
	}

	/** Deterministic conversion seam for lifecycle tests; production uses Photon. */
	protected convertImageForTerminal(data: string, mimeType: string): Promise<ConvertedTerminalImage | null> {
		return convertToPng(data, mimeType);
	}

	private completeImageConversion(
		index: number,
		generation: number,
		converted: ConvertedTerminalImage | null,
	): void {
		if (this.pendingImageTaskGenerations[index] !== generation) {
			this.recordDroppedImageConversion();
			return;
		}
		const sourceData = this.pendingImageSourceData[index];
		const sourceMimeType = this.pendingImageSourceMimeTypes[index];
		this.finishImageConversion(index);
		if (
			this.imageSourceData[index] !== sourceData ||
			this.imageSourceMimeTypes[index] !== sourceMimeType
		) {
			this.recordDroppedImageConversion();
			return;
		}
		if (converted === null) return;
		this.convertedImages.set(index, converted);
		this.imageConversionsAccepted++;
		if (this.allocationMetrics) {
			this.allocationMetrics.imageConversionsAccepted =
				(this.allocationMetrics.imageConversionsAccepted ?? 0) + 1;
		}
		this.imageConversionGeneration++;
		this.updateDisplay();
		this.notifyVisualInvalidation();
	}

	private rejectImageConversion(index: number, generation: number): void {
		if (this.pendingImageTaskGenerations[index] !== generation) {
			this.recordDroppedImageConversion();
			return;
		}
		this.finishImageConversion(index);
		this.imageConversionRejections++;
		if (this.allocationMetrics) {
			this.allocationMetrics.imageConversionRejections =
				(this.allocationMetrics.imageConversionRejections ?? 0) + 1;
		}
	}

	private recordDroppedImageConversion(): void {
		this.imageConversionsDropped++;
		if (this.allocationMetrics) {
			this.allocationMetrics.imageConversionsDropped =
				(this.allocationMetrics.imageConversionsDropped ?? 0) + 1;
		}
	}

	private finishImageConversion(index: number): void {
		this.pendingImageTaskGenerations[index] = 0;
		this.pendingImageSourceData[index] = undefined;
		this.pendingImageSourceMimeTypes[index] = undefined;
		this.activeImageConversions--;
	}

	private notifyVisualInvalidation(): void {
		this.onVisualInvalidate?.(this);
		this.ui.requestRender();
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.callRendererDirty = true;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad === outputPad) return;
		this.outputPad = outputPad;
		this.contentBox.setPaddingX(outputPad);
		this.contentText?.setPaddingX(outputPad);
		for (const image of this.imageComponents) image.setPaddingX(outputPad);
		this.callRendererDirty = true;
		this.updateDisplay();
	}

	setToolResultPresentation(toolCallId: string, presentation: ToolResultPresentation): string | undefined {
		if (toolCallId !== this.toolCallId) return undefined;
		this.toolResultDiscovery = createToolResultDiscovery(presentation);
		this.updateDisplay();
		return this.toolResultDiscovery?.identity;
	}

	clearToolResultPresentation(toolCallId: string, identity?: string): void {
		if (!this.detachToolResultPresentation(toolCallId, identity)) return;
		this.updateDisplay();
	}

	detachToolResultPresentation(toolCallId: string, identity?: string): boolean {
		if (
			toolCallId !== this.toolCallId ||
			!this.toolResultDiscovery ||
			(identity !== undefined && this.toolResultDiscovery.identity !== identity)
		) return false;
		this.toolResultDiscovery = undefined;
		return true;
	}

	/** @internal Rebuild the current sidecar view exactly once after batch detach. */
	refreshToolResultPresentationView(): void {
		this.updateDisplay();
	}

	getToolResultPresentationDiscovery(toolCallId: string): ToolResultPresentationDiscoveryState | undefined {
		return toolCallId === this.toolCallId ? this.toolResultDiscovery : undefined;
	}
	/** Explicit budget-change rediscovery; exact canonical source identity only. */
	hasToolResultSourceForUi(toolCallId: string, content: readonly unknown[]): boolean {
		return toolCallId === this.toolCallId && this.result?.content === content;
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		this.callRendererDirty = true;
		this.updateDisplay();
	}

	setImageWidthCells(width: number): void {
		const nextWidth = Math.max(1, Math.floor(width));
		if (this.imageWidthCells === nextWidth) return;
		this.imageWidthCells = nextWidth;
		this.updateDisplay();
	}

	override invalidate(): void {
		this.selfRows = undefined;
		super.invalidate();
		if (this.toolDefinition?.collapseCallOnResult && this.result && !this.isPartial && !this.expanded) {
			this.callRendererComponent?.invalidate();
		}
		this.callRendererDirty = true;
		this.updateDisplay();
		this.maybeConvertImagesForKitty();
	}

	[GET_COMPONENT_RENDER_CACHE_CHILD](): Component | undefined {
		return this.toolDefinition?.collapseCallOnResult && this.result && !this.isPartial && !this.expanded
			? this.callRendererComponent : undefined;
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.selfRows = undefined;
		this.renderLifecycleGeneration++;
		this.undispatchedLabel?.[RELEASE_COMPONENT_RENDER_CACHE]();
		const lifecycleState = this.rendererState as ToolRenderLifecycleState;
		lifecycleState[TOOL_RENDER_LIFECYCLE_GENERATION] = this.renderLifecycleGeneration;
		let releaseError: unknown;
		let releaseFailed = false;
		// The shared structural traversal releases hidden and mounted descendants
		// with one identity set, isolates hook errors, then invokes this parent hook.
		if (this.toolDefinition?.collapseCallOnResult && this.result && !this.isPartial && !this.expanded) {
			this.callRendererComponent = undefined;
			this.callRendererDirty = true;
		}
		try {
			lifecycleState[RELEASE_TOOL_RENDER_DERIVED_STATE]?.(lifecycleState);
		} catch (error) {
			if (!releaseFailed) releaseError = error;
			releaseFailed = true;
		}
		for (let index = 0; index < this.imageComponents.length; index++) {
			this.removeChild(this.imageComponents[index]!);
		}
		for (let index = 0; index < this.imageSpacers.length; index++) {
			this.removeChild(this.imageSpacers[index]!);
		}
		this.activeImageConversions = 0;
		this.convertedImages = new Map();
		this.imageComponents = [];
		this.imageSpacers = [];
		this.imageSourceData = [];
		this.imageSourceMimeTypes = [];
		this.pendingImageSourceData = [];
		this.pendingImageSourceMimeTypes = [];
		this.pendingImageTaskGenerations = [];
		this.imageTreeProtocol = null;
		this.imageTreeWidthCells = 0;
		this.imageTreeConversionGeneration = -1;
		this.toolResultDiscovery = undefined;
		if (releaseFailed) throw releaseError;
	}

	/** Low-frequency lifecycle diagnostics; never called from update/render. */
	getImageConversionLifecycleCounts(): {
		activePending: number;
		activePendingHighWaterMark: number;
		scheduled: number;
		accepted: number;
		dropped: number;
		rejected: number;
		convertedImages: number;
		imageComponents: number;
		imageSpacers: number;
		sourceReferences: number;
		pendingSourceReferences: number;
		pendingGenerationReferences: number;
	} {
		let pendingSourceReferences = 0;
		let pendingGenerationReferences = 0;
		for (let index = 0; index < this.pendingImageSourceData.length; index++) {
			if (this.pendingImageSourceData[index] !== undefined) pendingSourceReferences++;
			if (this.pendingImageSourceMimeTypes[index] !== undefined) pendingSourceReferences++;
			if ((this.pendingImageTaskGenerations[index] ?? 0) !== 0) pendingGenerationReferences++;
		}
		return {
			activePending: this.activeImageConversions,
			activePendingHighWaterMark: this.activeImageConversionsHighWaterMark,
			scheduled: this.imageConversionsScheduled,
			accepted: this.imageConversionsAccepted,
			dropped: this.imageConversionsDropped,
			rejected: this.imageConversionRejections,
			convertedImages: this.convertedImages.size,
			imageComponents: this.imageComponents.length,
			imageSpacers: this.imageSpacers.length,
			sourceReferences: this.imageSourceData.length + this.imageSourceMimeTypes.length,
			pendingSourceReferences,
			pendingGenerationReferences,
		};
	}

	/** Self-rendered rows are component-owned and may be shared across frames. */
	override render(width: number): string[] {
		if (this.undispatchedLabel) return this.undispatchedLabel.render(width);
		if (this.hiddenReason) {
			return [];
		}

		if (this.selfRenderContainer && this.getRenderShell() === "self") {
			const previous = this.selfWidth === width ? this.selfRows : undefined;
			this.selfWidth = width;
			this.selfRows = undefined;
			const result = collectSelfRows(this.selfRenderContainer, width, previous, 1);
			let lines: string[];
			if (typeof result !== "number") lines = result;
			else if (!previous || result === 1) lines = [];
			else if (result === previous.length && this.imageComponents.length === 0) lines = previous;
			else lines = previous.slice(0, result);
			if (this.imageComponents.length === 0) {
				if (lines.length && (lines === previous || canKeepSelfRows(lines))) this.selfRows = lines;
				return lines;
			}
			for (let i = 0; i < this.imageComponents.length; i++) {
				const spacer = this.imageSpacers[i]!.render(width);
				for (let j = 0; j < spacer.length; j++) lines.push(spacer[j]!);
				const image = this.imageComponents[i]!.render(width);
				for (let j = 0; j < image.length; j++) lines.push(image[j]!);
			}
			return lines;
		}

		return super.render(width);
	}

	private updateDisplay(): void {
		this.selfRows = undefined;
		this.hiddenReason = undefined;
		if (this.allocationMetrics) this.allocationMetrics.updateDisplayCalls++;
		if (this.result === UNDISPATCHED_TOOL_CALL) {
			this.undispatchedLabel ??= new Text("", this.outputPad, 0);
			this.undispatchedLabel.setPaddingX(this.outputPad);
			this.undispatchedLabel.setText(theme.fg("muted", `${this.toolName} — not executed`));
			return;
		}
		this.undispatchedLabel = undefined;
		// Automatic control results belong to the model. Explicit /tasks commands
		// use the command UI and never pass through this component.
		if (this.isTaskControl && !this.resultIsError) {
			this.hiddenReason = "task";
			return;
		}
		const bgFn = this.isPartial ? toolPendingBackground : this.shellCancelled ? undefined : this.resultIsError ? toolErrorBackground : toolSuccessBackground;
		if (this.codemodeTree) {
			this.contentBox.setBgFn(!this.isPartial && this.resultIsError ? undefined : bgFn);
			this.codemodeTree.updateParent(typeof this.args === "string" ? this.args : this.args?.code, this.result, this.isPartial, this.resultIsError, this.expanded);
			if (this.codemodeTree.onlyBackgroundAdmissions) this.hiddenReason = "task";
			this.codemodeDiscovery!.setText(this.expanded && this.toolResultDiscovery ? formatToolResultDiscovery(this.toolResultDiscovery, true) : "");
			this.refreshImageTree();
			return;
		}

		let hasContent = false;
		if (this.hasRendererDefinition()) {
			const renderContainer = this.getRenderShell() === "self" ? this.selfRenderContainer! : this.contentBox;
			if (renderContainer instanceof Box) {
				renderContainer.setBgFn(bgFn);
			}
			renderContainer.children.length = 0;

			const callRenderer = this.getCallRenderer();
			const hideCall = this.toolDefinition?.collapseCallOnResult && this.result && !this.isPartial && !this.expanded;
			if (!hideCall && (!this.isCallRendererArgsOnly() || this.callRendererDirty || !this.callRendererComponent)) {
				if (this.incompleteArguments) {
					this.callRendererComponent = new Text(theme.fg("error", `${this.toolName}: arguments incomplete / not executed`), 0, 0);
				} else if (!callRenderer) {
					this.callRendererComponent = this.createCallFallback();
				} else {
					try {
						if (this.allocationMetrics) this.allocationMetrics.callRendererCalls++;
						this.callRendererComponent = callRenderer(
							this.args,
							theme,
							this.getRenderContext(this.callRendererComponent),
						);
					} catch {
						this.callRendererComponent = this.createCallFallback();
					}
				}
				this.callRendererDirty = false;
			}
			if (!hideCall && this.callRendererComponent) {
				renderContainer.addChild(this.callRendererComponent);
				hasContent = true;
			}

			if (this.result) {
				const resultRenderer = this.getResultRenderer();
				if (!resultRenderer) {
					const component = this.createResultFallback();
					if (component) {
						renderContainer.addChild(component);
						hasContent = true;
					}
				} else {
					try {
						const component = this.renderToolResult(resultRenderer, this.result);
						this.resultRendererComponent = component;
						renderContainer.addChild(component);
						hasContent = true;
					} catch {
						this.resultRendererComponent = undefined;
						const component = this.createResultFallback();
						if (component) {
							renderContainer.addChild(component);
							hasContent = true;
						}
					}
				}
			}
			if (this.toolResultDiscovery) {
				renderContainer.addChild(new Text(formatToolResultDiscovery(this.toolResultDiscovery, this.expanded), 0, 0));
				hasContent = true;
			}
		} else {
			this.contentText!.setCustomBgFn(bgFn);
			this.contentText!.setText(this.formatToolExecution());
			hasContent = true;
		}
		this.refreshImageTree();

		// Run the terminal renderer even on a foreground-to-background handoff:
		// it releases the foreground timer and progress references.
		if (this.taskView && !this.resultIsError && (this.result?.details?.backgroundCount > 0 ||
			(!this.result && this.args?.background === true) ||
			(this.taskView === "shell" && !this.isPartial && acceptedShellTaskId(this.result?.details)))) {
			this.hiddenReason = "task";
		} else if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
			this.hiddenReason = "empty";
		}
	}

	private getTextOutput(): string {
		return getRenderedTextOutput(this.result, this.showImages);
	}

	private formatToolExecution(): string {
		let text = theme.fg("toolTitle", theme.bold(this.toolName));
		if (this.argsDisplayDirty) {
			this.argsDisplayJson = this.serializeArgs(this.args) ?? "";
			this.argsSemanticJson = this.argsDisplayJson;
			this.argsDisplayDirty = false;
		}
		const content = this.argsDisplayJson;
		if (content) {
			text += `\n\n${content}`;
		}
		const output = this.getTextOutput();
		if (output) {
			text += `\n${output}`;
		}
		if (this.toolResultDiscovery) {
			text += `\n${formatToolResultDiscovery(this.toolResultDiscovery, this.expanded)}`;
		}
		return text;
	}

	private refreshImageTree(): void {
		const result = this.result;
		const capabilities = getCapabilities();
		let imageCount = 0;
		let changed =
			this.imageTreeShowImages !== this.showImages ||
			this.imageTreeWidthCells !== this.imageWidthCells ||
			this.imageTreeProtocol !== capabilities.images ||
			this.imageTreeConversionGeneration !== this.imageConversionGeneration;
		if (result) {
			if (this.allocationMetrics) this.allocationMetrics.imageScans++;
			for (let index = 0; index < result.content.length; index++) {
				const block = result.content[index];
				if (block.type !== "image" || !block.data || !block.mimeType) continue;
				if (this.imageSourceData[imageCount] !== block.data || this.imageSourceMimeTypes[imageCount] !== block.mimeType) {
					changed = true;
					this.convertedImages.delete(imageCount);
				}
				imageCount++;
			}
		}
		if (imageCount !== this.imageSourceData.length) changed = true;
		if (!changed) return;
		for (const index of this.convertedImages.keys()) {
			if (index >= imageCount) this.convertedImages.delete(index);
		}
		for (let index = imageCount; index < this.pendingImageTaskGenerations.length; index++) {
			this.cancelPendingImageConversion(index);
		}

		for (let index = 0; index < this.imageComponents.length; index++) this.removeChild(this.imageComponents[index]);
		for (let index = 0; index < this.imageSpacers.length; index++) this.removeChild(this.imageSpacers[index]);
		this.imageComponents.length = 0;
		this.imageSpacers.length = 0;
		this.imageSourceData.length = 0;
		this.imageSourceMimeTypes.length = 0;
		this.pendingImageSourceData.length = imageCount;
		this.pendingImageSourceMimeTypes.length = imageCount;
		this.pendingImageTaskGenerations.length = imageCount;
		this.imageTreeShowImages = this.showImages;
		this.imageTreeWidthCells = this.imageWidthCells;
		this.imageTreeProtocol = capabilities.images;
		this.imageTreeConversionGeneration = this.imageConversionGeneration;
		if (!result) return;

		let imageIndex = 0;
		for (let index = 0; index < result.content.length; index++) {
			const block = result.content[index];
			if (block.type !== "image" || !block.data || !block.mimeType) continue;
			this.imageSourceData.push(block.data);
			this.imageSourceMimeTypes.push(block.mimeType);
			if (capabilities.images && this.showImages) {
				const converted = this.convertedImages.get(imageIndex);
				const imageData = converted?.data ?? block.data;
				const imageMimeType = converted?.mimeType ?? block.mimeType;
				if (capabilities.images !== "kitty" || imageMimeType === "image/png") {
					const spacer = new Spacer(1);
					const imageComponent = new Image(
						imageData,
						imageMimeType,
						{ fallbackColor: toolImageFallbackColor },
						{ maxWidthCells: this.imageWidthCells, paddingX: this.outputPad },
					);
					if (this.allocationMetrics) this.allocationMetrics.componentCreations += 2;
					this.imageSpacers.push(spacer);
					this.imageComponents.push(imageComponent);
					this.addChild(spacer);
					this.addChild(imageComponent);
				}
			}
			imageIndex++;
		}
	}
}
