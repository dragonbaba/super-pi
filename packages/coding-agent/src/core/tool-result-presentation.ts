import { createHash, type Hash } from "node:crypto";
import type { AudioContent, ImageContent, Message, TextContent, ToolResultMessage } from "@super-pi/ai/compat";
import { estimateContextTokensFromParts, estimateMessageTokens, omittedAudio, type Tool } from "@super-pi/ai";
import { CONTEXT_SAFETY_TOKENS, minimumRequestOutputTokens } from "@super-pi/ai/api/simple-options";
import { estimateToolOutputTokens, estimateToolOutputTextRange, type ToolOutputTokenEstimate } from "./tool-output-budget.ts";
import { MCP_INLINE_BYTES, type McpTypedSource, verifiedMcpSource, mcpTextDigest, mcpImageDigest } from "./tool-result-source.ts";
import { ToolResultBudgetSelection } from "./tool-result-budget-selection.ts";

export const TOOL_RESULT_PRESENTATION_VERSION = 1 as const;
export const TOOL_RESULT_PRESENTATION_V2_VERSION = 2 as const;
export const TOOL_RESULT_CONTINUATION_VERSION = 1 as const;
export const TOOL_RESULT_ARTIFACT_VERSION = 1 as const;
export const TOOL_RESULT_ARTIFACT_MEDIA_TYPE = "application/vnd.super-pi.tool-result-content" as const;
// Source identity and probe index survive text projection without wrapper allocation.
export interface ToolResultImageRange { readonly start: { readonly blockIndex: number }; readonly end: { readonly blockIndex: number }; }
export type ToolResultImagePolicy = (message: Message, source?: ToolResultMessage, sourceImageIndex?: number, omittedRange?: ToolResultImageRange | null) => Message;

const MAX_PROJECTION_SHRINK_PASSES = 4;
const MAX_CONTINUATION_SHRINK_PASSES = 8;
const MAX_CONTINUATION_BLOCKS = 256;
const MAX_PROJECTION_RECORD_ENTRIES = 128;
const MAX_RETAINED_PROJECTION_CODE_UNITS = 128 * 1024 * 1024;
// Separate, short-lived explicit-change allowance; combined accounted projection
// references are at most 256 Mi units, excluding canonical Session source data.
const MAX_PROJECTED_UI_CAPTURE_CODE_UNITS = 128 * 1024 * 1024;
const MAX_TERMINAL_SEQUENCE_INTERVALS = 4096;
const CURSOR_PREFIX = "tr1.";
const ARTIFACT_PREFIX = "tra1.";
const SOURCE_IDENTITY_PREFIX = "tool-result-source-v1\0";
const NOTICE_PREFIX = "[Tool result truncated. Continue with cursor ";
const NOTICE_SUFFIX = ".]";
// The SDK continuation stays on the presentation. The model can only page reports
// through Swarm itself. In particular a continuation must never acknowledge mail.
const SWARM_NOTICE: Readonly<TextContent> = Object.freeze({
	type: "text", text: "[Swarm clipped. For reports retry read(name,offset,limit) with smaller limit. Inbox cursors only.]",
});
const READ_NOTICE_SUFFIX = ". Source lines omitted; the recorded snapshot range is not full model visibility. For edits needing omitted lines, read with offset/limit and use that read's paired snapshot and anchors. Continuation/artifact are historical, not a fresh read.]";
const READ_OMITTED_SUFFIX = ". Read output omitted: budget cannot fit complete source lines and paired snapshot metadata. This view supplies neither source lines nor snapshot anchors. Read a smaller range with offset/limit, or increase the tool-result budget. Continuation/artifact are historical, not a fresh read.]";
const READ_LAYOUT_ERROR = "Read projection requires each source-line block to be followed by paired metadata before the next read. Restore the read hook layout before retrying; the canonical result is unchanged.";
const ESCAPE_CODE = 0x1b;
const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

// Read hints follow native read/snapshot verification; projectionPrefix is an
// atomic text-layout hint. Neither grants authority: receipts and freshness remain server-owned.
export type ToolResultPresentationContent = (Readonly<TextContent> & { readonly mcpSource?: McpTypedSource; readonly mcpInput?: true; readonly readBoundary?: "lines" | "metadata"; readonly projectionPrefix?: number }) | (Readonly<ImageContent> & { readonly mcpInput?: true })
	| (Readonly<AudioContent> & { readonly mcpInput?: never });

/** Phase 5B-A behavior. V1 always exposes the complete legacy result to both consumers. */
export interface ToolResultPresentationV1 {
	readonly version: typeof TOOL_RESULT_PRESENTATION_VERSION;
	readonly modelContent: readonly ToolResultPresentationContent[];
	readonly uiContent?: readonly ToolResultPresentationContent[];
	readonly continuation?: never;
	readonly artifact?: never;
	readonly truncation?: never;
}

export interface ToolResultContinuationV1 {
	readonly version: typeof TOOL_RESULT_CONTINUATION_VERSION;
	readonly cursor: string;
}

export interface ToolResultTruncationV1 {
	readonly version: 1;
	readonly strategy: "text-head-tail";
	readonly budgetTokens: number;
	readonly originalEstimatedTokens: number;
	readonly modelEstimatedTokens: number;
	readonly originalTextCodeUnits: number;
	readonly retainedTextCodeUnits: number;
	readonly omittedTextCodeUnits: number;
	readonly headTextCodeUnits: number;
	readonly tailTextCodeUnits: number;
	readonly noticeBlockIndex: number;
	/** Phase 5B-B budgets text only. Provider image-token billing is not included. */
	readonly imageTokensIncluded: false;
}

/** Complete post-extension content remains in legacy content and `uiContent`. */
export interface ToolResultPresentationV2 {
	readonly version: typeof TOOL_RESULT_PRESENTATION_V2_VERSION;
	readonly modelContent: readonly ToolResultPresentationContent[];
	readonly uiContent: readonly ToolResultPresentationContent[];
	readonly continuation: ToolResultContinuationV1;
	/** Present on newly-created projected results; optional for pre-artifact V2 producers. */
	readonly artifact?: ToolResultArtifactV1;
	readonly truncation: ToolResultTruncationV1;
}

export type ToolResultPresentation = ToolResultPresentationV1 | ToolResultPresentationV2;

export interface ToolResultContinuationChunkV1 {
	readonly version: typeof TOOL_RESULT_CONTINUATION_VERSION;
	readonly content: readonly ToolResultPresentationContent[];
	readonly estimatedTokens: number;
	readonly nextCursor?: string;
	readonly done: boolean;
}

export interface ToolResultArtifactV1 {
	readonly version: typeof TOOL_RESULT_ARTIFACT_VERSION;
	readonly id: string;
	/** SHA-256 of the allocation-free `tool-result-source-v1` canonical identity stream. */
	readonly sha256: string;
	/** Byte length of that canonical identity stream; no serialized result copy is retained. */
	readonly bytes: number;
	readonly mediaType: typeof TOOL_RESULT_ARTIFACT_MEDIA_TYPE;
}

export interface ToolResultArtifactReadV1 {
	readonly version: typeof TOOL_RESULT_ARTIFACT_VERSION;
	readonly descriptor: ToolResultArtifactV1;
	/** The canonical content owned by the active persisted session branch; no result copy is made. */
	readonly content: readonly ToolResultPresentationContent[];
}

export type ToolResultArtifactErrorCode = "invalid-artifact" | "stale-artifact";

export class ToolResultArtifactError extends Error {
	readonly code: ToolResultArtifactErrorCode;

	constructor(code: ToolResultArtifactErrorCode, message: string) {
		super(message);
		this.name = "ToolResultArtifactError";
		this.code = code;
	}
}

export type ToolResultContinuationErrorCode = "invalid-cursor" | "stale-cursor" | "budget-too-small" | "invalid-read-layout";

export class ToolResultContinuationError extends Error {
	readonly code: ToolResultContinuationErrorCode;
	readonly minimumTokens?: number;

	constructor(code: ToolResultContinuationErrorCode, message: string, minimumTokens?: number) {
		super(message);
		this.name = "ToolResultContinuationError";
		this.code = code;
		this.minimumTokens = minimumTokens;
	}
}

export interface ToolResultPresentationCounters {
	presentationObjectsCreated: number;
	uiOuterArraysCreated: number;
	modelOuterArraysReused: number;
	presentationOuterArrayReferences: number;
	contentBlockReferencesReused: number;
	textStringReferencesReused: number;
	imageDataReferencesReused: number;
	modelProjectionCalls: number;
	modelProjectionArraysCreated: number;
	modelMessageWrappersCreated: number;
	truncatedPresentationsCreated: number;
	continuationChunksCreated: number;
	continuationCursorStringsCreated: number;
	artifactDescriptorsCreated: number;
	artifactReads: number;
	artifactRecordHits: number;
	artifactSourceLookupProbes: number;
	artifactIntegrityScans: number;
	boundedTextStringsCreated: number;
	projectionRecordHits: number;
	projectionRecordMisses: number;
	projectionRecordEntries: number;
	projectionRecordHighWaterMark: number;
	projectionRecordEvictions: number;
	fullSourceEstimatorScans: number;
	continuationSourceLookupProbes: number;
	continuationSourceRecordHits: number;
	sourceFingerprintConstructions: number;
	sourceDigestConstructions: number;
	retainedProjectionCodeUnits: number;
	postImagePolicyEstimatorScans: number;
	postImagePolicyShrinkPasses: number;
	admissionRejected: number;
	transientProjections: number;
	residentReadHits: number;
	providerReadMisses: number;
	activeContinuationRecordHits: number;
	capacityThrashPrevented: number;
	terminalBoundaryCharactersScanned: number;
	terminalBoundaryLookups: number;
	terminalSequenceIntervals: number;
	terminalIndexCapacityFallbacks: number;
	/** @internal Optional diagnostics; resident index gauges exclude transient call-owned scans. */
	terminalExactIntervalsRetained?: number;
	terminalSparseCheckpointsRetained?: number;
	terminalCheckpointCompactions?: number;
	terminalOverflowSequencesObserved?: number;
	terminalOverflowBoundaryLookups?: number;
	terminalFallbackSequencesInspected?: number;
	terminalFallbackCharactersInspected?: number;
	terminalMaximumFallbackScanDistance?: number;
	terminalNonProgressCandidatesPrevented?: number;
	terminalIndexRetainedBytes?: number;
	terminalIndexBytesHighWaterMark?: number;
	graphemeBoundaryLookups: number;
	completedDispatchPresentationScopes: number;
	releaseWithoutActiveScope: number;
	activeDispatchPresentationScopes: number;
	dispatchPresentationScopesHighWaterMark: number;
	maximumContentBlocks: number;
	maximumTextCodeUnits: number;
	maximumImageDataCodeUnits: number;
	contextualBudgetCalls: number;
	contextualContextScans: number;
	contextualTurnResults: number;
	contextualProjectionPasses: number;
	contextualBudgetFailures: number;
	contextualToolTokensConsumed: number;
	contextualContextTokensConsumed: number;
	activeContextualCoordinators: number;
	contextualCoordinatorsHighWaterMark: number;
	contextualPreparedRecords?: number;
	contextualPreparedRecordsHighWaterMark?: number;
	contextualMinimumMeasurements?: number;
	contextualChoiceCalls?: number;
	contextualChoiceStates?: number;
	contextualChoiceSteps?: number;
	contextualChoiceActivePlans?: number;
	contextualChoiceActiveBytes?: number;
	contextualChoicePeakBytes?: number;
	contextualChoiceResourceFailures?: number;
	contextualChoiceAllocatedBackingBytes?: number;
	ownerDisposeCalls: number;
}

export interface ToolResultPresentationOptions {
	enabled?: boolean;
	/** No production default exists. Projection runs only for a positive integer. */
	budgetTokens?: number;
	counters?: ToolResultPresentationCounters;
}

interface ContentPosition {
	blockIndex: number;
	textOffset: number;
}

interface CursorState {
	sourceKey: string;
	sourceDigest: string;
	startBlock: number;
	startOffset: number;
	endBlock: number;
	endOffset: number;
	contentBlocks: number;
	rawUtf8Bytes: number;
	estimatedTokens: number;
}

interface SourceScan {
	swarm: boolean;
	readGroupCount: number;
	readLinesBlock: number;
	readMetadataBlock: number;
	readPrefixTextCodeUnits: number;
	readSuffixTextCodeUnits: number;
	mcpInput: boolean;
	mcpArtifactRequired: boolean;
	estimate: ToolOutputTokenEstimate;
	digest: string;
	sha256: string;
	artifactBytes: number;
	textCodeUnits: number;
	imageDataCodeUnits: number;
	retainedCodeUnits: number;
	hasTerminalSequences: boolean;
	terminalSequenceIntervals: Uint32Array | undefined;
	terminalSequenceIntervalCount: number;
	terminalIndexCapacityFallback: boolean;
	terminalLookupBlock: number;
	terminalLookupOffset: number;
	terminalLookupNextEscape: number;
}

interface ProjectionBuild {
	artifact?: ToolResultArtifactV1;
	content: ToolResultPresentationContent[];
	noticeBlockIndex: number;
	start: ContentPosition;
	end: ContentPosition;
	headTextCodeUnits: number;
	tailTextCodeUnits: number;
	cursor: string;
	estimate: ToolOutputTokenEstimate;
	fullEstimate: ToolOutputTokenEstimate;
}

interface SourceMessageLike {
	role: "toolResult";
	toolName?: string;
	toolCallId: string;
	content: readonly ToolResultPresentationContent[];
}

export interface ToolResultProjectedUiSource {
	toolCallId: string;
	budgetTokens: number;
	projection?: ProjectionBuild;
	retainedCodeUnits: number;
}

/** Synchronous request-boundary observer; the session supplies its existing owner. */
export interface ToolResultProjectionObserver {
	recordToolResultProjection(source: ToolResultMessage, retained: readonly ToolResultPresentationContent[], canonical: readonly ToolResultPresentationContent[], transport: readonly ToolResultPresentationContent[], visible: readonly ToolResultPresentationContent[]): void;
}

interface ProjectionRecord {
	contextualNext: ProjectionRecord | undefined;
	contextualGeneration: number;
	contextualMinimumToolTokens: number;
	contextualMinimumContextTokens: number;
	contextualMinimumIsSource: boolean;
	contextualMinimumUnfiltered: boolean;
	contextualMinimumToolCalling: boolean;
	contextualFullToolTokens: number;
	contextualFullContextTokens: number;
	evidenceGeneration: number;
	toolCallId: string;
	sourceKey: string;
	sourceDigest: string;
	sourceContent: readonly ToolResultPresentationContent[];
	sourceScan: SourceScan;
	projection: ProjectionBuild | undefined;
	artifact: ToolResultArtifactV1 | undefined;
	imagePolicyProjection: ProjectionBuild | undefined;
	retainedCodeUnits: number;
	validatedMessages: WeakRef<object> | undefined;
	validatedMessageCount: number;
	validatedSourceIndex: number;
	previous: ProjectionRecord | undefined;
	next: ProjectionRecord | undefined;
}

type ProjectionRecordAdmission = "write" | "provider" | "continuation";

function matchesProjectionSource(record: ProjectionRecord | undefined, message: ToolResultMessage): record is ProjectionRecord {
	return record !== undefined && record.toolCallId === message.toolCallId && record.sourceContent === message.content &&
		record.sourceScan.swarm === (message.toolName === "swarm");
}

export function createToolResultPresentationCounters(): ToolResultPresentationCounters {
	return {
		presentationObjectsCreated: 0,
		uiOuterArraysCreated: 0,
		modelOuterArraysReused: 0,
		presentationOuterArrayReferences: 0,
		contentBlockReferencesReused: 0,
		textStringReferencesReused: 0,
		imageDataReferencesReused: 0,
		modelProjectionCalls: 0,
		modelProjectionArraysCreated: 0,
		modelMessageWrappersCreated: 0,
		truncatedPresentationsCreated: 0,
		continuationChunksCreated: 0,
		continuationCursorStringsCreated: 0,
		artifactDescriptorsCreated: 0,
		artifactReads: 0,
		artifactRecordHits: 0,
		artifactSourceLookupProbes: 0,
		artifactIntegrityScans: 0,
		boundedTextStringsCreated: 0,
		projectionRecordHits: 0,
		projectionRecordMisses: 0,
		projectionRecordEntries: 0,
		projectionRecordHighWaterMark: 0,
		projectionRecordEvictions: 0,
		fullSourceEstimatorScans: 0,
		continuationSourceLookupProbes: 0,
		continuationSourceRecordHits: 0,
		sourceFingerprintConstructions: 0,
		sourceDigestConstructions: 0,
		retainedProjectionCodeUnits: 0,
		postImagePolicyEstimatorScans: 0,
		postImagePolicyShrinkPasses: 0,
		admissionRejected: 0,
		transientProjections: 0,
		residentReadHits: 0,
		providerReadMisses: 0,
		activeContinuationRecordHits: 0,
		capacityThrashPrevented: 0,
		terminalBoundaryCharactersScanned: 0,
		terminalBoundaryLookups: 0,
		terminalSequenceIntervals: 0,
		terminalIndexCapacityFallbacks: 0,
		terminalExactIntervalsRetained: 0,
		terminalSparseCheckpointsRetained: 0,
		terminalCheckpointCompactions: 0,
		terminalOverflowSequencesObserved: 0,
		terminalOverflowBoundaryLookups: 0,
		terminalFallbackSequencesInspected: 0,
		terminalFallbackCharactersInspected: 0,
		terminalMaximumFallbackScanDistance: 0,
		terminalNonProgressCandidatesPrevented: 0,
		terminalIndexRetainedBytes: 0,
		terminalIndexBytesHighWaterMark: 0,
		graphemeBoundaryLookups: 0,
		completedDispatchPresentationScopes: 0,
		releaseWithoutActiveScope: 0,
		activeDispatchPresentationScopes: 0,
		dispatchPresentationScopesHighWaterMark: 0,
		maximumContentBlocks: 0,
		maximumTextCodeUnits: 0,
		maximumImageDataCodeUnits: 0,
		contextualBudgetCalls: 0,
		contextualContextScans: 0,
		contextualTurnResults: 0,
		contextualProjectionPasses: 0,
		contextualBudgetFailures: 0,
		contextualToolTokensConsumed: 0,
		contextualContextTokensConsumed: 0,
		activeContextualCoordinators: 0,
		contextualCoordinatorsHighWaterMark: 0,
		contextualChoiceCalls: 0,
		contextualChoiceStates: 0,
		contextualChoiceSteps: 0,
		contextualChoiceActivePlans: 0,
		contextualChoiceActiveBytes: 0,
		contextualChoicePeakBytes: 0,
		contextualChoiceResourceFailures: 0,
		contextualChoiceAllocatedBackingBytes: 0,
		ownerDisposeCalls: 0,
	};
}

function isPresentationRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function isToolResultPresentationV1(value: unknown): value is ToolResultPresentationV1 {
	try {
		if (!isPresentationRecord(value)) return false;
		return (
			value.version === TOOL_RESULT_PRESENTATION_VERSION &&
			Array.isArray(value.modelContent) &&
			(value.uiContent === undefined || (Array.isArray(value.uiContent) && value.uiContent !== value.modelContent))
		);
	} catch {
		return false;
	}
}

function isNonnegativeSafeInteger(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) > 0;
}

function isToolResultArtifactV1(value: unknown): value is ToolResultArtifactV1 {
	if (!isPresentationRecord(value)) return false;
	const parsed = typeof value.id === "string" ? parseArtifactId(value.id) : undefined;
	return (
		value.version === TOOL_RESULT_ARTIFACT_VERSION &&
		parsed !== undefined &&
		typeof value.sha256 === "string" &&
		parsed.sha256 === value.sha256 &&
		isNonnegativeSafeInteger(value.bytes) &&
		value.mediaType === TOOL_RESULT_ARTIFACT_MEDIA_TYPE
	);
}

function isToolResultPresentationV2(value: unknown): value is ToolResultPresentationV2 {
	try {
		if (!isPresentationRecord(value)) return false;
		if (
			value.version !== TOOL_RESULT_PRESENTATION_V2_VERSION ||
			!Array.isArray(value.modelContent) ||
			!Array.isArray(value.uiContent) ||
			value.uiContent === value.modelContent ||
			!isPresentationRecord(value.continuation) ||
			(value.artifact !== undefined && !isToolResultArtifactV1(value.artifact)) ||
			!isPresentationRecord(value.truncation)
		) return false;
		const cursor = value.continuation.cursor;
		const artifact = value.artifact;
		const truncation = value.truncation;
		const cursorState = typeof cursor === "string" ? parseCursor(cursor) : undefined;
		const artifactState = artifact ? parseArtifactId(artifact.id) : undefined;
		if (
			value.continuation.version === TOOL_RESULT_CONTINUATION_VERSION &&
			typeof cursor === "string" &&
			cursor.startsWith(CURSOR_PREFIX) &&
			cursorState !== undefined &&
			(artifact === undefined || (
				artifactState !== undefined &&
				artifactState.sourceKey === cursorState.sourceKey &&
				artifact.sha256.startsWith(cursorState.sourceDigest)
			)) &&
			truncation.version === 1 &&
			truncation.strategy === "text-head-tail" &&
			isPositiveSafeInteger(truncation.budgetTokens) &&
			isNonnegativeSafeInteger(truncation.originalEstimatedTokens) &&
			isNonnegativeSafeInteger(truncation.modelEstimatedTokens) &&
			isNonnegativeSafeInteger(truncation.originalTextCodeUnits) &&
			isNonnegativeSafeInteger(truncation.retainedTextCodeUnits) &&
			isNonnegativeSafeInteger(truncation.omittedTextCodeUnits) &&
			isNonnegativeSafeInteger(truncation.headTextCodeUnits) &&
			isNonnegativeSafeInteger(truncation.tailTextCodeUnits) &&
			isNonnegativeSafeInteger(truncation.noticeBlockIndex) &&
			truncation.noticeBlockIndex < value.modelContent.length &&
			truncation.imageTokensIncluded === false
		) {
			const notice = value.modelContent[truncation.noticeBlockIndex];
			const uiContent = value.uiContent as readonly ToolResultPresentationContent[];
			return (
				truncation.modelEstimatedTokens <= truncation.budgetTokens &&
				cursorState.estimatedTokens === truncation.originalEstimatedTokens &&
				cursorState.contentBlocks === uiContent.length &&
				cursorState.startBlock <= uiContent.length &&
				cursorState.endBlock <= uiContent.length &&
				isValidPosition(uiContent, { blockIndex: cursorState.startBlock, textOffset: cursorState.startOffset }) &&
				isValidPosition(uiContent, { blockIndex: cursorState.endBlock, textOffset: cursorState.endOffset }) &&
				truncation.retainedTextCodeUnits === truncation.headTextCodeUnits + truncation.tailTextCodeUnits &&
				truncation.originalTextCodeUnits >= truncation.retainedTextCodeUnits &&
				truncation.omittedTextCodeUnits === truncation.originalTextCodeUnits - truncation.retainedTextCodeUnits &&
				notice?.type === "text" &&
				(notice.text === SWARM_NOTICE.text || notice.text === NOTICE_PREFIX + cursor + NOTICE_SUFFIX ||
					notice.text === NOTICE_PREFIX + cursor + READ_NOTICE_SUFFIX || notice.text === NOTICE_PREFIX + cursor + READ_OMITTED_SUFFIX)
			);
		}
		return false;
	} catch {
		return false;
	}
}

export function getToolResultModelContent(
	presentation: unknown,
	legacyContent: readonly ToolResultPresentationContent[],
): readonly ToolResultPresentationContent[] {
	return isToolResultPresentationV1(presentation) || isToolResultPresentationV2(presentation)
		? presentation.modelContent
		: legacyContent;
}

export function getToolResultUiContent(
	presentation: unknown,
	legacyContent: readonly ToolResultPresentationContent[],
): readonly ToolResultPresentationContent[] {
	return isToolResultPresentationV1(presentation) || isToolResultPresentationV2(presentation)
		? (presentation.uiContent ?? presentation.modelContent)
		: legacyContent;
}

function countTextCodeUnits(content: readonly ToolResultPresentationContent[]): number {
	let total = 0;
	for (let index = 0; index < content.length; index++) {
		const block = content[index]!;
		if (block.type === "text") total += block.text.length;
	}
	return total;
}

function terminalSequenceEnd(
	text: string,
	start: number,
	counters?: ToolResultPresentationCounters,
): number {
	if (counters) counters.terminalBoundaryCharactersScanned++;
	if (text.charCodeAt(start) !== ESCAPE_CODE) return start + 1;
	if (start + 1 >= text.length) return text.length;
	if (counters) counters.terminalBoundaryCharactersScanned++;
	const kind = text.charCodeAt(start + 1);
	if (kind === 0x5b) {
		for (let index = start + 2; index < text.length; index++) {
			if (counters) counters.terminalBoundaryCharactersScanned++;
			const code = text.charCodeAt(index);
			if (code >= 0x40 && code <= 0x7e) return index + 1;
		}
		return text.length;
	}
	if (kind === 0x5d || kind === 0x5f || kind === 0x50 || kind === 0x5e) {
		for (let index = start + 2; index < text.length; index++) {
			if (counters) counters.terminalBoundaryCharactersScanned++;
			const code = text.charCodeAt(index);
			if (kind === 0x5d && code === 0x07) return index + 1;
			if (code === ESCAPE_CODE && text.charCodeAt(index + 1) === 0x5c) return index + 2;
		}
		return text.length;
	}
	return Math.min(text.length, start + 2);
}

function containingTerminalSequenceStart(
	text: string,
	requested: number,
	counters: ToolResultPresentationCounters,
): number {
	counters.terminalBoundaryLookups++;
	let index = 0;
	while (index < requested) {
		counters.terminalBoundaryCharactersScanned++;
		if (text.charCodeAt(index) !== ESCAPE_CODE) {
			index++;
			continue;
		}
		const end = terminalSequenceEnd(text, index, counters);
		if (requested > index && requested < end) return index;
		index = Math.max(index + 1, end);
	}
	return -1;
}

function safeTerminalPrefixOffset(text: string, requested: number, counters: ToolResultPresentationCounters): number {
	const start = containingTerminalSequenceStart(text, requested, counters);
	return start < 0 ? requested : start;
}

function safeTerminalSuffixOffset(text: string, requested: number, counters: ToolResultPresentationCounters): number {
	const start = containingTerminalSequenceStart(text, requested, counters);
	return start < 0 ? requested : terminalSequenceEnd(text, start, counters);
}

function indexedTerminalBoundaryOffset(
	sourceScan: SourceScan,
	blockIndex: number,
	requested: number,
	text: string,
	prefix: boolean,
	counters: ToolResultPresentationCounters,
): number {
	if (!sourceScan.hasTerminalSequences) return requested;
	counters.terminalBoundaryLookups++;
	const intervals = sourceScan.terminalSequenceIntervals;
	if (!intervals || sourceScan.terminalSequenceIntervalCount === 0) return requested;
	let low = 0;
	let high = sourceScan.terminalSequenceIntervalCount;
	while (low < high) {
		const middle = (low + high) >>> 1;
		const intervalOffset = middle * 3;
		const intervalBlock = intervals[intervalOffset]!;
		const intervalStart = intervals[intervalOffset + 1]!;
		if (intervalBlock < blockIndex || (intervalBlock === blockIndex && intervalStart < requested)) low = middle + 1;
		else high = middle;
	}
	let scanStart = 0;
	if (low > 0) {
		const intervalOffset = (low - 1) * 3;
		if (intervals[intervalOffset] === blockIndex) {
			const start = intervals[intervalOffset + 1]!;
			const end = intervals[intervalOffset + 2]!;
			if (requested > start && requested < end) return prefix ? start : end;
			scanStart = end;
		}
	}
	if (!sourceScan.terminalIndexCapacityFallback) return requested;
	counters.terminalOverflowBoundaryLookups = (counters.terminalOverflowBoundaryLookups ?? 0) + 1;
	// A recent lookup boundary is safe only in this block and before the request.
	// This primitive checkpoint makes sequential reads traverse each gap once.
	const usePrevious = sourceScan.terminalLookupBlock === blockIndex &&
		sourceScan.terminalLookupOffset >= scanStart && sourceScan.terminalLookupOffset <= requested;
	if (usePrevious) {
		scanStart = Math.max(scanStart, sourceScan.terminalLookupOffset);
	}
	const from = scanStart;
	let scannedEnd = requested;
	let boundary = requested;
	let escape = usePrevious ? sourceScan.terminalLookupNextEscape : text.indexOf("\u001b", scanStart);
	while (escape >= 0 && escape < requested) {
		const end = terminalSequenceEnd(text, escape);
		counters.terminalFallbackSequencesInspected = (counters.terminalFallbackSequencesInspected ?? 0) + 1;
		if (end > requested) {
			boundary = prefix ? escape : end;
			scannedEnd = end;
			break;
		}
		escape = text.indexOf("\u001b", end);
	}
	sourceScan.terminalLookupBlock = blockIndex;
	sourceScan.terminalLookupOffset = boundary;
	sourceScan.terminalLookupNextEscape = boundary === scannedEnd && boundary > requested
		? text.indexOf("\u001b", boundary) : escape;
	const distance = scannedEnd - from;
	counters.terminalFallbackCharactersInspected = (counters.terminalFallbackCharactersInspected ?? 0) + distance;
	counters.terminalMaximumFallbackScanDistance = Math.max(counters.terminalMaximumFallbackScanDistance ?? 0, distance);
	return boundary;
}

function safeIndexedPrefixOffset(
	text: string,
	requested: number,
	blockIndex: number,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): number {
	let offset = Math.max(0, Math.min(requested, text.length));
	if (offset === 0 || offset === text.length) return offset;
	offset = indexedTerminalBoundaryOffset(sourceScan, blockIndex, offset, text, true, counters);
	if (offset === 0 || offset === text.length) return offset;
	const previous = text.charCodeAt(offset - 1);
	const next = text.charCodeAt(offset);
	if (previous <= 0x7f && next <= 0x7f && !(previous === 0x0d && next === 0x0a)) return offset;
	counters.graphemeBoundaryLookups++;
	const segment = GRAPHEME_SEGMENTER.segment(text).containing(offset);
	return segment && segment.index < offset ? segment.index : offset;
}

function safeIndexedSuffixOffset(
	text: string,
	requested: number,
	blockIndex: number,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): number {
	let offset = Math.max(0, Math.min(requested, text.length));
	if (offset === 0 || offset === text.length) return offset;
	offset = indexedTerminalBoundaryOffset(sourceScan, blockIndex, offset, text, false, counters);
	if (offset === 0 || offset === text.length) return offset;
	const previous = text.charCodeAt(offset - 1);
	const next = text.charCodeAt(offset);
	if (previous <= 0x7f && next <= 0x7f && !(previous === 0x0d && next === 0x0a)) return offset;
	counters.graphemeBoundaryLookups++;
	const segment = GRAPHEME_SEGMENTER.segment(text).containing(offset);
	return segment && segment.index < offset ? segment.index + segment.segment.length : offset;
}

function locateHeadEnd(
	content: readonly ToolResultPresentationContent[],
	textCodeUnits: number,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): ContentPosition {
	let remaining = textCodeUnits;
	for (let index = 0; index < content.length; index++) {
		const block = content[index]!;
		if (block.type !== "text") continue;
		if (remaining < block.text.length) return { blockIndex: index, textOffset: readPrefixOffset(block, safeIndexedPrefixOffset(block.text, remaining, index, sourceScan, counters), index, sourceScan, counters) };
		remaining -= block.text.length;
		if (remaining === 0) return { blockIndex: index + 1, textOffset: 0 };
	}
	return { blockIndex: content.length, textOffset: 0 };
}

function locateTailStart(
	content: readonly ToolResultPresentationContent[],
	textCodeUnits: number,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): ContentPosition {
	let remaining = textCodeUnits;
	for (let index = content.length - 1; index >= 0; index--) {
		const block = content[index]!;
		if (block.type !== "text") continue;
		if (remaining < block.text.length) {
			return { blockIndex: index, textOffset: readSuffixOffset(block, safeIndexedSuffixOffset(block.text, block.text.length - remaining, index, sourceScan, counters), index, sourceScan, counters) };
		}
		remaining -= block.text.length;
		if (remaining === 0) return { blockIndex: index, textOffset: 0 };
	}
	return { blockIndex: 0, textOffset: 0 };
}

function comparePositions(left: ContentPosition, right: ContentPosition): number {
	if (left.blockIndex !== right.blockIndex) return left.blockIndex - right.blockIndex;
	return left.textOffset - right.textOffset;
}

function readPrefixOffset(block: Readonly<TextContent> & { readonly readBoundary?: "lines" | "metadata" }, offset: number, index: number, scan: SourceScan, counters: ToolResultPresentationCounters): number {
	if (!block.readBoundary || offset === block.text.length || offset === 0) return offset;
	if (block.readBoundary === "metadata") return 0;
	// A multiline terminal sequence can span a line boundary. Move monotonically
	// until both the complete-line and existing terminal/grapheme contracts hold.
	while (offset > 0) {
		const line = block.text.lastIndexOf("\n", offset - 1) + 1;
		const safe = safeIndexedPrefixOffset(block.text, line, index, scan, counters);
		if (safe === line) return line;
		offset = safe;
	}
	return 0;
}
function readSuffixOffset(block: Readonly<TextContent> & { readonly readBoundary?: "lines" | "metadata" }, offset: number, index: number, scan: SourceScan, counters: ToolResultPresentationCounters): number {
	if (!block.readBoundary || offset === 0 || offset === block.text.length) return offset;
	if (block.readBoundary === "metadata") return block.text.length;
	while (offset < block.text.length) {
		const newline = block.text.charCodeAt(offset - 1) === 10 ? offset - 1 : block.text.indexOf("\n", offset);
		const line = newline < 0 ? block.text.length : newline + 1;
		const safe = safeIndexedSuffixOffset(block.text, line, index, scan, counters);
		if (safe === line) return line;
		offset = safe;
	}
	return block.text.length;
}

function appendIdentityHash(value: string, state: number, multiplier: number): number {
	let result = state;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		result = Math.imul(result ^ code, multiplier);
	}
	return result >>> 0;
}

function fixedHex(value: number): string {
	return (value >>> 0).toString(16).padStart(8, "0");
}

function createSourceKey(sessionId: string, toolCallId: string, counters: ToolResultPresentationCounters): string {
	counters.sourceFingerprintConstructions++;
	let first = appendIdentityHash(sessionId, 0x811c9dc5, 0x01000193);
	let second = appendIdentityHash(sessionId, 0x9747b28c, 0x5bd1e995);
	first = Math.imul(first ^ 0, 0x01000193) >>> 0;
	second = Math.imul(second ^ 0, 0x5bd1e995) >>> 0;
	first = appendIdentityHash(toolCallId, first, 0x01000193);
	second = appendIdentityHash(toolCallId, second, 0x5bd1e995);
	return fixedHex(first) + fixedHex(second);
}

/** Layout hint only; it grants no authority and is bounded by source text. */
function projectionPrefixLength(block: ToolResultPresentationContent | undefined): number {
	if (block?.type !== "text") return 0;
	const length = block.projectionPrefix;
	return typeof length === "number" && Number.isSafeInteger(length) && length > 0 && length <= block.text.length ? length : 0;
}

/** A complete final recovery notice can serve as the atomic tail instead. */
function projectionSuffixLength(content: readonly ToolResultPresentationContent[]): number {
	if (projectionPrefixLength(content[0])) return 0;
	const last = content[content.length - 1];
	return last?.type === "text" && projectionPrefixLength(last) === last.text.length ? last.text.length : 0;
}

function appendSourceIdentityBlock(
	digest: Hash,
	block: ToolResultPresentationContent,
	artifactBytes: number,
): number {
	if (block.type === "text") {
		const prefix = projectionPrefixLength(block);
		if (prefix) {
			const length = prefix.toString(36);
			digest.update("p").update(length).update(":");
			artifactBytes += length.length + 2;
		}
		if (block.readBoundary) {
			digest.update("r").update(block.readBoundary).update(":");
			artifactBytes += block.readBoundary.length + 2;
		}
		if (block.mcpInput && !block.mcpSource) {
			const sourceDigest = mcpTextDigest(block);
			const length = block.text.length.toString(36);
			digest.update("mt").update(length).update(":").update(sourceDigest);
			return artifactBytes + 3 + length.length + sourceDigest.length;
		}
		if (block.mcpSource) {
			const source = verifiedMcpSource(block.mcpSource);
			digest.update("m").update(source.kind).update(":").update(source.digest);
			const length = block.text.length.toString(36);
			digest.update(length).update(":").update(block.text, "utf16le");
			return artifactBytes + 3 + source.kind.length + source.digest.length + length.length + block.text.length * 2;
		}
		const textLength = block.text.length.toString(36);
		digest.update("t").update(textLength).update(":").update(block.text, "utf16le");
		return artifactBytes + 1 + textLength.length + 1 + block.text.length * 2;
	}
	if (block.type === "audio") {
		const source = block.source ?? "";
		const header = `a${block.mimeType}:${block.durationSeconds}:${block.startSeconds ?? 0}:${source.length}:${block.data.length}:`;
		digest.update(header).update(source, "utf16le").update(block.data);
		return artifactBytes + Buffer.byteLength(header) + source.length * 2 + Buffer.byteLength(block.data);
	}
	const mimeLength = block.mimeType.length.toString(36);
	const dataLength = block.data.length.toString(36);
	if (block.mcpInput) {
		const sourceDigest = mcpImageDigest(block);
		digest.update("mi").update(dataLength).update(":").update(sourceDigest);
		return artifactBytes + 3 + dataLength.length + sourceDigest.length;
	}
	digest.update("i").update(mimeLength).update(":").update(block.mimeType);
	digest.update(dataLength).update(":").update(block.data);
	return artifactBytes + 1 + mimeLength.length + 1 + Buffer.byteLength(block.mimeType) +
		dataLength.length + 1 + Buffer.byteLength(block.data);
}

function validateArtifactIdentity(
	content: readonly ToolResultPresentationContent[],
	expectedSha256: string,
	expectedBytes: number,
	counters: ToolResultPresentationCounters,
): boolean {
	counters.artifactIntegrityScans++;
	const digest = createHash("sha256");
	digest.update(SOURCE_IDENTITY_PREFIX);
	let artifactBytes = Buffer.byteLength(SOURCE_IDENTITY_PREFIX);
	try {
		for (let index = 0; index < content.length; index++) {
			artifactBytes = appendSourceIdentityBlock(digest, content[index]!, artifactBytes);
		}
	} catch {
		return false;
	}
	return artifactBytes === expectedBytes && digest.digest("hex") === expectedSha256;
}

function scanSource(
	content: readonly ToolResultPresentationContent[],
	counters: ToolResultPresentationCounters,
	swarm: boolean,
): SourceScan {
	counters.fullSourceEstimatorScans++;
	const estimate = estimateToolOutputTokens(content);
	const digest = createHash("sha256");
	digest.update(SOURCE_IDENTITY_PREFIX);
	let artifactBytes = Buffer.byteLength(SOURCE_IDENTITY_PREFIX);
	let textCodeUnits = 0;
	let imageDataCodeUnits = 0;
	let retainedCodeUnits = 0;
	let mcpInput = false;
	let readLinesBlock = -1;
	let readMetadataBlock = -1;
	let readGroupCount = 0;
	let readPending = false;
	let readPrefixTextCodeUnits = 0;
	let readSuffixTextCodeUnits = 0;
	let mcpArtifactRequired = false;
	let hasTerminalSequences = false;
	let terminalSequenceIntervals: Uint32Array | undefined;
	let terminalSequenceIntervalCount = 0;
	let terminalIndexCapacityFallback = false;
	let terminalSequenceCount = 0;
	let terminalSamplingStride = 1;
	for (let index = 0; index < content.length; index++) {
		const block = content[index]!;
		artifactBytes = appendSourceIdentityBlock(digest, block, artifactBytes);
		if (block.mcpInput) mcpInput = true;
		if (block.type === "text") {
			if (block.readBoundary === "lines") {
				if (readPending) throw new ToolResultContinuationError("invalid-read-layout", READ_LAYOUT_ERROR);
				readPending = true;
				if (readLinesBlock < 0) { readLinesBlock = index; readPrefixTextCodeUnits = textCodeUnits; }
			}
			else if (readLinesBlock >= 0) readSuffixTextCodeUnits += block.text.length;
			if (block.readBoundary === "metadata") {
				if (!readPending) throw new ToolResultContinuationError("invalid-read-layout", READ_LAYOUT_ERROR);
				readPending = false;
				readGroupCount++;
				if (readMetadataBlock < 0) readMetadataBlock = index;
			}
			if (block.mcpInput || block.mcpSource) mcpInput = true;
			if (block.mcpSource) {
				retainedCodeUnits += verifiedMcpSource(block.mcpSource).codeUnits;
				if (block.mcpSource.requiresRecovery || block.mcpSource.kind !== "structured") mcpArtifactRequired = true;
			}
			textCodeUnits += block.text.length;
			retainedCodeUnits += block.text.length;
			counters.terminalBoundaryCharactersScanned += block.text.length;
			let terminalOffset = block.text.indexOf("\u001b");
			if (terminalOffset >= 0) {
				hasTerminalSequences = true;
				while (terminalOffset < block.text.length) {
					const terminalEnd = terminalSequenceEnd(block.text, terminalOffset);
					if (terminalSequenceCount >= MAX_TERMINAL_SEQUENCE_INTERVALS) {
						counters.terminalOverflowSequencesObserved = (counters.terminalOverflowSequencesObserved ?? 0) + 1;
					}
					if (terminalSequenceCount % terminalSamplingStride === 0) {
						terminalSequenceIntervals ??= new Uint32Array(MAX_TERMINAL_SEQUENCE_INTERVALS * 3);
						if (terminalSequenceIntervalCount === MAX_TERMINAL_SEQUENCE_INTERVALS) {
							// Keep every second interval, in place. Stored starts and ends
							// remain exact safe checkpoints; only coverage becomes sparse.
							for (let entry = 0; entry < MAX_TERMINAL_SEQUENCE_INTERVALS / 2; entry++) {
								const source = entry * 6;
								const target = entry * 3;
								terminalSequenceIntervals[target] = terminalSequenceIntervals[source]!;
								terminalSequenceIntervals[target + 1] = terminalSequenceIntervals[source + 1]!;
								terminalSequenceIntervals[target + 2] = terminalSequenceIntervals[source + 2]!;
							}
							terminalSequenceIntervalCount /= 2;
							terminalSamplingStride *= 2;
							if (!terminalIndexCapacityFallback) counters.terminalIndexCapacityFallbacks++;
							terminalIndexCapacityFallback = true;
							counters.terminalCheckpointCompactions = (counters.terminalCheckpointCompactions ?? 0) + 1;
						}
						const intervalOffset = terminalSequenceIntervalCount * 3;
						terminalSequenceIntervals[intervalOffset] = index;
						terminalSequenceIntervals[intervalOffset + 1] = terminalOffset;
						terminalSequenceIntervals[intervalOffset + 2] = terminalEnd;
						terminalSequenceIntervalCount++;
						counters.terminalSequenceIntervals++;
					}
					terminalSequenceCount++;
					terminalOffset = block.text.indexOf("\u001b", Math.max(terminalOffset + 1, terminalEnd));
					if (terminalOffset < 0) break;
				}
			}
		} else {
			if (block.type === "image") imageDataCodeUnits += block.data.length;
			retainedCodeUnits += block.data.length + block.mimeType.length;
			if (block.type === "audio") retainedCodeUnits += block.source?.length ?? 0;
		}
	}
	if (readPending) throw new ToolResultContinuationError("invalid-read-layout", READ_LAYOUT_ERROR);
	counters.sourceDigestConstructions++;
	const sha256 = digest.digest("hex");
	return {
		swarm,
		mcpInput,
		readGroupCount,
		readLinesBlock,
		readMetadataBlock,
		readPrefixTextCodeUnits,
		readSuffixTextCodeUnits,
		mcpArtifactRequired,
		estimate,
		digest: sha256.substring(0, 24),
		sha256,
		artifactBytes,
		textCodeUnits,
		imageDataCodeUnits,
		retainedCodeUnits,
		hasTerminalSequences,
		terminalSequenceIntervals,
		terminalSequenceIntervalCount,
		terminalIndexCapacityFallback,
		terminalLookupBlock: -1,
		terminalLookupOffset: 0,
		terminalLookupNextEscape: -1,
	};
}

function createCursor(
	sourceKey: string,
	sourceDigest: string,
	start: ContentPosition,
	end: ContentPosition,
	contentBlocks: number,
	rawUtf8Bytes: number,
	estimatedTokens: number,
	counters: ToolResultPresentationCounters,
): string {
	counters.continuationCursorStringsCreated++;
	return `${CURSOR_PREFIX}${sourceKey}.${sourceDigest}.${start.blockIndex.toString(36)}.${start.textOffset.toString(36)}.${end.blockIndex.toString(36)}.${end.textOffset.toString(36)}.${contentBlocks.toString(36)}.${rawUtf8Bytes.toString(36)}.${estimatedTokens.toString(36)}`;
}

function appendPrefix(
	result: ToolResultPresentationContent[],
	content: readonly ToolResultPresentationContent[],
	end: ContentPosition,
	counters: ToolResultPresentationCounters,
): void {
	for (let index = 0; index < end.blockIndex && index < content.length; index++) result.push(content[index]!);
	if (end.blockIndex >= content.length || end.textOffset <= 0) return;
	const block = content[end.blockIndex];
	if (!block || block.type !== "text") return;
	result.push({ type: "text", text: block.text.substring(0, end.textOffset) });
	counters.boundedTextStringsCreated++;
}

function appendSuffix(
	result: ToolResultPresentationContent[],
	content: readonly ToolResultPresentationContent[],
	start: ContentPosition,
	counters: ToolResultPresentationCounters,
): void {
	let index = start.blockIndex;
	if (index < content.length && start.textOffset > 0) {
		const block = content[index];
		if (block?.type === "text" && start.textOffset < block.text.length) {
			result.push({ type: "text", text: block.text.substring(start.textOffset) });
			counters.boundedTextStringsCreated++;
		}
		index++;
	}
	for (; index < content.length; index++) result.push(content[index]!);
}

function buildProjection(
	content: readonly ToolResultPresentationContent[],
	headTextCodeUnits: number,
	tailTextCodeUnits: number,
	sourceKey: string,
	sourceDigest: string,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
	preservePrefix = true,
): ProjectionBuild {
	if (preservePrefix) {
		headTextCodeUnits = Math.max(headTextCodeUnits, projectionPrefixLength(content[0]));
		tailTextCodeUnits = Math.max(tailTextCodeUnits, projectionSuffixLength(content));
	}
	const start = locateHeadEnd(content, headTextCodeUnits, sourceScan, counters);
	const end = locateTailStart(content, tailTextCodeUnits, sourceScan, counters);
	if (comparePositions(start, end) > 0) { end.blockIndex = start.blockIndex; end.textOffset = start.textOffset; }
	if (sourceScan.readGroupCount > 1) alignReadGroupOmission(content, start, end);
	const actualHeadTextCodeUnits = textCodeUnitsBetween(
		content,
		{ blockIndex: 0, textOffset: 0 },
		start,
	);
	const actualTailTextCodeUnits = textCodeUnitsBetween(
		content,
		end,
		{ blockIndex: content.length, textOffset: 0 },
	);
	const cursor = createCursor(
		sourceKey,
		sourceDigest,
		start,
		end,
		content.length,
		sourceScan.estimate.rawUtf8Bytes,
		sourceScan.estimate.estimatedTokens,
		counters,
	);
	const projected: ToolResultPresentationContent[] = [];
	appendPrefix(projected, content, start, counters);
	const noticeBlockIndex = projected.length;
	projected.push(sourceScan.swarm ? SWARM_NOTICE :
		{ type: "text", text: NOTICE_PREFIX + cursor + (sourceScan.readLinesBlock >= 0 ? READ_NOTICE_SUFFIX : NOTICE_SUFFIX) });
	appendSuffix(projected, content, end, counters);
	counters.modelProjectionArraysCreated++;
	return {
		content: projected,
		noticeBlockIndex,
		start,
		end,
		headTextCodeUnits: actualHeadTextCodeUnits,
		tailTextCodeUnits: actualTailTextCodeUnits,
		cursor,
		estimate: estimateToolOutputTokens(projected),
		fullEstimate: sourceScan.estimate,
	};
}

/** Expand the existing omission interval, never split a read from its metadata.
 * Single-read projection still retains whole rows plus its complete suffix.
 * Multiple reads reuse canonical blocks; no per-group index or strings are kept.
 */
function alignReadGroupOmission(content: readonly ToolResultPresentationContent[], start: ContentPosition, end: ContentPosition): void {
	let lines = -1;
	for (let index = 0; index < content.length; index++) {
		const block = content[index]!;
		if (block.type !== "text") continue;
		if (block.readBoundary === "lines") lines = index;
		else if (block.readBoundary === "metadata") {
			if (start.blockIndex >= lines && start.blockIndex <= index) { start.blockIndex = lines; start.textOffset = 0; }
			if ((end.blockIndex > lines && end.blockIndex <= index) || (end.blockIndex === lines && end.textOffset > 0)) {
				end.blockIndex = index + 1; end.textOffset = 0;
			}
			lines = -1;
		}
	}
}

function buildFullOmissionProjection(
	content: readonly ToolResultPresentationContent[],
	sourceKey: string,
	sourceDigest: string,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): ProjectionBuild {
	const start = { blockIndex: 0, textOffset: 0 };
	const end = { blockIndex: content.length, textOffset: 0 };
	const cursor = createCursor(
		sourceKey,
		sourceDigest,
		start,
		end,
		content.length,
		sourceScan.estimate.rawUtf8Bytes,
		sourceScan.estimate.estimatedTokens,
		counters,
	);
	const projected: ToolResultPresentationContent[] = [sourceScan.swarm ? SWARM_NOTICE : {
		type: "text",
		text: NOTICE_PREFIX + cursor + (sourceScan.readLinesBlock >= 0 ? READ_OMITTED_SUFFIX : NOTICE_SUFFIX),
	}];
	counters.modelProjectionArraysCreated++;
	return {
		content: projected,
		noticeBlockIndex: 0,
		start,
		end,
		headTextCodeUnits: 0,
		tailTextCodeUnits: 0,
		cursor,
		estimate: estimateToolOutputTokens(projected),
		fullEstimate: sourceScan.estimate,
	};
}

function projectLegacyContent(
	content: readonly ToolResultPresentationContent[],
	budgetTokens: number,
	sourceKey: string,
	sourceDigest: string,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): ProjectionBuild | undefined {
	counters.modelProjectionCalls++;
	const fullEstimate = sourceScan.estimate;
	if (fullEstimate.estimatedTokens <= budgetTokens) return undefined;
	const totalTextCodeUnits = sourceScan.textCodeUnits;
	if (totalTextCodeUnits === 0) {
		const build = buildFullOmissionProjection(content, sourceKey, sourceDigest, sourceScan, counters);
		if (build.estimate.estimatedTokens > budgetTokens) {
			throw new ToolResultContinuationError("budget-too-small", `Tool-result budget ${budgetTokens} cannot contain the fixed continuation notice.`, build.estimate.estimatedTokens);
		}
		return build;
	}
	let retainedTextCodeUnits = Math.floor((totalTextCodeUnits * Math.max(1, budgetTokens - 48)) / Math.max(1, fullEstimate.estimatedTokens));
	retainedTextCodeUnits = Math.max(0, Math.min(retainedTextCodeUnits, totalTextCodeUnits - 1));
	let build: ProjectionBuild | undefined;
	// Evaluate the initial view plus every bounded reduction. Otherwise the last
	// computed, affordable candidate is discarded in favor of full omission.
	for (let pass = 0; pass <= MAX_PROJECTION_SHRINK_PASSES; pass++) {
		// Keep the suffix at its actual position, including tool annotations on
		// either side of the metadata. Character counts are from the existing scan.
		const tailTextCodeUnits = sourceScan.readGroupCount === 1 ? sourceScan.readSuffixTextCodeUnits : Math.floor(retainedTextCodeUnits / 2);
		const headTextCodeUnits = Math.max(0, retainedTextCodeUnits - tailTextCodeUnits);
		build = buildProjection(content, headTextCodeUnits, tailTextCodeUnits, sourceKey, sourceDigest, sourceScan, counters);
		if (build.estimate.estimatedTokens <= budgetTokens && comparePositions(build.start, build.end) < 0) {
			return requireReadProjection(content, sourceScan, build, budgetTokens, sourceKey, sourceDigest, counters);
		}
		if (retainedTextCodeUnits === 0 || pass === MAX_PROJECTION_SHRINK_PASSES) break;
		const next = Math.floor((retainedTextCodeUnits * Math.max(1, budgetTokens - 2)) / build.estimate.estimatedTokens);
		retainedTextCodeUnits = Math.max(0, Math.min(retainedTextCodeUnits - 1, next));
	}
	if (projectionPrefixLength(content[0]) || projectionSuffixLength(content)) {
		// Spend the available budget on the complete reference before retaining a
		// tail. If even prefix + cursor cannot fit, omit it atomically for recovery.
		build = buildProjection(content, 0, 0, sourceKey, sourceDigest, sourceScan, counters);
		if (build.estimate.estimatedTokens <= budgetTokens && comparePositions(build.start, build.end) < 0) {
			return requireReadProjection(content, sourceScan, build, budgetTokens, sourceKey, sourceDigest, counters);
		}
		build = buildProjection(content, 0, 0, sourceKey, sourceDigest, sourceScan, counters, false);
	} else if (!build || build.headTextCodeUnits !== 0 || build.tailTextCodeUnits !== 0) {
		build = buildProjection(content, 0, 0, sourceKey, sourceDigest, sourceScan, counters);
	}
	if (build.estimate.estimatedTokens > budgetTokens) {
		if (sourceScan.readLinesBlock >= 0) return requireReadProjection(content, sourceScan, build, budgetTokens, sourceKey, sourceDigest, counters);
		throw new ToolResultContinuationError("budget-too-small", `Tool-result budget ${budgetTokens} cannot contain the fixed continuation notice.`, build.estimate.estimatedTokens);
	}
	return requireReadProjection(content, sourceScan, build, budgetTokens, sourceKey, sourceDigest, counters);
}

function requireReadProjection(content: readonly ToolResultPresentationContent[], scan: SourceScan, build: ProjectionBuild, budget: number, sourceKey: string, sourceDigest: string, counters: ToolResultPresentationCounters): ProjectionBuild {
	if (scan.readGroupCount !== 1) {
		if (build.estimate.estimatedTokens <= budget) return build;
		const omitted = buildFullOmissionProjection(content, sourceKey, sourceDigest, scan, counters);
		if (omitted.estimate.estimatedTokens <= budget) return omitted;
		throw new ToolResultContinuationError("budget-too-small", `Tool-result budget ${budget} cannot contain the fixed continuation notice.`, omitted.estimate.estimatedTokens);
	}
	const lines = content[scan.readLinesBlock];
	const metadata = content[scan.readMetadataBlock];
	if (lines?.type !== "text" || metadata?.type !== "text" || scan.readMetadataBlock <= scan.readLinesBlock) {
		throw new ToolResultContinuationError("invalid-read-layout", READ_LAYOUT_ERROR);
	}
	// Boundary rounding changes model visibility, never the receipt range.
	const hasLines = build.start.blockIndex > scan.readLinesBlock || (build.start.blockIndex === scan.readLinesBlock && build.start.textOffset > 0);
	const hasSuffix = build.end.blockIndex === scan.readLinesBlock + 1 && build.end.textOffset === 0;
	if (hasLines && hasSuffix && build.estimate.estimatedTokens <= budget) return build;
	// Density estimates can round away an affordable first line. Test the exact
	// prefix + whole first row + complete suffix, regardless of metadata position.
	const newline = lines.text.indexOf("\n");
	const minimum = buildProjection(content, scan.readPrefixTextCodeUnits + (newline < 0 ? lines.text.length : newline + 1), scan.readSuffixTextCodeUnits, sourceKey, sourceDigest, scan, counters);
	if (minimum.estimate.estimatedTokens <= budget && (minimum.start.blockIndex > scan.readLinesBlock || (minimum.start.blockIndex === scan.readLinesBlock && minimum.start.textOffset > 0))) return minimum;
	// Reuse the existing full-omission cursor/artifact mechanism. A historical
	// oversized row must not prevent a later targeted read from reaching the model.
	const omitted = buildFullOmissionProjection(content, sourceKey, sourceDigest, scan, counters);
	if (omitted.estimate.estimatedTokens <= budget) return omitted;
	throw new ToolResultContinuationError("budget-too-small", `Read budget ${budget} cannot retain complete source lines with paired metadata, or even the read recovery notice. Read a smaller target range with offset/limit when capacity permits; increase the tool-result budget before retrying this request.`, omitted.estimate.estimatedTokens);
}

/** MCP-only input policy delegates token projection to the unchanged G2 path. */
function projectContent(
	content: readonly ToolResultPresentationContent[], budgetTokens: number,
	sourceKey: string, sourceDigest: string, sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): ProjectionBuild | undefined {
	const projection = projectLegacyContent(content, budgetTokens, sourceKey, sourceDigest, sourceScan, counters);
	if (!sourceScan.mcpInput) return projection;
	const candidate = projection?.content ?? content;
	let bytes = 0;
	for (const block of candidate) if (block.type === "text") bytes += Buffer.byteLength(block.text);
	if (!sourceScan.mcpArtifactRequired && bytes <= MCP_INLINE_BYTES) {
		if (projection) projection.content = stripMcpSources(projection.content) as ToolResultPresentationContent[];
		return projection;
	}
	const omission = buildFullOmissionProjection(content, sourceKey, sourceDigest, sourceScan, counters);
	omission.artifact = createArtifactDescriptor(sourceKey, sourceScan, counters);
	omission.content.push({ type: "text", text: `[MCP content retained in local session artifact ${omission.artifact.id}.]` });
	omission.estimate = estimateToolOutputTokens(omission.content);
	if (omission.estimate.estimatedTokens > budgetTokens || omission.estimate.rawUtf8Bytes > MCP_INLINE_BYTES) {
		throw new ToolResultContinuationError("budget-too-small", "Configured budget cannot contain the MCP recovery notice.", omission.estimate.estimatedTokens);
	}
	return omission;
}

function requiresV2Projection(estimatedTokens: number, budgetTokens: number, mcpArtifactRequired: boolean, mcpInput: boolean, rawUtf8Bytes: number): boolean {
	return estimatedTokens > budgetTokens || mcpArtifactRequired || mcpInput && rawUtf8Bytes > MCP_INLINE_BYTES;
}

/** Source references belong to canonical/UI/artifact content, never model input. */
function stripMcpSources(content: readonly ToolResultPresentationContent[]): readonly ToolResultPresentationContent[] {
	let output: ToolResultPresentationContent[] | undefined;
	for (let index = 0; index < content.length; index++) {
		const block = content[index]!;
		if (block.mcpInput || (block.type === "text" && (block.mcpSource || block.readBoundary))) {
			if (!output) {
				output = new Array<ToolResultPresentationContent>(content.length);
				for (let previous = 0; previous < index; previous++) output[previous] = content[previous]!;
			}
			output[index] = block.type === "text" ? { type: "text", text: block.text } : { type: "image", data: block.data, mimeType: block.mimeType };
		} else if (output) output[index] = block;
	}
	return output ?? content;
}

function parseBase36(value: string, start: number, end: number): number {
	if (start >= end) return -1;
	let result = 0;
	for (let index = start; index < end; index++) {
		const code = value.charCodeAt(index);
		let digit = -1;
		if (code >= 48 && code <= 57) digit = code - 48;
		else if (code >= 97 && code <= 122) digit = code - 87;
		if (digit < 0 || digit >= 36) return -1;
		result = result * 36 + digit;
		if (!Number.isSafeInteger(result)) return -1;
	}
	return result;
}

function isLowerHex(value: string, start: number, end: number, expectedLength: number): boolean {
	if (end - start !== expectedLength) return false;
	for (let index = start; index < end; index++) {
		const code = value.charCodeAt(index);
		if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
	}
	return true;
}

function parseArtifactId(id: string): { sourceKey: string; sha256: string } | undefined {
	if (!id.startsWith(ARTIFACT_PREFIX)) return undefined;
	const sourceKeyStart = ARTIFACT_PREFIX.length;
	const sourceKeyEnd = id.indexOf(".", sourceKeyStart);
	if (sourceKeyEnd < 0 || !isLowerHex(id, sourceKeyStart, sourceKeyEnd, 16)) return undefined;
	const sha256Start = sourceKeyEnd + 1;
	if (!isLowerHex(id, sha256Start, id.length, 64)) return undefined;
	return {
		sourceKey: id.substring(sourceKeyStart, sourceKeyEnd),
		sha256: id.substring(sha256Start),
	};
}

function parseCursor(cursor: string): CursorState | undefined {
	if (!cursor.startsWith(CURSOR_PREFIX)) return undefined;
	let start = CURSOR_PREFIX.length;
	let end = cursor.indexOf(".", start);
	if (end < 0 || !isLowerHex(cursor, start, end, 16)) return undefined;
	const sourceKey = cursor.substring(start, end);
	start = end + 1;
	end = cursor.indexOf(".", start);
	if (end < 0 || !isLowerHex(cursor, start, end, 24)) return undefined;
	const sourceDigest = cursor.substring(start, end);
	const values = new Array<number>(7);
	for (let field = 0; field < values.length; field++) {
		start = end + 1;
		end = field === values.length - 1 ? cursor.length : cursor.indexOf(".", start);
		if (end < 0) return undefined;
		const parsed = parseBase36(cursor, start, end);
		if (parsed < 0) return undefined;
		values[field] = parsed;
	}
	if (end !== cursor.length) return undefined;
	return {
		sourceKey,
		sourceDigest,
		startBlock: values[0]!,
		startOffset: values[1]!,
		endBlock: values[2]!,
		endOffset: values[3]!,
		contentBlocks: values[4]!,
		rawUtf8Bytes: values[5]!,
		estimatedTokens: values[6]!,
	};
}

function isSourceMessageLike(value: unknown): value is SourceMessageLike {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<SourceMessageLike>;
	return candidate.role === "toolResult" && typeof candidate.toolCallId === "string" && Array.isArray(candidate.content);
}

function isValidPosition(content: readonly ToolResultPresentationContent[], position: ContentPosition): boolean {
	if (position.blockIndex < 0 || position.blockIndex > content.length || position.textOffset < 0) return false;
	if (position.blockIndex === content.length) return position.textOffset === 0;
	if (position.textOffset === 0) return true;
	const block = content[position.blockIndex];
	return block?.type === "text" && position.textOffset <= block.text.length;
}

function textCodeUnitsBetween(content: readonly ToolResultPresentationContent[], start: ContentPosition, end: ContentPosition): number {
	let total = 0;
	for (let index = start.blockIndex; index <= end.blockIndex && index < content.length; index++) {
		const block = content[index]!;
		if (block.type !== "text") continue;
		const from = index === start.blockIndex ? start.textOffset : 0;
		const to = index === end.blockIndex ? end.textOffset : block.text.length;
		if (to > from) total += to - from;
	}
	return total;
}

function advancePosition(
	content: readonly ToolResultPresentationContent[],
	start: ContentPosition,
	end: ContentPosition,
	requestedTextCodeUnits: number,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): ContentPosition {
	let remaining = Math.max(1, requestedTextCodeUnits);
	let blocks = 0;
	let index = start.blockIndex;
	let offset = start.textOffset;
	while (index < content.length && (index < end.blockIndex || (index === end.blockIndex && offset < end.textOffset))) {
		if (blocks >= MAX_CONTINUATION_BLOCKS) return { blockIndex: index, textOffset: offset };
		const block = content[index]!;
		if (block.type !== "text") {
			index++;
			offset = 0;
			blocks++;
			continue;
		}
		const limit = index === end.blockIndex ? end.textOffset : block.text.length;
		const available = Math.max(0, limit - offset);
		if (remaining < available) {
			const requestedOffset = offset + remaining;
			let safeOffset = readPrefixOffset(block, safeIndexedPrefixOffset(block.text, requestedOffset, index, sourceScan, counters), index, sourceScan, counters);
			if (safeOffset <= offset) {
				counters.terminalNonProgressCandidatesPrevented = (counters.terminalNonProgressCandidatesPrevented ?? 0) + 1;
				safeOffset = Math.min(limit, readSuffixOffset(block, safeIndexedSuffixOffset(block.text, requestedOffset, index, sourceScan, counters), index, sourceScan, counters));
			}
			return {
				blockIndex: index,
				textOffset: safeOffset,
			};
		}
		remaining -= available;
		if (index === end.blockIndex) return { blockIndex: end.blockIndex, textOffset: end.textOffset };
		index++;
		offset = 0;
		blocks++;
		if (remaining === 0) return { blockIndex: index, textOffset: 0 };
	}
	return { blockIndex: end.blockIndex, textOffset: end.textOffset };
}

function appendRegion(
	result: ToolResultPresentationContent[],
	content: readonly ToolResultPresentationContent[],
	start: ContentPosition,
	end: ContentPosition,
	counters: ToolResultPresentationCounters,
): void {
	for (let index = start.blockIndex; index <= end.blockIndex && index < content.length; index++) {
		const block = content[index]!;
		if (block.type !== "text") {
			if (index < end.blockIndex || end.textOffset > 0) result.push(block);
			continue;
		}
		const from = index === start.blockIndex ? start.textOffset : 0;
		const to = index === end.blockIndex ? end.textOffset : block.text.length;
		if (to <= from) continue;
		if (from === 0 && to === block.text.length) result.push(block);
		else {
			result.push({ type: "text", text: block.text.substring(from, to) });
			counters.boundedTextStringsCreated++;
		}
	}
}

function samePosition(left: ContentPosition, right: ContentPosition): boolean {
	return left.blockIndex === right.blockIndex && left.textOffset === right.textOffset;
}

function createArtifactDescriptor(
	sourceKey: string,
	sourceScan: SourceScan,
	counters: ToolResultPresentationCounters,
): ToolResultArtifactV1 {
	counters.artifactDescriptorsCreated++;
	return {
		version: TOOL_RESULT_ARTIFACT_VERSION,
		id: `${ARTIFACT_PREFIX}${sourceKey}.${sourceScan.sha256}`,
		sha256: sourceScan.sha256,
		bytes: sourceScan.artifactBytes,
		mediaType: TOOL_RESULT_ARTIFACT_MEDIA_TYPE,
	};
}

function artifactRetainedCodeUnits(artifact: ToolResultArtifactV1): number {
	return artifact.id.length + artifact.sha256.length + artifact.mediaType.length;
}

export class ToolResultPresentationOwner {
	private evidenceGeneration = 0;
	private contextualGeneration = 0;
	private accepting = true;
	private readonly budgetTokens: number | undefined;
	private readonly sessionId: string;
	private readonly projectionRecords: Map<string, ProjectionRecord> | undefined;
	private projectionRecordHead: ProjectionRecord | undefined;
	private projectionRecordTail: ProjectionRecord | undefined;
	readonly counters: ToolResultPresentationCounters;

	constructor(options: ToolResultPresentationOptions, sessionId = "") {
		this.counters = options.counters ?? createToolResultPresentationCounters();
		this.sessionId = sessionId;
		if (options.budgetTokens !== undefined) {
			if (!Number.isSafeInteger(options.budgetTokens) || options.budgetTokens <= 0) {
				throw new TypeError("toolResultPresentation.budgetTokens must be a positive safe integer");
			}
			this.budgetTokens = options.budgetTokens;
			this.projectionRecords = new Map<string, ProjectionRecord>();
		}
	}

	/** @internal MCP input seam; never creates a second budget or recovery owner. */
	get mcpInputConfigured(): boolean { return this.accepting && this.budgetTokens !== undefined && this.sessionId.length > 0; }

	admitMcpInput(content: readonly ToolResultPresentationContent[], toolCallId: string): void {
		if (!this.mcpInputConfigured) throw new ToolResultContinuationError("budget-too-small", "MCP recovery requires configured tool-result presentation and token budget.", 1);
		this.getOrCreateProjectionRecord(content, toolCallId);
	}

	/** @internal Discard provisional MCP admission before a mutable result hook. */
	releaseMcpInputAdmission(toolCallId: string): void {
		const record = this.projectionRecords?.get(toolCallId);
		if (record) this.removeProjectionRecord(record, false);
	}

	private removeProjectionRecord(record: ProjectionRecord, eviction: boolean): void {
		const records = this.projectionRecords;
		if (!records || records.get(record.toolCallId) !== record) return;
		record.previous ? record.previous.next = record.next : this.projectionRecordHead = record.next;
		record.next ? record.next.previous = record.previous : this.projectionRecordTail = record.previous;
		record.previous = undefined;
		record.next = undefined;
		record.validatedMessages = undefined;
		record.validatedMessageCount = 0;
		record.validatedSourceIndex = -1;
		records.delete(record.toolCallId);
		this.accountTerminalIndex(record.sourceScan, -1);
		this.counters.projectionRecordEntries--;
		this.counters.retainedProjectionCodeUnits -= record.retainedCodeUnits;
		if (eviction) this.counters.projectionRecordEvictions++;
	}

	private insertProjectionRecord(record: ProjectionRecord, allowEviction: boolean): boolean {
		const records = this.projectionRecords;
		if (!records || record.retainedCodeUnits > MAX_RETAINED_PROJECTION_CODE_UNITS) return false;
		if (
			!allowEviction &&
			(records.size >= MAX_PROJECTION_RECORD_ENTRIES ||
				this.counters.retainedProjectionCodeUnits + record.retainedCodeUnits > MAX_RETAINED_PROJECTION_CODE_UNITS)
		) return false;
		while (
			this.projectionRecordHead &&
			(records.size >= MAX_PROJECTION_RECORD_ENTRIES ||
				this.counters.retainedProjectionCodeUnits + record.retainedCodeUnits > MAX_RETAINED_PROJECTION_CODE_UNITS)
		) this.removeProjectionRecord(this.projectionRecordHead, true);
		record.previous = this.projectionRecordTail;
		if (this.projectionRecordTail) this.projectionRecordTail.next = record;
		else this.projectionRecordHead = record;
		this.projectionRecordTail = record;
		records.set(record.toolCallId, record);
		this.accountTerminalIndex(record.sourceScan, 1);
		this.counters.projectionRecordEntries++;
		this.counters.projectionRecordHighWaterMark = Math.max(
			this.counters.projectionRecordHighWaterMark,
			this.counters.projectionRecordEntries,
		);
		this.counters.retainedProjectionCodeUnits += record.retainedCodeUnits;
		return true;
	}

	private accountTerminalIndex(scan: SourceScan, direction: number): void {
		const bytes = scan.terminalSequenceIntervals?.byteLength ?? 0;
		this.counters.terminalIndexRetainedBytes = (this.counters.terminalIndexRetainedBytes ?? 0) + bytes * direction;
		this.counters.terminalIndexBytesHighWaterMark = Math.max(
			this.counters.terminalIndexBytesHighWaterMark ?? 0, this.counters.terminalIndexRetainedBytes,
		);
		if (scan.terminalIndexCapacityFallback) {
			this.counters.terminalSparseCheckpointsRetained = (this.counters.terminalSparseCheckpointsRetained ?? 0) + scan.terminalSequenceIntervalCount * direction;
		} else {
			this.counters.terminalExactIntervalsRetained = (this.counters.terminalExactIntervalsRetained ?? 0) + scan.terminalSequenceIntervalCount * direction;
		}
	}

	private ensureRecordProjection(record: ProjectionRecord, issueArtifact: boolean): void {
		let addedRetainedCodeUnits = 0;
		if (
			record.projection === undefined &&
			requiresV2Projection(record.sourceScan.estimate.estimatedTokens, this.budgetTokens!, record.sourceScan.mcpArtifactRequired,
				record.sourceScan.mcpInput, record.sourceScan.estimate.rawUtf8Bytes)
		) {
			const projection = projectContent(
				record.sourceContent,
				this.budgetTokens!,
				record.sourceKey,
				record.sourceDigest,
				record.sourceScan,
				this.counters,
			);
			if (projection) {
				record.projection = projection;
				addedRetainedCodeUnits += countTextCodeUnits(projection.content);
			}
		}
		if (issueArtifact && record.projection && !record.artifact && this.sessionId.length > 0) {
			record.artifact = record.projection.artifact ?? createArtifactDescriptor(record.sourceKey, record.sourceScan, this.counters);
			addedRetainedCodeUnits += artifactRetainedCodeUnits(record.artifact);
		}
		if (addedRetainedCodeUnits === 0) return;
		const isResident = this.projectionRecords?.get(record.toolCallId) === record;
		const validatedMessages = record.validatedMessages;
		const validatedMessageCount = record.validatedMessageCount;
		const validatedSourceIndex = record.validatedSourceIndex;
		if (isResident) this.removeProjectionRecord(record, false);
		record.retainedCodeUnits += addedRetainedCodeUnits;
		if (isResident) {
			record.validatedMessages = validatedMessages;
			record.validatedMessageCount = validatedMessageCount;
			record.validatedSourceIndex = validatedSourceIndex;
			this.insertProjectionRecord(record, true);
		}
	}

	private createArtifactResolutionRecord(
		content: readonly ToolResultPresentationContent[],
		toolCallId: string,
		toolName?: string,
	): ProjectionRecord {
		this.counters.projectionRecordMisses++;
		const sourceScan = scanSource(content, this.counters, toolName === "swarm");
		const sourceKey = createSourceKey(this.sessionId, toolCallId, this.counters);
		return {
			contextualNext: undefined,
			contextualGeneration: 0,
			contextualMinimumToolTokens: 0,
			contextualMinimumContextTokens: 0,
			contextualMinimumIsSource: false,
			contextualMinimumUnfiltered: false,
			contextualMinimumToolCalling: true,
			contextualFullToolTokens: 0,
			contextualFullContextTokens: 0,
			evidenceGeneration: ++this.evidenceGeneration,
			toolCallId,
			sourceKey,
			sourceDigest: sourceScan.digest,
			sourceContent: content,
			sourceScan,
			projection: undefined,
			artifact: undefined,
			imagePolicyProjection: undefined,
			retainedCodeUnits: sourceScan.retainedCodeUnits,
			validatedMessages: undefined,
			validatedMessageCount: 0,
			validatedSourceIndex: -1,
			previous: undefined,
			next: undefined,
		};
	}

	private getOrCreateProjectionRecord(
		content: readonly ToolResultPresentationContent[],
		toolCallId: string,
		admission: ProjectionRecordAdmission = "write",
		toolName?: string,
	): ProjectionRecord {
		const records = this.projectionRecords;
		const existing = records?.get(toolCallId);
		const swarm = toolName === "swarm";
		if (existing?.sourceContent === content && existing.sourceScan.swarm === swarm) {
			const staleArtifactOnlyRecord =
				existing.projection === undefined &&
				existing.artifact !== undefined &&
				!validateArtifactIdentity(
					existing.sourceContent,
					existing.sourceScan.sha256,
					existing.sourceScan.artifactBytes,
					this.counters,
				);
			if (staleArtifactOnlyRecord) {
				this.removeProjectionRecord(existing, true);
			} else {
				this.ensureRecordProjection(existing, admission === "write");
				this.counters.projectionRecordHits++;
				return existing;
			}
		}
		const sourceScan = scanSource(content, this.counters, swarm);
		if (
			existing &&
			admission === "provider" &&
			existing.sourceScan.swarm === swarm &&
			existing.sourceScan.sha256 === sourceScan.sha256 &&
			existing.sourceContent.length === content.length &&
			existing.sourceScan.estimate.rawUtf8Bytes === sourceScan.estimate.rawUtf8Bytes &&
			existing.sourceScan.estimate.estimatedTokens === sourceScan.estimate.estimatedTokens
		) {
			this.ensureRecordProjection(existing, false);
			this.counters.projectionRecordHits++;
			return existing;
		}
		this.counters.projectionRecordMisses++;
		const sourceKey = createSourceKey(this.sessionId, toolCallId, this.counters);
		const projection = projectContent(
			content,
			this.budgetTokens!,
			sourceKey,
			sourceScan.digest,
			sourceScan,
			this.counters,
		);
		const artifact = projection && admission === "write" && this.sessionId.length > 0
			? projection.artifact ?? createArtifactDescriptor(sourceKey, sourceScan, this.counters)
			: undefined;
		let retainedCodeUnits = sourceScan.retainedCodeUnits;
		if (projection) retainedCodeUnits += countTextCodeUnits(projection.content);
		if (artifact) retainedCodeUnits += artifactRetainedCodeUnits(artifact);
		const record: ProjectionRecord = {
			contextualNext: undefined,
			contextualGeneration: 0,
			contextualMinimumToolTokens: 0,
			contextualMinimumContextTokens: 0,
			contextualMinimumIsSource: false,
			contextualMinimumUnfiltered: false,
			contextualMinimumToolCalling: true,
			contextualFullToolTokens: 0,
			contextualFullContextTokens: 0,
			evidenceGeneration: ++this.evidenceGeneration,
			toolCallId,
			sourceKey,
			sourceDigest: sourceScan.digest,
			sourceContent: content,
			sourceScan,
			projection,
			artifact,
			imagePolicyProjection: undefined,
			retainedCodeUnits,
			validatedMessages: undefined,
			validatedMessageCount: 0,
			validatedSourceIndex: -1,
			previous: undefined,
			next: undefined,
		};
		if (admission === "provider") {
			const capacityWouldEvict = !!records && (
				records.size >= MAX_PROJECTION_RECORD_ENTRIES ||
				this.counters.retainedProjectionCodeUnits + record.retainedCodeUnits > MAX_RETAINED_PROJECTION_CODE_UNITS
			);
			this.counters.admissionRejected++;
			this.counters.transientProjections++;
			if (capacityWouldEvict) this.counters.capacityThrashPrevented++;
			return record;
		}
		if (admission === "continuation") return record;
		if (existing) this.removeProjectionRecord(existing, true);
		this.insertProjectionRecord(record, true);
		return record;
	}

	private bindValidatedContinuationRecord(record: ProjectionRecord): void {
		const records = this.projectionRecords;
		if (!records || records.get(record.toolCallId) === record) return;
		if (record.retainedCodeUnits > MAX_RETAINED_PROJECTION_CODE_UNITS) return;
		const existing = records.get(record.toolCallId);
		if (existing) this.removeProjectionRecord(existing, true);
		this.insertProjectionRecord(record, true);
	}

	private findProjectionRecord(sourceKey: string, sourceDigest: string): ProjectionRecord | undefined {
		let record = this.projectionRecordHead;
		while (record) {
			if (record.sourceKey === sourceKey && record.sourceDigest === sourceDigest) return record;
			record = record.next;
		}
		return undefined;
	}

	private findArtifactRecord(sourceKey: string, sha256: string): ProjectionRecord | undefined {
		let matched: ProjectionRecord | undefined;
		let record = this.projectionRecordHead;
		while (record) {
			if (record.sourceKey === sourceKey && record.sourceScan.sha256 === sha256) {
				if (matched) {
					throw new ToolResultArtifactError("stale-artifact", "Tool-result artifact identity is ambiguous.");
				}
				matched = record;
			}
			record = record.next;
		}
		return matched;
	}

	private validateContinuationRecord(
		record: ProjectionRecord,
		messages: readonly unknown[],
	): ProjectionRecord {
		if (record.validatedMessages?.deref() === messages) {
			const source = messages[record.validatedSourceIndex];
			if (!isSourceMessageLike(source) || source.toolCallId !== record.toolCallId || source.content !== record.sourceContent) {
				throw new ToolResultContinuationError("stale-cursor", "Continuation source identity changed or moved.");
			}
			if (messages.length === record.validatedMessageCount) return record;
			if (messages.length > record.validatedMessageCount) {
				for (let index = record.validatedMessageCount; index < messages.length; index++) {
					this.counters.continuationSourceLookupProbes++;
					const candidate = messages[index];
					if (isSourceMessageLike(candidate) && candidate.toolCallId === record.toolCallId) {
						throw new ToolResultContinuationError("stale-cursor", "Continuation source identity is duplicated.");
					}
				}
				record.validatedMessageCount = messages.length;
				return record;
			}
		}
		let found = false;
		let sourceIndex = -1;
		for (let index = 0; index < messages.length; index++) {
			this.counters.continuationSourceLookupProbes++;
			const candidate = messages[index];
			if (!isSourceMessageLike(candidate) || candidate.toolCallId !== record.toolCallId) continue;
			if (candidate.content !== record.sourceContent || found) {
				throw new ToolResultContinuationError("stale-cursor", "Continuation source identity changed or is ambiguous.");
			}
			found = true;
			sourceIndex = index;
		}
		if (!found) throw new ToolResultContinuationError("stale-cursor", "Continuation source is not on the active branch.");
		record.validatedMessages = new WeakRef(messages as object);
		record.validatedMessageCount = messages.length;
		record.validatedSourceIndex = sourceIndex;
		return record;
	}

	private resolveContinuationRecord(state: CursorState, messages: readonly unknown[]): ProjectionRecord {
		const cached = this.findProjectionRecord(state.sourceKey, state.sourceDigest);
		if (cached) {
			this.counters.continuationSourceRecordHits++;
			this.counters.activeContinuationRecordHits++;
			return this.validateContinuationRecord(cached, messages);
		}
		let resolved: ProjectionRecord | undefined;
		let resolvedIndex = -1;
		let matchedSourceIdentity = false;
		for (let index = 0; index < messages.length; index++) {
			this.counters.continuationSourceLookupProbes++;
			const candidate = messages[index];
			if (!isSourceMessageLike(candidate)) continue;
			if (createSourceKey(this.sessionId, candidate.toolCallId, this.counters) !== state.sourceKey) continue;
			if (matchedSourceIdentity) {
				throw new ToolResultContinuationError("stale-cursor", "Continuation cursor is ambiguous.");
			}
			matchedSourceIdentity = true;
			const record = this.getOrCreateProjectionRecord(candidate.content, candidate.toolCallId, "continuation", candidate.toolName);
			if (record.sourceDigest !== state.sourceDigest) continue;
			resolved = record;
			resolvedIndex = index;
		}
		if (!resolved) throw new ToolResultContinuationError("stale-cursor", "Continuation source is not on the active branch.");
		resolved.validatedMessages = new WeakRef(messages as object);
		resolved.validatedMessageCount = messages.length;
		resolved.validatedSourceIndex = resolvedIndex;
		return resolved;
	}

	private validateArtifactRecord(record: ProjectionRecord, messages: readonly unknown[]): ProjectionRecord {
		try {
			const validated = this.validateContinuationRecord(record, messages);
			if (!validateArtifactIdentity(
				validated.sourceContent,
				validated.sourceScan.sha256,
				validated.sourceScan.artifactBytes,
				this.counters,
			)) {
				throw new ToolResultArtifactError("stale-artifact", "Tool-result artifact content no longer matches its digest.");
			}
			return validated;
		} catch (error) {
			if (error instanceof ToolResultArtifactError) throw error;
			if (error instanceof ToolResultContinuationError) {
				throw new ToolResultArtifactError("stale-artifact", "Tool-result artifact source is no longer uniquely active.");
			}
			throw error;
		}
	}

	private resolveArtifactRecord(
		state: { sourceKey: string; sha256: string },
		messages: readonly unknown[],
	): ProjectionRecord {
		const cached = this.findArtifactRecord(state.sourceKey, state.sha256);
		if (cached) {
			this.counters.artifactRecordHits++;
			return this.validateArtifactRecord(cached, messages);
		}
		let resolved: ProjectionRecord | undefined;
		let resolvedIndex = -1;
		let matchedSourceIdentity = false;
		for (let index = 0; index < messages.length; index++) {
			this.counters.artifactSourceLookupProbes++;
			const candidate = messages[index];
			if (!isSourceMessageLike(candidate)) continue;
			if (createSourceKey(this.sessionId, candidate.toolCallId, this.counters) !== state.sourceKey) continue;
			if (matchedSourceIdentity) {
				throw new ToolResultArtifactError("stale-artifact", "Tool-result artifact identity is ambiguous.");
			}
			matchedSourceIdentity = true;
			const record = this.createArtifactResolutionRecord(candidate.content, candidate.toolCallId, candidate.toolName);
			if (record.sourceScan.sha256 !== state.sha256) continue;
			resolved = record;
			resolvedIndex = index;
		}
		if (!resolved) {
			throw new ToolResultArtifactError("stale-artifact", "Tool-result artifact source is not on the active branch.");
		}
		resolved.validatedMessages = new WeakRef(messages as object);
		resolved.validatedMessageCount = messages.length;
		resolved.validatedSourceIndex = resolvedIndex;
		return resolved;
	}

	private ensureArtifactDescriptor(record: ProjectionRecord): ToolResultArtifactV1 {
		if (record.artifact) return record.artifact;
		const artifact = createArtifactDescriptor(record.sourceKey, record.sourceScan, this.counters);
		const retainedCodeUnits = artifactRetainedCodeUnits(artifact);
		const isResident = this.projectionRecords?.get(record.toolCallId) === record;
		if (
			isResident &&
			this.counters.retainedProjectionCodeUnits + retainedCodeUnits > MAX_RETAINED_PROJECTION_CODE_UNITS
		) {
			this.removeProjectionRecord(record, true);
		} else if (isResident) {
			this.counters.retainedProjectionCodeUnits += retainedCodeUnits;
		}
		record.artifact = artifact;
		record.retainedCodeUnits += retainedCodeUnits;
		return artifact;
	}

	clearProjectionRecords(): void {
		const records = this.projectionRecords;
		if (!records || records.size === 0) return;
		let record = this.projectionRecordHead;
		while (record) {
			const next = record.next;
			this.accountTerminalIndex(record.sourceScan, -1);
			record.previous = undefined;
			record.next = undefined;
			record.validatedMessages = undefined;
			record.validatedMessageCount = 0;
			record.validatedSourceIndex = -1;
			record = next;
		}
		records.clear();
		this.projectionRecordHead = undefined;
		this.projectionRecordTail = undefined;
		this.counters.projectionRecordEntries = 0;
		this.counters.retainedProjectionCodeUnits = 0;
	}

	/**
	 * Move one exact resident record to the eviction tail without changing its
	 * identity, validation state, retained accounting, or admission semantics.
	 *
	 * @internal UI rebuild ordering only. This is not a general cache-hit policy.
	 */
	touchExactResidentProjectionRecord(
		content: readonly ToolResultPresentationContent[],
		toolCallId: string,
	): boolean {
		if (!this.accepting) return false;
		const record = this.projectionRecords?.get(toolCallId);
		if (!record || record.sourceContent !== content) return false;
		if (record === this.projectionRecordTail) return true;
		const previous = record.previous;
		const next = record.next;
		if (previous) previous.next = next;
		else this.projectionRecordHead = next;
		if (next) next.previous = previous;
		record.previous = this.projectionRecordTail;
		record.next = undefined;
		this.projectionRecordTail!.next = record;
		this.projectionRecordTail = record;
		return true;
	}

	/**
	 * Classify one UI rebuild candidate without admitting, touching, or retaining
	 * a projection record.
	 *
	 * @internal UI candidate inspection only. This is not a provider read or a
	 * general cache policy.
	 */
	inspectToolResultPresentationForUiCandidate(
		content: unknown,
		toolCallId: string,
		projectedBudgetTokens?: number,
	): "v1" | "v2" | undefined {
		const budgetTokens = this.budgetTokens;
		if (!this.accepting || budgetTokens === undefined) return undefined;
		try {
			if (!Array.isArray(content)) return undefined;
			for (let index = 0; index < content.length; index++) {
				const block = content[index];
				if (typeof block !== "object" || block === null) return undefined;
				if (block.type === "text") {
					if (typeof block.text !== "string") return undefined;
				} else if (block.type === "image" || block.type === "audio") {
					if (typeof block.data !== "string" || typeof block.mimeType !== "string") return undefined;
				} else {
					return undefined;
				}
			}
			const sourceContent = content as readonly ToolResultPresentationContent[];
			if (projectedBudgetTokens !== undefined && Number.isSafeInteger(projectedBudgetTokens) && projectedBudgetTokens > 0 && projectedBudgetTokens <= budgetTokens) return "v2";
			const resident = this.projectionRecords?.get(toolCallId);
			let estimate, mcpInput = false, mcpArtifactRequired = false;
			if (resident?.sourceContent === sourceContent) {
				estimate = resident.sourceScan.estimate; mcpInput = resident.sourceScan.mcpInput; mcpArtifactRequired = resident.sourceScan.mcpArtifactRequired;
			} else {
				estimate = estimateToolOutputTokens(sourceContent);
				for (const block of sourceContent) {
					if (block.mcpInput) mcpInput = true;
					if (block.type === "text" && block.mcpSource) {
						verifiedMcpSource(block.mcpSource); mcpInput = true;
						if (block.mcpSource.requiresRecovery || block.mcpSource.kind !== "structured") mcpArtifactRequired = true;
					}
				}
			}
			return requiresV2Projection(estimate.estimatedTokens, budgetTokens, mcpArtifactRequired, mcpInput, estimate.rawUtf8Bytes) ? "v2" : "v1";
		} catch {
			return undefined;
		}
	}

	create(legacyContent: readonly ToolResultPresentationContent[]): ToolResultPresentationV1 | undefined;
	create(legacyContent: readonly ToolResultPresentationContent[], toolCallId: string, projectedSource?: ToolResultProjectedUiSource, toolName?: string): ToolResultPresentation | undefined;
	create(legacyContent: readonly ToolResultPresentationContent[], toolCallId?: string, projectedSource?: ToolResultProjectedUiSource, toolName?: string): ToolResultPresentation | undefined {
		if (!this.accepting) return undefined;
		const projectedBudgetTokens = projectedSource?.budgetTokens;
		if (projectedSource && (projectedSource.toolCallId !== toolCallId || !projectedSource.projection || !Number.isSafeInteger(projectedBudgetTokens) || projectedBudgetTokens! <= 0 || this.budgetTokens === undefined || projectedBudgetTokens! > this.budgetTokens)) throw new RangeError("Invalid projected UI source");
		const uiContent = new Array<ToolResultPresentationContent>(legacyContent.length);
		let textCodeUnits = 0;
		let imageDataCodeUnits = 0;
		for (let index = 0; index < legacyContent.length; index++) {
			const block = legacyContent[index]!;
			uiContent[index] = block.type === "audio" ? omittedAudio(block, "audio playback unavailable in this view") : block;
			if (block.type === "text") {
				this.counters.textStringReferencesReused++;
				textCodeUnits += block.text.length;
			} else if (block.type === "image") {
				this.counters.imageDataReferencesReused++;
				imageDataCodeUnits += block.data.length;
			}
		}
		let presentation: ToolResultPresentation;
		if (this.budgetTokens !== undefined) {
			if (!toolCallId) throw new TypeError("A toolCallId is required for budgeted tool-result presentation");
			const record = this.getOrCreateProjectionRecord(legacyContent, toolCallId, "write", toolName);
			const budgetTokens = projectedBudgetTokens ?? this.budgetTokens;
			const projection = projectedSource?.projection ?? record.projection;
			if (projection && projectedBudgetTokens !== undefined) this.ensureArtifactDescriptor(record);
			if (projection) {
				const artifact = record.artifact;
				const originalTextCodeUnits = record.sourceScan.textCodeUnits;
				const retainedTextCodeUnits = projection.headTextCodeUnits + projection.tailTextCodeUnits;
				presentation = {
					version: TOOL_RESULT_PRESENTATION_V2_VERSION,
					modelContent: projection.content,
					uiContent,
					continuation: { version: TOOL_RESULT_CONTINUATION_VERSION, cursor: projection.cursor },
					artifact,
					truncation: {
						version: 1,
						strategy: "text-head-tail",
						budgetTokens,
						originalEstimatedTokens: projection.fullEstimate.estimatedTokens,
						modelEstimatedTokens: projection.estimate.estimatedTokens,
						originalTextCodeUnits,
						retainedTextCodeUnits,
						omittedTextCodeUnits: originalTextCodeUnits - retainedTextCodeUnits,
						headTextCodeUnits: projection.headTextCodeUnits,
						tailTextCodeUnits: projection.tailTextCodeUnits,
						noticeBlockIndex: projection.noticeBlockIndex,
						imageTokensIncluded: false,
					},
				};
				this.counters.truncatedPresentationsCreated++;
			} else {
				presentation = { version: TOOL_RESULT_PRESENTATION_VERSION, modelContent: record.sourceScan.mcpInput ? stripMcpSources(legacyContent) : legacyContent, uiContent };
				this.counters.modelOuterArraysReused++;
			}
		} else {
			presentation = { version: TOOL_RESULT_PRESENTATION_VERSION, modelContent: legacyContent, uiContent };
			this.counters.modelOuterArraysReused++;
		}
		this.counters.presentationObjectsCreated++;
		this.counters.uiOuterArraysCreated++;
		this.counters.presentationOuterArrayReferences += 2;
		this.counters.contentBlockReferencesReused += legacyContent.length;
		this.counters.maximumContentBlocks = Math.max(this.counters.maximumContentBlocks, legacyContent.length);
		this.counters.maximumTextCodeUnits = Math.max(this.counters.maximumTextCodeUnits, textCodeUnits);
		this.counters.maximumImageDataCodeUnits = Math.max(this.counters.maximumImageDataCodeUnits, imageDataCodeUnits);
		this.counters.activeDispatchPresentationScopes++;
		this.counters.dispatchPresentationScopesHighWaterMark = Math.max(this.counters.dispatchPresentationScopesHighWaterMark, this.counters.activeDispatchPresentationScopes);
		return presentation;
	}

	private getImagePolicyProjection(record: ProjectionRecord, budgetTokens = this.budgetTokens!): ProjectionBuild {
		let projection = record.imagePolicyProjection;
		if (!projection) {
			projection = buildFullOmissionProjection(
				record.sourceContent,
				record.sourceKey,
				record.sourceDigest,
				record.sourceScan,
				this.counters,
			);
			if (record.sourceScan.mcpInput) {
				projection.artifact = this.ensureArtifactDescriptor(record);
				projection.content.push({ type: "text", text: `[MCP content retained in local session artifact ${projection.artifact.id}.]` });
				projection.estimate = estimateToolOutputTokens(projection.content);
			}
		}
		if (projection.estimate.estimatedTokens > budgetTokens) {
			throw new ToolResultContinuationError(
				"budget-too-small",
				`Tool-result budget ${budgetTokens} cannot contain the fixed continuation notice.`,
				projection.estimate.estimatedTokens,
			);
		}
		const records = this.projectionRecords;
		const retainedCodeUnits = countTextCodeUnits(projection.content);
		if (
			!record.imagePolicyProjection &&
			records?.get(record.toolCallId) === record &&
			this.counters.retainedProjectionCodeUnits + retainedCodeUnits <= MAX_RETAINED_PROJECTION_CODE_UNITS
		) {
			record.imagePolicyProjection = projection;
			record.retainedCodeUnits += retainedCodeUnits;
			this.counters.retainedProjectionCodeUnits += retainedCodeUnits;
		}
		return projection;
	}

	private createModelMessage(
		message: ToolResultMessage,
		content: readonly ToolResultPresentationContent[],
	): ToolResultMessage {
		this.counters.modelMessageWrappersCreated++;
		return {
			role: "toolResult",
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			content: stripMcpSources(content) as ToolResultMessage["content"],
			details: message.details,
			usage: message.usage,
			addedToolNames: message.addedToolNames,
			isError: message.isError,
			timestamp: message.timestamp,
		};
	}

	private fitPostImagePolicyMessage(
		message: ToolResultMessage,
		record: ProjectionRecord,
		projection: ProjectionBuild,
		filtered: ToolResultMessage,
		transport: readonly ToolResultPresentationContent[],
		imagePolicy: ToolResultImagePolicy,
		budgetTokens = this.budgetTokens!,
		capture?: ToolResultProjectedUiSource,
		observer?: ToolResultProjectionObserver,
	): ToolResultMessage {
		this.counters.postImagePolicyEstimatorScans++;
		let estimate = estimateToolOutputTokens(filtered.content);
		if (estimate.estimatedTokens <= budgetTokens) {
			observer?.recordToolResultProjection(message, projection.content, record.sourceContent, transport, filtered.content);
			return filtered;
		}
		const originalHead = projection.headTextCodeUnits;
		const originalTail = projection.tailTextCodeUnits;
		let retainedTextCodeUnits = originalHead + originalTail;
		for (let pass = 0; pass < MAX_PROJECTION_SHRINK_PASSES; pass++) {
			const next = Math.max(
				0,
				Math.min(
					retainedTextCodeUnits - 1,
					Math.floor((retainedTextCodeUnits * Math.max(1, budgetTokens - 2)) / estimate.estimatedTokens),
				),
			);
			retainedTextCodeUnits = next;
			const head = Math.min(originalHead, Math.ceil(next / 2));
			const tail = Math.min(originalTail, next - head);
			const candidateProjection = buildProjection(
				record.sourceContent,
				head,
				tail,
				record.sourceKey,
				record.sourceDigest,
				record.sourceScan,
				this.counters,
			);
			const candidateMessage = this.createModelMessage(message, candidateProjection.content);
			const candidate = imagePolicy(candidateMessage, message, undefined, candidateProjection) as ToolResultMessage;
			this.counters.postImagePolicyShrinkPasses++;
			this.counters.postImagePolicyEstimatorScans++;
			estimate = estimateToolOutputTokens(candidate.content);
			if (estimate.estimatedTokens <= budgetTokens) {
				if (capture) capture.projection = candidateProjection;
				observer?.recordToolResultProjection(message, candidateProjection.content, record.sourceContent, candidateMessage.content, candidate.content);
				return candidate;
			}
		}
		const omission = this.getImagePolicyProjection(record, budgetTokens);
		const omissionMessage = this.createModelMessage(message, omission.content);
		let candidate = imagePolicy(omissionMessage, message, undefined, omission) as ToolResultMessage;
		for (let index = 0; index < record.sourceContent.length; index++) {
			const block = record.sourceContent[index]!;
			if (block.type !== "image") continue;
			const probeContent: ToolResultPresentationContent[] = [block];
			this.counters.modelProjectionArraysCreated++;
			const probe = this.createModelMessage(message, probeContent);
			const filteredProbe = imagePolicy(probe, message, index) as ToolResultMessage;
			if (filteredProbe === probe) break;
			let retainedImage = false;
			for (let probeIndex = 0; probeIndex < filteredProbe.content.length; probeIndex++) {
				if (filteredProbe.content[probeIndex]?.type !== "image") continue;
				retainedImage = true;
				break;
			}
			if (retainedImage || filteredProbe.content.length === 0) break;
			const withPolicyNoticeContent = new Array<ToolResultPresentationContent>(
				filteredProbe.content.length + omission.content.length,
			);
			let outputIndex = 0;
			for (let probeIndex = 0; probeIndex < filteredProbe.content.length; probeIndex++) {
				withPolicyNoticeContent[outputIndex++] = filteredProbe.content[probeIndex]!;
			}
			for (let omissionIndex = 0; omissionIndex < omission.content.length; omissionIndex++) {
				withPolicyNoticeContent[outputIndex++] = omission.content[omissionIndex]!;
			}
			this.counters.modelProjectionArraysCreated++;
			const withPolicyNotice = this.createModelMessage(message, withPolicyNoticeContent);
			this.counters.postImagePolicyEstimatorScans++;
			if (estimateToolOutputTokens(withPolicyNotice.content).estimatedTokens <= budgetTokens) {
				candidate = withPolicyNotice;
			}
			break;
		}
		this.counters.postImagePolicyShrinkPasses++;
		this.counters.postImagePolicyEstimatorScans++;
		estimate = estimateToolOutputTokens(candidate.content);
		if (estimate.estimatedTokens > budgetTokens) {
			throw new ToolResultContinuationError(
				"budget-too-small",
				`Tool-result budget ${budgetTokens} cannot contain the fixed continuation notice.`,
				estimate.estimatedTokens,
			);
		}
		if (capture) capture.projection = omission;
		observer?.recordToolResultProjection(message, omission.content, record.sourceContent, omissionMessage.content, candidate.content);
		return candidate;
	}

	private projectMessageForConfiguredBudget(
		message: ToolResultMessage,
		imagePolicy?: ToolResultImagePolicy,
		sources?: Map<object, ToolResultProjectedUiSource | null>,
		observer?: ToolResultProjectionObserver,
	): ToolResultMessage {
		const resident = this.projectionRecords?.get(message.toolCallId);
		if (matchesProjectionSource(resident, message)) this.counters.residentReadHits++;
		else this.counters.providerReadMisses++;
		const record = this.getOrCreateProjectionRecord(message.content, message.toolCallId, "provider", message.toolName);
		let projection = record.projection;
		let projectionObserved = false;
		const capture: ToolResultProjectedUiSource | undefined = sources && (projection || imagePolicy) ? { toolCallId: message.toolCallId, budgetTokens: this.budgetTokens!, projection, retainedCodeUnits: 0 } : undefined;
		let projected = projection ? this.createModelMessage(message, projection.content) : record.sourceScan.mcpInput ? this.createModelMessage(message, message.content) : message;
		let transport = projected.content;
		if (imagePolicy) {
			let filtered = imagePolicy(projected, message, undefined, projection ?? null);
			if (filtered !== projected && !projection) {
				this.counters.postImagePolicyEstimatorScans++;
				const filteredEstimate = estimateToolOutputTokens((filtered as ToolResultMessage).content);
				if (filteredEstimate.estimatedTokens > this.budgetTokens!) {
					projection = this.getImagePolicyProjection(record);
					if (capture) capture.projection = projection;
					projected = this.createModelMessage(message, projection.content);
					transport = projected.content;
					filtered = imagePolicy(projected, message, undefined, projection);
				}
			}
			if (filtered !== projected && projection) {
				filtered = this.fitPostImagePolicyMessage(
					message,
					record,
					projection,
					filtered as ToolResultMessage,
					transport,
					imagePolicy,
					this.budgetTokens!,
					capture,
					observer,
				);
				projectionObserved = true;
			}
			projected = filtered as ToolResultMessage;
		}
		if (capture) this.recordProjectedUiSource(message, projected, capture, sources!);
		if (!projectionObserved) observer?.recordToolResultProjection(message, projection?.content ?? message.content, projection ? record.sourceContent : message.content, transport, projected.content);
		return projected;
	}

	private projectMessageWithinContextualBudget(
		message: ToolResultMessage,
		toolBudgetTokens: number,
		contextBudgetTokens: number,
		imagePolicy?: ToolResultImagePolicy,
		sources?: Map<object, ToolResultProjectedUiSource | null>,
		observer?: ToolResultProjectionObserver,
		preparedRecord?: ProjectionRecord,
		keepFull = false,
		toolCalling = true,
	): ToolResultMessage {
		let candidateBudget = Math.min(toolBudgetTokens, contextBudgetTokens);
		const resident = this.projectionRecords?.get(message.toolCallId);
		if (matchesProjectionSource(resident, message)) this.counters.residentReadHits++;
		else this.counters.providerReadMisses++;
		const record = preparedRecord ?? this.getOrCreateProjectionRecord(message.content, message.toolCallId, "provider", message.toolName);
		candidateBudget = Math.max(candidateBudget, record.contextualMinimumToolTokens);
		if (keepFull || record.contextualMinimumIsSource && candidateBudget >= record.contextualMinimumToolTokens && contextBudgetTokens >= record.contextualMinimumContextTokens) {
			this.counters.contextualProjectionPasses++;
			const projected = imagePolicy ? imagePolicy(message, message, undefined, null) as ToolResultMessage : message;
			observer?.recordToolResultProjection(message, message.content, message.content, message.content, projected.content);
			return projected;
		}
		if (!Number.isSafeInteger(candidateBudget) || candidateBudget <= 0) {
			this.counters.contextualBudgetFailures++;
			throw new ToolResultContinuationError(
				"budget-too-small",
				"The remaining turn/context budget cannot contain a tool-result continuation notice.",
				Math.min(record.sourceScan.estimate.estimatedTokens, this.getImagePolicyProjection(record, Number.MAX_SAFE_INTEGER).estimate.estimatedTokens),
			);
		}
		const capture: ToolResultProjectedUiSource | undefined = sources ? { toolCallId: message.toolCallId, budgetTokens: candidateBudget, projection: undefined, retainedCodeUnits: 0 } : undefined;
		for (let pass = 0; pass <= MAX_PROJECTION_SHRINK_PASSES; pass++) {
			this.counters.contextualProjectionPasses++;
			let projection: ProjectionBuild | undefined;
			let projectionObserved = false;
			try {
				projection = candidateBudget === this.budgetTokens
					? record.projection
					: projectContent(
							record.sourceContent,
							candidateBudget,
							record.sourceKey,
							record.sourceDigest,
							record.sourceScan,
							this.counters,
						);
			} catch (error) {
				if (error instanceof ToolResultContinuationError && error.code === "budget-too-small") break;
				this.rethrowContextualProjectionFailure(error);
			}
			if (projection) this.ensureArtifactDescriptor(record);
			if (capture) { capture.projection = projection; capture.budgetTokens = candidateBudget; }
			let projected = projection ? this.createModelMessage(message, projection.content) : record.sourceScan.mcpInput ? this.createModelMessage(message, message.content) : message;
			let transport = projected.content;
			try {
				if (imagePolicy) {
					let filtered = imagePolicy(projected, message, undefined, projection ?? null);
					if (filtered !== projected && !projection) {
						this.counters.postImagePolicyEstimatorScans++;
						const filteredEstimate = estimateToolOutputTokens((filtered as ToolResultMessage).content);
						if (filteredEstimate.estimatedTokens > candidateBudget) {
							const omission = this.getImagePolicyProjection(record, candidateBudget);
							if (capture) capture.projection = omission;
							projected = this.createModelMessage(message, omission.content);
							transport = projected.content;
							filtered = imagePolicy(projected, message, undefined, omission);
							observer?.recordToolResultProjection(message, omission.content, record.sourceContent, transport, (filtered as ToolResultMessage).content);
							projectionObserved = true;
						}
					}
					if (filtered !== projected && projection) {
						filtered = this.fitPostImagePolicyMessage(
							message,
							record,
							projection,
							filtered as ToolResultMessage,
							transport,
							imagePolicy,
							candidateBudget,
							capture,
							observer,
						);
						projectionObserved = true;
					}
					projected = filtered as ToolResultMessage;
				}
			} catch (error) {
				if (error instanceof ToolResultContinuationError && error.code === "budget-too-small") break;
				this.rethrowContextualProjectionFailure(error);
			}
			const toolEstimate = estimateToolOutputTokens(projected.content).estimatedTokens;
			const contextEstimate = estimateMessageTokens(projected, toolCalling);
			if (toolEstimate <= toolBudgetTokens && contextEstimate <= contextBudgetTokens) {
				if (capture) this.recordProjectedUiSource(message, projected, capture, sources!);
				if (!projectionObserved) observer?.recordToolResultProjection(message, projection?.content ?? message.content, projection ? record.sourceContent : message.content, transport, projected.content);
				return projected;
			}
			if (candidateBudget === 1) break;
			let nextBudget = candidateBudget - 1;
			if (toolEstimate > toolBudgetTokens) {
				nextBudget = Math.min(nextBudget, Math.floor((candidateBudget * toolBudgetTokens) / toolEstimate));
			}
			if (contextEstimate > contextBudgetTokens) {
				nextBudget = Math.min(nextBudget, Math.floor((candidateBudget * contextBudgetTokens) / contextEstimate));
			}
			candidateBudget = Math.max(1, record.contextualMinimumToolTokens, nextBudget);
		}
		// Rounded body candidates can miss an affordable recovery-only envelope.
		// The first pass measured this exact envelope under the same image policy.
		const minimum = this.getImagePolicyProjection(record, Number.MAX_SAFE_INTEGER);
		const transport = this.createModelMessage(message, minimum.content);
		const fallback = imagePolicy ? imagePolicy(transport, message, undefined, minimum) as ToolResultMessage : transport;
		if (estimateToolOutputTokens(fallback.content).estimatedTokens <= toolBudgetTokens && estimateMessageTokens(fallback, toolCalling) <= contextBudgetTokens) {
			this.ensureArtifactDescriptor(record);
			if (capture) { capture.projection = minimum; this.recordProjectedUiSource(message, fallback, capture, sources!); }
			observer?.recordToolResultProjection(message, minimum.content, record.sourceContent, transport.content, fallback.content);
			return fallback;
		}
		this.counters.contextualBudgetFailures++;
		throw new ToolResultContinuationError(
			"budget-too-small",
			"The remaining turn/context budget cannot contain a tool-result continuation notice.",
			Math.min(record.sourceScan.estimate.estimatedTokens, this.getImagePolicyProjection(record, Number.MAX_SAFE_INTEGER).estimate.estimatedTokens),
		);
	}

	private rethrowContextualProjectionFailure(error: unknown): never {
		if (error instanceof ToolResultContinuationError && error.code === "budget-too-small") {
			this.counters.contextualBudgetFailures++;
		}
		throw error;
	}

	/** Only scalar costs survive this call; no policy callback or model view is cached. */
	private measureContextualMinimum(message: ToolResultMessage, record: ProjectionRecord, imagePolicy?: ToolResultImagePolicy, toolCalling = true): void {
		if (!imagePolicy && record.contextualMinimumUnfiltered && record.contextualMinimumToolCalling === toolCalling) return;
		this.counters.contextualMinimumMeasurements = (this.counters.contextualMinimumMeasurements ?? 0) + 1;
		const omission = this.getImagePolicyProjection(record, Number.MAX_SAFE_INTEGER);
		const transport = this.createModelMessage(message, omission.content);
		const minimum = imagePolicy ? imagePolicy(transport, message, undefined, omission) as ToolResultMessage : transport;
		let toolTokens = estimateToolOutputTokens(minimum.content).estimatedTokens;
		let contextTokens = estimateMessageTokens(minimum, toolCalling);
		let isSource = false;
		const full = imagePolicy ? imagePolicy(message, message, undefined, null) as ToolResultMessage : message;
		record.contextualFullToolTokens = record.sourceScan.mcpInput ? Number.POSITIVE_INFINITY : full === message ? record.sourceScan.estimate.estimatedTokens : estimateToolOutputTokens(full.content).estimatedTokens;
		record.contextualFullContextTokens = estimateMessageTokens(full, toolCalling);
		if (!record.sourceScan.mcpInput && record.contextualFullToolTokens <= toolTokens) {
			if (record.contextualFullContextTokens <= contextTokens) {
				toolTokens = record.contextualFullToolTokens;
				contextTokens = record.contextualFullContextTokens;
				isSource = true;
			}
		}
		record.contextualMinimumToolTokens = toolTokens;
		record.contextualMinimumContextTokens = contextTokens;
		record.contextualMinimumIsSource = isSource;
		record.contextualMinimumUnfiltered = imagePolicy === undefined;
		record.contextualMinimumToolCalling = toolCalling;
	}

	private failContextualBudget(error: unknown, contextWindow: number, input: number, output: number, reserve: number,
		toolShare: number, contextShare: number, remainingResults: number, causeOverride?: string): never {
		if (!(error instanceof ToolResultContinuationError) || error.code !== "budget-too-small") throw error;
		const cause = causeOverride ?? (toolShare <= contextShare ? "result-batch-budget" : reserve >= contextWindow ? "output-reservation" : "context-headroom");
		throw new ToolResultContinuationError("budget-too-small",
			`Request preparation blocked: ${cause} cannot fit a required tool-result envelope (context=${contextWindow}, nonCurrentInput=${input}, requestedOutput=${output}, responseFloorAndSafety=${reserve}, batchBudget=${this.budgetTokens}, remainingResults=${remainingResults}, toolShare=${toolShare}, contextShare=${contextShare}, minimumNotice=${error.minimumTokens}). ${error.message.substring(0, 600)} Prior tool outcomes are unchanged. ${cause === "result-batch-budget" ? "Adjust the result budget" : cause === "output-reservation" ? "Correct the output reservation" : "Reduce request context or explicitly compact"} before retrying the request; do not repeat completed tools.`, error.minimumTokens);
	}

	private preferFullContextualSource(record: ProjectionRecord, minimumToolTokens: number, minimumContextTokens: number, toolBudget: number, contextBudget: number): boolean {
		if (record.contextualMinimumIsSource) return false;
		const toolDelta = record.contextualFullToolTokens - record.contextualMinimumToolTokens;
		const contextDelta = record.contextualFullContextTokens - record.contextualMinimumContextTokens;
		return minimumToolTokens > toolBudget && toolDelta < 0 && minimumContextTokens + contextDelta <= contextBudget ||
			minimumContextTokens > contextBudget && contextDelta < 0 && minimumToolTokens + toolDelta <= toolBudget;
	}

	/** Explicit-change provenance owns at most 128 final views in its separate
	 * 128 Mi-code-unit allowance. No content arrays/strings are copied.
	 * The Session clears pending provenance on dispatch, failure, change or disposal. */
	private recordProjectedUiSource(message: ToolResultMessage, projected: ToolResultMessage, capture: ToolResultProjectedUiSource, sources: Map<object, ToolResultProjectedUiSource | null>): void {
		const projection = capture.projection;
		if (!projection) return;
		if (sources.has(message.content)) { sources.set(message.content, null); return; }
		const notice = projection.content[projection.noticeBlockIndex];
		let noticeBlockIndex = -1, retainedCodeUnits = projected.content.length;
		for (let index = 0; index < projected.content.length; index++) {
			const block = projected.content[index]!;
			retainedCodeUnits += block.type === "text" ? block.text.length : block.data.length;
			if (block.type === "text" && notice?.type === "text" && block.text === notice.text) noticeBlockIndex = index;
		}
		if (noticeBlockIndex < 0 || retainedCodeUnits > MAX_PROJECTED_UI_CAPTURE_CODE_UNITS) return;
		capture.retainedCodeUnits = retainedCodeUnits;
		capture.projection = projected.content === projection.content ? projection : {
			artifact: projection.artifact,
			content: projected.content as ToolResultPresentationContent[],
			noticeBlockIndex,
			start: projection.start,
			end: projection.end,
			headTextCodeUnits: projection.headTextCodeUnits,
			tailTextCodeUnits: projection.tailTextCodeUnits,
			cursor: projection.cursor,
			estimate: estimateToolOutputTokens(projected.content),
			fullEstimate: projection.fullEstimate,
		};
		for (const source of sources.values()) retainedCodeUnits += source?.retainedCodeUnits ?? 0;
		while (sources.size >= MAX_PROJECTION_RECORD_ENTRIES || retainedCodeUnits > MAX_PROJECTED_UI_CAPTURE_CODE_UNITS) {
			const key = sources.keys().next().value!;
			retainedCodeUnits -= sources.get(key)?.retainedCodeUnits ?? 0;
			sources.delete(key);
		}
		sources.set(message.content, capture);
	}

	private projectMessagesWithinContextualBudget(
		messages: Message[],
		imagePolicy: ToolResultImagePolicy | undefined,
		systemPrompt: string | undefined,
		tools: readonly Tool[] | undefined,
		contextWindow: number,
		maxOutputTokens: number | undefined,
		requestPlanning = false,
		sources?: Map<object, ToolResultProjectedUiSource | null>,
		observer?: ToolResultProjectionObserver,
		toolCalling = true,
		minimumOutputTokens?: number,
	): Message[] {
		let assistantIndex = -1;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index]!;
			if (message.role !== "assistant") continue;
			for (let contentIndex = 0; contentIndex < message.content.length; contentIndex++) {
				if (message.content[contentIndex]?.type !== "toolCall") continue;
				assistantIndex = index;
				break;
			}
			break;
		}
		let currentResultCount = 0;
		let currentResultContextTokens = 0;
		if (assistantIndex >= 0) {
			for (let index = assistantIndex + 1; index < messages.length; index++) {
				const message = messages[index]!;
				if (message.role !== "toolResult") continue;
				currentResultCount++;
				currentResultContextTokens += estimateMessageTokens(message, toolCalling);
			}
		}
		if (currentResultCount === 0) return this.projectMessagesForModel(messages, imagePolicy, undefined, undefined, undefined, undefined, false, sources, observer);

		this.counters.contextualBudgetCalls++;
		this.counters.contextualContextScans++;
		this.counters.contextualTurnResults += currentResultCount;
		this.counters.activeContextualCoordinators++;
		this.counters.contextualCoordinatorsHighWaterMark = Math.max(
			this.counters.contextualCoordinatorsHighWaterMark,
			this.counters.activeContextualCoordinators,
		);
		// Reuse at most the existing record capacity during this synchronous call.
		// No second source scan for a normal batch, no array or callback is retained.
		// Oversized batches recompute overflow records, keeping the bound explicit.
		let preparedHead: ProjectionRecord | undefined;
		let preparedTail: ProjectionRecord | undefined;
		let preparedCount = 0;
		let exactSelection: ToolResultBudgetSelection | undefined;
		const generation = ++this.contextualGeneration;
		try {
			for (let index = 0; index <= assistantIndex; index++) {
				const message = messages[index]!;
				if (message.role !== "toolResult") continue;
				const projected = this.projectMessageForConfiguredBudget(message, imagePolicy, sources, observer);
				if (projected !== message) messages[index] = projected;
			}
			const contextEstimate = estimateContextTokensFromParts(systemPrompt, messages, tools, toolCalling).tokens;
			const nonCurrentContextTokens = Math.max(0, contextEstimate - currentResultContextTokens);
			const hasContextLimit = Number.isSafeInteger(contextWindow) && contextWindow > 0;
			const requestedOutput = Number.isSafeInteger(maxOutputTokens) && maxOutputTokens! > 0
				? maxOutputTokens!
				: 0;
			if (!hasContextLimit || (maxOutputTokens !== undefined && requestedOutput === 0) || (requestPlanning && requestedOutput === 0)) {
				throw new ToolResultContinuationError("budget-too-small", `Request preparation blocked: model-parameters (context=${contextWindow}, nonCurrentInput=${nonCurrentContextTokens}, requestedOutput=${maxOutputTokens}, batchBudget=${this.budgetTokens}, minimumTokens=1). Correct the model context/output parameters; prior tool outcomes are unchanged. Do not repeat completed tools.`, 1);
			}
			// Reserve a viable response before projecting results. The sender then
			// clamps the requested ceiling against the finished input, once. Legacy
			// callers can still supply an explicit fixed reserve without this policy.
			if (requestPlanning && minimumOutputTokens !== undefined && (!Number.isSafeInteger(minimumOutputTokens) || minimumOutputTokens < minimumRequestOutputTokens(requestedOutput) || minimumOutputTokens > requestedOutput)) {
				throw new ToolResultContinuationError("budget-too-small", `Request preparation blocked: output-reservation (requestedOutput=${requestedOutput}, minimumOutput=${minimumOutputTokens}). Correct the answer and thinking reservation; prior tool outcomes are unchanged. Do not repeat completed tools.`, Math.max(1, minimumRequestOutputTokens(requestedOutput)));
			}
			const outputReserve = requestPlanning
				? (minimumOutputTokens ?? minimumRequestOutputTokens(requestedOutput)) + CONTEXT_SAFETY_TOKENS
				: requestedOutput;
			let remainingContextTokens = hasContextLimit
				? Math.max(0, contextWindow - outputReserve - nonCurrentContextTokens)
				: 0;
			let remainingToolTokens = this.budgetTokens!;
			let remainingResults = currentResultCount;
			let minimumToolTokens = 0;
			let minimumContextTokens = 0;
			let bodyResults = 0;
			let fullToolTokens = 0;
			let fullContextTokens = 0;
			// Pass one reserves every result's actual minimum before any body is
			// allocated. Small results consume their real cost, not an equal share.
			for (let index = assistantIndex + 1; index < messages.length; index++) {
				const message = messages[index]!;
				if (message.role !== "toolResult") continue;
				try {
					const record = this.getOrCreateProjectionRecord(message.content, message.toolCallId, "provider", message.toolName);
					this.measureContextualMinimum(message, record, imagePolicy, toolCalling);
					minimumToolTokens += record.contextualMinimumToolTokens;
					minimumContextTokens += record.contextualMinimumContextTokens;
					fullToolTokens += record.contextualFullToolTokens;
					fullContextTokens += record.contextualFullContextTokens;
					if (!record.contextualMinimumIsSource) bodyResults++;
					if (preparedCount < MAX_PROJECTION_RECORD_ENTRIES && record.contextualGeneration !== generation) {
						record.contextualGeneration = generation;
						if (preparedTail) preparedTail.contextualNext = record;
						else preparedHead = record;
						preparedTail = record;
						preparedCount++;
						this.counters.contextualPreparedRecords = preparedCount;
						this.counters.contextualPreparedRecordsHighWaterMark = Math.max(this.counters.contextualPreparedRecordsHighWaterMark ?? 0, preparedCount);
					}
				} catch (error) {
					this.counters.contextualBudgetFailures++;
					this.failContextualBudget(error, contextWindow, nonCurrentContextTokens, requestedOutput, outputReserve, remainingToolTokens, remainingContextTokens, remainingResults);
				}
			}
			// An already affordable batch needs no recovery envelopes at all. This
			// also preserves image-only results whose text estimate is very small.
			const keepFullBatch = fullToolTokens <= remainingToolTokens && fullContextTokens <= remainingContextTokens;
			// Image and non-ASCII estimates can trade text-budget cost for context
			// cost. Keep a full result when that relieves the exhausted dimension
			// and the other dimension has enough capacity for the exact delta.
			let replayMinimumToolTokens = minimumToolTokens;
			let replayMinimumContextTokens = minimumContextTokens;
			const initialToolBudget = remainingToolTokens;
			const initialContextBudget = remainingContextTokens;
			let alternative = preparedHead;
			for (let index = assistantIndex + 1; !keepFullBatch && index < messages.length && (minimumToolTokens > remainingToolTokens || minimumContextTokens > remainingContextTokens); index++) {
				const message = messages[index]!;
				if (message.role !== "toolResult") continue;
				let record: ProjectionRecord;
				if (matchesProjectionSource(alternative, message)) {
					record = alternative;
					alternative = alternative.contextualNext;
				} else {
					record = this.getOrCreateProjectionRecord(message.content, message.toolCallId, "provider", message.toolName);
					this.measureContextualMinimum(message, record, imagePolicy, toolCalling);
				}
				if (this.preferFullContextualSource(record, minimumToolTokens, minimumContextTokens, remainingToolTokens, remainingContextTokens)) {
					minimumToolTokens += record.contextualFullToolTokens - record.contextualMinimumToolTokens;
					minimumContextTokens += record.contextualFullContextTokens - record.contextualMinimumContextTokens;
					bodyResults--;
				}
			}
			if (!keepFullBatch && (minimumToolTokens > remainingToolTokens || minimumContextTokens > remainingContextTokens)) {
				// The ordinary path and its counters stay unchanged. Only a greedy
				// rejection pays for exact, explicitly bounded combination selection.
				exactSelection = new ToolResultBudgetSelection(currentResultCount, this.counters);
				let choiceIndex = 0;
				alternative = preparedHead;
				for (let index = assistantIndex + 1; index < messages.length; index++) {
					const message = messages[index]!;
					if (message.role !== "toolResult") continue;
					let record: ProjectionRecord;
					if (matchesProjectionSource(alternative, message)) {
						record = alternative;
						alternative = alternative.contextualNext;
					} else {
						record = this.getOrCreateProjectionRecord(message.content, message.toolCallId, "provider", message.toolName);
						this.measureContextualMinimum(message, record, imagePolicy, toolCalling);
					}
					exactSelection.set(choiceIndex++, record.contextualMinimumToolTokens, record.contextualMinimumContextTokens,
						record.contextualFullToolTokens, record.contextualFullContextTokens, record.contextualMinimumIsSource);
				}
				exactSelection.solve(remainingToolTokens, remainingContextTokens);
				minimumToolTokens = exactSelection.toolTokens;
				minimumContextTokens = exactSelection.contextTokens;
				bodyResults = exactSelection.bodyResults;
			}
			if (!keepFullBatch && (minimumToolTokens > remainingToolTokens || minimumContextTokens > remainingContextTokens)) {
				this.counters.contextualBudgetFailures++;
				const resultLimited = minimumToolTokens > remainingToolTokens;
				this.failContextualBudget(new ToolResultContinuationError("budget-too-small",
					`Required batch minima are tool=${minimumToolTokens}, context=${minimumContextTokens}. For source reads, request a smaller range with offset/limit when capacity permits; increase the tool-result budget only for a result-batch-budget failure.`,
					resultLimited ? minimumToolTokens : minimumContextTokens), contextWindow, nonCurrentContextTokens, requestedOutput, outputReserve,
					remainingToolTokens, remainingContextTokens, remainingResults, resultLimited ? "result-batch-budget" : outputReserve >= contextWindow ? "output-reservation" : "context-headroom");
			}
			let prepared = preparedHead;
			let exactIndex = 0;
			// Pass two shares only the surplus among results needing more body.
			// Actual consumption is subtracted, so unused allowance flows onward.
			for (let index = 0; index < messages.length; index++) {
				const message = messages[index]!;
				if (message.role !== "toolResult") continue;
				if (index <= assistantIndex) continue;
				let record: ProjectionRecord;
				if (matchesProjectionSource(prepared, message)) {
					record = prepared;
					prepared = prepared.contextualNext;
				} else {
					record = this.getOrCreateProjectionRecord(message.content, message.toolCallId, "provider", message.toolName);
					this.measureContextualMinimum(message, record, imagePolicy, toolCalling);
				}
				// Replay scalar choices rather than retaining an unbounded selection
				// table. Overflow records may have been evicted between these passes.
				const keepSource = exactSelection ? exactSelection.keepsFullSource(exactIndex) : !keepFullBatch && this.preferFullContextualSource(record, replayMinimumToolTokens, replayMinimumContextTokens, initialToolBudget, initialContextBudget);
				exactIndex++;
				const minimumToolCost = keepSource ? record.contextualFullToolTokens : record.contextualMinimumToolTokens;
				const minimumContextCost = keepSource ? record.contextualFullContextTokens : record.contextualMinimumContextTokens;
				if (keepSource) {
					replayMinimumToolTokens += minimumToolCost - record.contextualMinimumToolTokens;
					replayMinimumContextTokens += minimumContextCost - record.contextualMinimumContextTokens;
				}
				const needsBody = !record.contextualMinimumIsSource && !keepSource;
				const toolBudget = minimumToolCost + (needsBody ? Math.floor((remainingToolTokens - minimumToolTokens) / bodyResults) : 0);
				const contextBudget = minimumContextCost + (needsBody ? Math.floor((remainingContextTokens - minimumContextTokens) / bodyResults) : 0);
				let projected: ToolResultMessage;
				try {
					projected = this.projectMessageWithinContextualBudget(
						message,
						Math.min(this.budgetTokens!, toolBudget),
						contextBudget,
						imagePolicy,
						sources,
						observer,
						record,
						keepFullBatch || keepSource,
						toolCalling,
					);
				} catch (error) {
					this.failContextualBudget(error, contextWindow, nonCurrentContextTokens, requestedOutput, outputReserve, toolBudget, contextBudget, remainingResults);
				}
				if (projected !== message) messages[index] = projected;
				const consumedToolTokens = estimateToolOutputTokens(projected.content).estimatedTokens;
				const consumedContextTokens = estimateMessageTokens(projected, toolCalling);
				remainingToolTokens = Math.max(0, remainingToolTokens - consumedToolTokens);
				remainingContextTokens = Math.max(0, remainingContextTokens - consumedContextTokens);
				remainingResults--;
				minimumToolTokens -= minimumToolCost;
				minimumContextTokens -= minimumContextCost;
				if (needsBody) bodyResults--;
				this.counters.contextualToolTokensConsumed += consumedToolTokens;
				this.counters.contextualContextTokensConsumed += consumedContextTokens;
			}
			return messages;
		} finally {
			exactSelection?.dispose();
			while (preparedHead) {
				const next = preparedHead.contextualNext;
				preparedHead.contextualNext = undefined;
				preparedHead = next;
			}
			preparedTail = undefined;
			this.counters.contextualPreparedRecords = 0;
			this.counters.activeContextualCoordinators--;
		}
	}

	/** Mutates only the caller-owned outer array; legacy message objects remain untouched. */
	projectMessagesForModel(
		messages: Message[],
		imagePolicy?: ToolResultImagePolicy,
		systemPrompt?: string,
		tools?: readonly Tool[],
		contextWindow?: number,
		maxOutputTokens?: number,
		requestPlanning = false,
		sources?: Map<object, ToolResultProjectedUiSource | null>,
		observer?: ToolResultProjectionObserver,
		toolCalling = true,
		minimumOutputTokens?: number,
	): Message[] {
		if (!this.accepting || this.budgetTokens === undefined) return messages;
		if (contextWindow !== undefined) {
			return this.projectMessagesWithinContextualBudget(
				messages,
				imagePolicy,
				systemPrompt,
				tools,
				contextWindow,
				maxOutputTokens,
				requestPlanning,
				sources,
				observer,
				toolCalling,
				minimumOutputTokens,
			);
		}
		for (let index = 0; index < messages.length; index++) {
			const message = messages[index]!;
			if (message.role !== "toolResult") continue;
			const projected = this.projectMessageForConfiguredBudget(message, imagePolicy, sources, observer);
			if (projected !== message) messages[index] = projected;
		}
		return messages;
	}

	/** Resolve a session-bound virtual artifact to the canonical content on the active branch. */
	/** @internal Evidence never reconstructs a source or changes public artifact recovery. */
	private residentEvidenceRecord(toolCallId: string, messages: readonly unknown[], blocks: number, chars: number): ProjectionRecord | undefined {
		if (!this.mcpInputConfigured || messages.length > 4096 || (blocks !== 1 && blocks !== 2) ||
			!Number.isSafeInteger(chars) || chars < 1 || chars > 64 * 1024) return undefined;
		const record = this.projectionRecords?.get(toolCallId);
		if (!record || record.sourceContent.length !== blocks || record.sourceScan.mcpInput) return undefined;
		// Inspect data properties before the integrity algorithm can encounter a
		// replaced giant string or accessor. Native revisions add one bounded metadata block.
		let actualChars = 0;
		for (let index = 0; index < blocks; index++) {
			const element = Object.getOwnPropertyDescriptor(record.sourceContent, index);
			const block = element?.value;
			if (!block || Object.getOwnPropertyDescriptor(block, "type")?.value !== "text") return undefined;
			const text = Object.getOwnPropertyDescriptor(block, "text")?.value;
			if (typeof text !== "string" || text.length > chars || block.mcpInput || block.mcpSource) return undefined;
			if (blocks === 2 && Object.getOwnPropertyDescriptor(block, "readBoundary")?.value !== (index === 0 ? "lines" : "metadata")) return undefined;
			actualChars += text.length;
		}
		if (actualChars !== chars) return undefined;
		let found = false;
		// This is a bounded active-context validation, never a historical lookup.
		// Rescan uniqueness even when array length is unchanged: public messages
		// are mutable and can replace an interior entry with a duplicate call ID.
		for (let index = 0; index < messages.length; index++) {
			const source = messages[index];
			if (!isSourceMessageLike(source) || source.toolCallId !== toolCallId) continue;
			if (found || source.content !== record.sourceContent || (source as { isError?: boolean }).isError) return undefined;
			found = true;
		}
		return found ? record : undefined;
	}

	/** @internal Issue only from an already admitted resident canonical source. */
	issueEvidenceArtifact(toolCallId: string, messages: readonly unknown[], blocks: number, chars: number): ToolResultArtifactV1 | undefined {
		const record = this.residentEvidenceRecord(toolCallId, messages, blocks, chars);
		if (!record) return undefined;
		const descriptor = this.ensureArtifactDescriptor(record);
		return this.projectionRecords?.get(toolCallId) === record ? descriptor : undefined;
	}

	/** @internal One bounded existing G2 integrity scan, no content wrapper/copy. */
	validateEvidenceArtifact(toolCallId: string, id: string, messages: readonly unknown[], blocks: number, chars: number, generation?: number): boolean {
		const record = this.residentEvidenceRecord(toolCallId, messages, blocks, chars);
		if (!record || record.artifact?.id !== id || (generation !== undefined && record.evidenceGeneration !== generation)) return false;
		return validateArtifactIdentity(record.sourceContent, record.sourceScan.sha256, record.sourceScan.artifactBytes, this.counters);
	}

	/** @internal Presence check before evidence spends any integrity work. */
	evidenceSessionMatches(sessionId: string): boolean {
		return this.mcpInputConfigured && this.sessionId === sessionId;
	}

	hasResidentEvidenceArtifact(toolCallId: string, id: string): boolean {
		return this.mcpInputConfigured && this.projectionRecords?.get(toolCallId)?.artifact?.id === id;
	}
	/** @internal A new resident record never inherits a previous evidence lease. */
	getResidentEvidenceGeneration(toolCallId: string): number | undefined {
		return this.projectionRecords?.get(toolCallId)?.evidenceGeneration;
	}
	/** @internal Reuse the existing scan/projection estimate; never rescan text. */
	getResidentEvidenceModelTokens(toolCallId: string): number | undefined {
		const record = this.projectionRecords?.get(toolCallId);
		return record?.projection?.estimate.estimatedTokens ?? record?.sourceScan.estimate.estimatedTokens;
	}
	/** @internal Read only the existing owner budget; no projection or allocation. */
	getEvidenceBudgetTokens(): number | undefined { return this.budgetTokens; }

	readArtifact(id: string, messages: readonly unknown[]): ToolResultArtifactReadV1 {
		if (!this.accepting) {
			throw new ToolResultArtifactError("stale-artifact", "Tool-result artifact owner is disposed.");
		}
		if (this.sessionId.length === 0) {
			throw new ToolResultArtifactError("stale-artifact", "Tool-result artifacts require a session identity.");
		}
		const state = parseArtifactId(id);
		if (!state) throw new ToolResultArtifactError("invalid-artifact", "Malformed tool-result artifact handle.");
		const record = this.resolveArtifactRecord(state, messages);
		const descriptor = this.ensureArtifactDescriptor(record);
		if (descriptor.id !== id) {
			throw new ToolResultArtifactError("stale-artifact", "Tool-result artifact source no longer matches the handle.");
		}
		this.bindValidatedContinuationRecord(record);
		this.counters.artifactReads++;
		return { version: TOOL_RESULT_ARTIFACT_VERSION, descriptor, content: record.sourceContent };
	}

	readContinuation(cursor: string, messages: readonly unknown[], budgetTokens: number = this.budgetTokens ?? 0): ToolResultContinuationChunkV1 {
		if (!this.accepting) {
			throw new ToolResultContinuationError("stale-cursor", "Tool-result continuation owner is disposed.");
		}
		if (!Number.isSafeInteger(budgetTokens) || budgetTokens <= 0) {
			throw new ToolResultContinuationError("budget-too-small", "Continuation budget must be a positive integer.", 1);
		}
		const state = parseCursor(cursor);
		if (!state) throw new ToolResultContinuationError("invalid-cursor", "Malformed tool-result continuation cursor.");
		const record = this.resolveContinuationRecord(state, messages);
		const sourceContent = record.sourceContent;
		const estimate = record.sourceScan.estimate;
		if (sourceContent.length !== state.contentBlocks || estimate.rawUtf8Bytes !== state.rawUtf8Bytes || estimate.estimatedTokens !== state.estimatedTokens) {
			throw new ToolResultContinuationError("stale-cursor", "Continuation source no longer matches the cursor.");
		}
		const start = { blockIndex: state.startBlock, textOffset: state.startOffset };
		const end = { blockIndex: state.endBlock, textOffset: state.endOffset };
		if (!isValidPosition(sourceContent, start) || !isValidPosition(sourceContent, end) || comparePositions(start, end) >= 0) {
			throw new ToolResultContinuationError("invalid-cursor", "Continuation cursor positions are invalid.");
		}
		this.bindValidatedContinuationRecord(record);
		const sourceTextCodeUnits = record.sourceScan.textCodeUnits;
		let requestedTextCodeUnits = Math.max(1, Math.floor((sourceTextCodeUnits * budgetTokens) / Math.max(estimate.estimatedTokens, budgetTokens)));
		if (record.sourceScan.mcpInput) requestedTextCodeUnits = Math.min(requestedTextCodeUnits, Math.floor(MCP_INLINE_BYTES / 3));
		// Atomic read lines can be arbitrarily large. Check an oversized first
		// unit by range before candidate construction would copy it repeatedly.
		const firstBlock = sourceContent[start.blockIndex];
		if (firstBlock?.type === "text" && firstBlock.readBoundary && firstBlock.text.length - start.textOffset > requestedTextCodeUnits) {
			let firstEnd = readSuffixOffset(firstBlock, safeIndexedSuffixOffset(firstBlock.text, start.textOffset + 1, start.blockIndex, record.sourceScan, this.counters), start.blockIndex, record.sourceScan, this.counters);
			if (end.blockIndex === start.blockIndex) firstEnd = Math.min(firstEnd, end.textOffset);
			if (firstEnd - start.textOffset > requestedTextCodeUnits) {
				const minimumTokens = estimateToolOutputTextRange(firstBlock.text, start.textOffset, firstEnd);
				if (minimumTokens > budgetTokens) throw new ToolResultContinuationError("budget-too-small", `Continuation budget ${budgetTokens} cannot make forward progress.`, minimumTokens);
			}
		}
		let chunkEnd = advancePosition(
			sourceContent,
			start,
			end,
			requestedTextCodeUnits,
			record.sourceScan,
			this.counters,
		);
		let chunkContent: ToolResultPresentationContent[] = [];
		let chunkEstimate: ToolOutputTokenEstimate | undefined;
		let measuredEndBlock = -1;
		let measuredEndOffset = -1;
		for (let pass = 0; pass < MAX_CONTINUATION_SHRINK_PASSES; pass++) {
			chunkContent = [];
			appendRegion(chunkContent, sourceContent, start, chunkEnd, this.counters);
			chunkEstimate = estimateToolOutputTokens(chunkContent);
			measuredEndBlock = chunkEnd.blockIndex;
			measuredEndOffset = chunkEnd.textOffset;
			if (chunkEstimate.estimatedTokens <= budgetTokens && comparePositions(start, chunkEnd) < 0) break;
			requestedTextCodeUnits = Math.max(1, Math.min(requestedTextCodeUnits - 1, Math.floor((requestedTextCodeUnits * budgetTokens) / Math.max(1, chunkEstimate.estimatedTokens))));
			chunkEnd = advancePosition(
				sourceContent,
				start,
				end,
				requestedTextCodeUnits,
				record.sourceScan,
				this.counters,
			);
		}
		if (measuredEndBlock !== chunkEnd.blockIndex || measuredEndOffset !== chunkEnd.textOffset) {
			chunkContent = [];
			appendRegion(chunkContent, sourceContent, start, chunkEnd, this.counters);
			chunkEstimate = estimateToolOutputTokens(chunkContent);
		}
		if (!chunkEstimate || chunkEstimate.estimatedTokens > budgetTokens || comparePositions(start, chunkEnd) >= 0) {
			// Density estimates can exhaust their bounded shrink passes at a block
			// transition. Try exactly one safe unit before declaring an atomic unit
			// unaffordable. Never retry a zero-length candidate or relax the budget.
			chunkEnd = advancePosition(sourceContent, start, end, 1, record.sourceScan, this.counters);
			chunkContent = [];
			appendRegion(chunkContent, sourceContent, start, chunkEnd, this.counters);
			chunkEstimate = estimateToolOutputTokens(chunkContent);
			if (chunkEstimate.estimatedTokens <= budgetTokens && comparePositions(start, chunkEnd) < 0) {
				this.counters.terminalNonProgressCandidatesPrevented = (this.counters.terminalNonProgressCandidatesPrevented ?? 0) + 1;
			}
		}
		if (chunkEstimate.estimatedTokens > budgetTokens || comparePositions(start, chunkEnd) >= 0) {
			// Failure-only diagnostic: measure the first complete legal unit, rather
			// than reporting zero tokens for the empty candidate that could not move.
			const block = sourceContent[start.blockIndex];
			let minimumTokens = chunkEstimate.estimatedTokens;
			if (block?.type === "text" && comparePositions(start, chunkEnd) >= 0) {
				const offset = readSuffixOffset(block, safeIndexedSuffixOffset(block.text, start.textOffset + 1, start.blockIndex, record.sourceScan, this.counters), start.blockIndex, record.sourceScan, this.counters);
				chunkEnd = { blockIndex: start.blockIndex, textOffset: offset };
				if (comparePositions(chunkEnd, end) > 0) chunkEnd = end;
				minimumTokens = estimateToolOutputTextRange(block.text, start.textOffset, chunkEnd.textOffset);
			}
			throw new ToolResultContinuationError("budget-too-small", `Continuation budget ${budgetTokens} cannot make forward progress.`, Math.max(1, minimumTokens));
		}
		const done = samePosition(chunkEnd, end);
		const nextCursor = done ? undefined : createCursor(
			state.sourceKey,
			state.sourceDigest,
			chunkEnd,
			end,
			state.contentBlocks,
			state.rawUtf8Bytes,
			state.estimatedTokens,
			this.counters,
		);
		this.counters.continuationChunksCreated++;
		// A historical chunk may contain only one side of the read layout pair.
		// Deliver plain content, never the original canonical-read layout markers.
		return { version: TOOL_RESULT_CONTINUATION_VERSION, content: record.sourceScan.mcpInput || record.sourceScan.readLinesBlock >= 0 ? stripMcpSources(chunkContent) : chunkContent, estimatedTokens: chunkEstimate.estimatedTokens, nextCursor, done };
	}

	release(): void {
		if (this.counters.activeDispatchPresentationScopes === 0) {
			this.counters.releaseWithoutActiveScope++;
			return;
		}
		this.counters.activeDispatchPresentationScopes--;
		this.counters.completedDispatchPresentationScopes++;
	}

	dispose(): void {
		if (!this.accepting) return;
		this.accepting = false;
		this.clearProjectionRecords();
		this.counters.ownerDisposeCalls++;
	}
}

export function createToolResultPresentationOwner(options: ToolResultPresentationOptions | undefined, sessionId = ""): ToolResultPresentationOwner | undefined {
	return options?.enabled === true ? new ToolResultPresentationOwner(options, sessionId) : undefined;
}
