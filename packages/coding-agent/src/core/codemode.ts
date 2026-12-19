import { ScriptNamespaces, type NamespaceCatalog } from "./codemode-namespaces.ts";
import { DEFAULT_TIMEOUT_MS } from "@super-pi/codemode/limits";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { AgentTool, AgentToolExecutionContext, AgentToolResult } from "@super-pi/agent-core";
import type { Message, ToolResultMessage, TextContent, InputContent } from "@super-pi/ai";
import { acceptsAudio, reserveAudioBytes } from "@super-pi/ai";
import { remainingToolAudioBytes } from "./request-audio-budget.ts";
import type { CodemodeSandbox, CodemodeTool, CodemodeResult, CodemodeStoreWrites } from "@super-pi/codemode";
import { assignCodemodeIdentifiers, renderToolSignature } from "@super-pi/codemode/declarations";
import { parseCodemodeSource } from "@super-pi/codemode/source";
import { BoundedJson } from "@super-pi/codemode/bounded-json";
import type { ToolDefinition, CodemodeReadEvent, ExtensionContext } from "./extensions/types.ts";
import type { ToolResultPresentationContent } from "./tool-result-presentation.ts";
import { CODEMODE_DESCRIPTION, CODEMODE_FAILURE_GUIDANCE, CODEMODE_NAME, CODEMODE_PARAMETERS, CODEMODE_SAMPLING,
	MAX_CODEMODE_RETAINED_CHARS, MAX_CODEMODE_RETAINED_RESULTS } from "./codemode-constants.ts";
import { CODEMODE_MUTATION_NAMES } from "./codemode-constants.ts";
import { CodemodeStore } from "./codemode-store.ts";
import { CodemodeOutputs, type OutputReference } from "./codemode-output.ts";
import { saveCodemodeImages } from "./codemode-images.ts";
import { boundCodemodeResult, capCodemodeOutput, MAX_CODEMODE_AUDIO_CHARS, MAX_CODEMODE_IMAGE_CHARS, MAX_KEPT_IMAGES, persistCodemodeResult } from "./codemode-result.ts";
import { MUTATION_READ_SOURCE } from "./tools/read-window.ts";
import { completedFileBatchFailure } from "./files/file-batch-outcome.ts";
import { isCleanShellCancellation, readShellExecution } from "./tools/shell-execution.ts";
import { truncateTail } from "./tools/truncate.ts";
import { acceptedShellTaskId, codemodeFailureReason, codemodeFailureWindow, codemodeInputSummary, codemodeOutputDigests, codemodeTextDigest, CODEMODE_DISPLAY_PREVIEW_CHARS, type CodemodeChildDisplay } from "./codemode-display.ts";
import { codemodeChildDiagnostic } from "./codemode-failure.ts";

/** Result quota excludes input. Only native-read path/range primitives survive dispatch. */
interface ChildRecord { result: ToolResultMessage; input: Record<string, unknown> | undefined; chars: number; contentChars: number; imageChars: number;
	audioChars: number; audioBytes: number; mediaFrames: number; fact: ChildFact; recovery: { path: string; capped: boolean } | undefined;
	recoveryAttempted: boolean; recoveryPending: Promise<{ path: string; capped: boolean }> | undefined; automaticallyShown: boolean; }
/** Durable mutation outcome; `observationError` is kept outside the receipt-bearing result. */
interface CodemodeResultEntry { version: 1; parentToolCallId: string; result: ToolResultMessage; observationError?: string; }
type ChildFact = CodemodeChildDisplay;
interface DisplayedRead extends CodemodeReadEvent { projectedContentIndex: number; }
interface Invocation {
	namespaces?: ScriptNamespaces;
	context: AgentToolExecutionContext;
	extensionContext?: ExtensionContext;
	signal?: AbortSignal;
	prefix: string;
	issued: number;
	started: number;
	records: Map<string, ChildRecord>;
	/** At most 256 metadata-only tombstones, released with the script. */
	evicted: Map<string, ChildFact>;
	/** In-flight persistence only; no body survives its write completion. */
	recovering: Map<string, ChildRecord>;
	retainedChars: number;
	retainedImageChars: number;
	retainedAudioChars: number;
	shownAudioChars: number;
	remainingAudioBytes?: number;
	shownChars: number;
	shownImageChars: number;
	shownImages: number;
	shown: InputContent[];
	reads: DisplayedRead[];
	facts: ChildFact[];
	failed: boolean;
	failedRecordings: string[] | undefined;
	displayLimited: boolean;
	pending: number;
	resolveIdle: (() => void) | undefined;
}
const SELF_DISCOVERY: readonly string[] = Object.freeze([]);
function reachesTools(): readonly string[] { return SELF_DISCOVERY; }
const EMPTY_TOOLS: readonly AgentTool<any>[] = Object.freeze([]);
const MAX_SHOWN_READS = 64;
/** Codemode calls in one assistant batch whose shown reads await the shared projection. */
const MAX_PENDING_READ_PARENTS = 16;
const MAX_SHOWN_CHARS = 256 * 1024;
/** Images are budgeted apart from text: a native screenshot may be several MiB and is shown whole. */
const MAX_RETAINED_IMAGE_CHARS = MAX_CODEMODE_IMAGE_CHARS;
const MAX_SHOWN_IMAGE_CHARS = MAX_CODEMODE_IMAGE_CHARS;
/** Image data handed to the script per result; larger images stay host-side behind show(ref). */
const MAX_SCRIPT_IMAGE_CHARS = 256 * 1024;
const TOOL_RESULT_DECLARATION = 'type ToolResult = { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details: unknown; isError?: boolean; ref: string; outputs: Array<{ref:string;format:"text"|"json";complete:boolean|"unknown"}> };\n';
// Only the script projection supplies an empty record. The JSON bridge gives
// each result its own object, while show(), evidence and history retain the original.
const EMPTY_SCRIPT_DETAILS = Object.freeze({});
const MAX_DESCRIBE_PAGE_CHARS = 16_000;
const MAX_DESCRIBE_SCHEMA_CHARS = 64 * 1024;
const MAX_DESCRIBE_TOOLS = 16;
const UNAVAILABLE_DOCUMENTATION = "[TOOL_UNAVAILABLE] One or more requested tools are not active in this script. Check ALL_TOOLS and direct top-level schemas. If tools.tool_search is available, search once with {query:name,exact:true}; only returned names can be activated. If no match is returned, choose a current tool instead of repeating a historical name. Newly activated tools use callTool(name,args) in the same script. Excluded tools stay unavailable.";
const ALLOW_FAILURE = Object.freeze({ allowFailure: true });
const REQUEST_REVIEW = Object.freeze({ review: true });
const REVIEW_ALLOW_FAILURE = Object.freeze({ review: true, allowFailure: true });

/** Host-local distinction only; ordinary rejection handling is proved by the VM. */
class ChildToolFailure extends Error {}

export function nestedAllowed(tool: Pick<AgentTool, "orchestration" | "modelOnly" | "interactionBoundary">): boolean {
	return !tool.orchestration && !tool.modelOnly && !tool.interactionBoundary;
}
function message(error: unknown): string { return error instanceof Error ? error.message : "Codemode execution failed"; }
const SUMMARY_TAIL_OPTIONS = Object.freeze({ maxLines: 3, maxBytes: 256 });
function preview(result: ToolResultMessage): string {
	for (const block of result.content) if (block.type === "text") return result.isError
		? codemodeFailureWindow(block.text)
		: block.text.slice(0, CODEMODE_DISPLAY_PREVIEW_CHARS);
	return "";
}
function descriptorName(tool: CodemodeTool): string { return tool.name; }
function splitsSurrogatePair(text: string, offset: number): boolean {
	const before = text.charCodeAt(offset - 1), after = text.charCodeAt(offset);
	return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}
function unicodePrefix(text: string, limit: number): string {
	return text.slice(0, splitsSurrogatePair(text, limit) ? limit - 1 : limit);
}
/** Audio and large images stay host-side and are attached whole by show(ref). */
function scriptContent(content: readonly InputContent[]): InputContent[] {
	const copy: InputContent[] = [];
	for (const block of content) {
		copy.push(block.type !== "text"
			? { type: "text", text: `[${block.type} ${block.mimeType} (${block.data.length} base64 chars) held by the host; attach it with await show(result.ref)]` }
			: block);
	}
	return copy;
}
function compareChildSequence(a: ChildFact, b: ChildFact): number { return (a.sequence ?? 0) - (b.sequence ?? 0); }
function hasRuntimeFact(facts: readonly ChildFact[], id: number): boolean {
	for (const fact of facts) if (fact.runtimeCallId === id) return true;
	return false;
}
function requiredReadBlocks(content: readonly ToolResultPresentationContent[]): number {
	let lines = false;
	for (let index = 0; index < content.length; index++) {
		const block = content[index]!;
		if (block.type !== "text") continue;
		if (block.readBoundary === "lines") lines = true;
		else if (lines && block.readBoundary === "metadata") return index + 1;
	}
	return content.length;
}
/** The read survived only if its exact blocks occupy their own positions; equal text elsewhere is not this read. */
function readSurvived(read: CodemodeReadEvent, visible: readonly InputContent[], start = read.parentContentIndex): boolean {
	const count = read.requiredContentBlocks ?? read.content.length;
	if (count === 0 || start < 0 || start + count > visible.length) return false;
	for (let offset = 0; offset < count; offset++) {
		const block = read.content[offset]!, shown = visible[start + offset]!;
		if (block.type !== "text" || shown.type !== "text" || block.text !== shown.text) return false;
	}
	return true;
}
/** Tool call IDs should be unique; a repeated ID in the same batch is matched once, at its newest result. */
function hasNewerResult(messages: readonly Message[], index: number, end: number, toolCallId: string): boolean {
	for (let later = index + 1; later <= end; later++) {
		const message = messages[later]!;
		if (message.role === "toolResult" && message.toolCallId === toolCallId) return true;
	}
	return false;
}

/** Session owner. Runtime is imported only at first execution; no VM on the startup path. */
export class CodemodeController {
	readonly definition: ToolDefinition;
	private tools: readonly AgentTool<any>[] = EMPTY_TOOLS;
	private descriptors: CodemodeTool[] = [];
	/** Same mapping the sandbox derives from the registered names; see assignCodemodeIdentifiers. */
	private identifiers = new Map<string, string>();
	private readonly activeIdentifiers = () => this.identifiers;
	/** Script identifier to registered name, for describeTools. */
	private identifierNames = new Map<string, string>();
	/** Weak identities bind documentation pages to live definitions without retaining their text. */
	private documentationVersions = new WeakMap<AgentTool<any>, number>();
	private nextDocumentationVersion = 0;
	private documentationRevisionPrefix: string | undefined;
	private documentationCatalogRevision = 0;
	/** One selection only: at most 16 x 65536 UTF-16 units; no description or tool references. */
	private documentationSnapshot: { revision: string; schemas: string[] } | undefined;
	private sandbox: CodemodeSandbox | undefined;
	private current: Invocation | undefined;
	mediaUsage() {
		const current = this.current;
		return { images: current?.shownImages ?? 0, chars: current?.shownImageChars ?? 0,
			audioChars: current?.shownAudioChars ?? 0, remaining: current?.remainingAudioBytes };
	}
	private readonly store = new CodemodeStore();
	private readonly outputs = new CodemodeOutputs();
	private readonly serializer = new BoundedJson();
	private readonly displayedReads = new Map<string, DisplayedRead[]>();
	private visibleReads: CodemodeReadEvent[] = [];
	/** A projection closed the batch whose reads are in displayedReads; the next script starts a new batch. */
	private readsProjected = false;
	private pendingStore: { id: string; writes: CodemodeStoreWrites } | undefined;
	private restoreError: string | undefined;
	private closed = false;
	private readonly namespaces?: NamespaceCatalog;
	private readonly saveStore: (values: Readonly<Record<string, unknown>>) => void;
	private readonly saveCall: ((entry: unknown) => void) | undefined;
	private readonly saveResult: ((entry: unknown) => void) | undefined;

	constructor(saveStore: (values: Readonly<Record<string, unknown>>) => void, saveCall?: (entry: unknown) => void, saveResult?: (entry: unknown) => void, namespaces?: NamespaceCatalog) {
		this.namespaces = namespaces;
		this.saveStore = saveStore;
		this.saveCall = saveCall;
		this.saveResult = saveResult;
		this.definition = { name: CODEMODE_NAME, label: "Codemode", description: CODEMODE_DESCRIPTION,
			promptSnippet: "Run JavaScript to call ordinary tools via tools.NAME(args) or callTool(name,args)",
			promptGuidelines: ["Write JavaScript inside codemode. Start with useful work. Skip startup tool inventories. If availability is uncertain, check the needed name with \"read\" in tools and use it in that same script. Put shell text in the shell tool's command string and bind the awaited result before using it. Call control tools directly. Group known independent reads or checks with batch(). Continue computable steps in-script and return only the fields or source ranges needed for your next decision. Native revisions permit same-script edits under normal authorization."],
			parameters: CODEMODE_PARAMETERS, constrainedSampling: CODEMODE_SAMPLING, reachesTools, orchestration: true, executionMode: "sequential",
			prepareArguments: args => typeof args === "string" ? { code: args } : args as { code: string },
			execute: (_id, args, signal, _update, ctx, context) => this.execute((args as { code: string }).code, context, signal, ctx) };
	}
	recordInvocation(parent: string | undefined, id: string, name: string, args: unknown): void {
		const invocation = this.current;
		if (!parent || !id.startsWith(parent + ":nested:") || !CODEMODE_MUTATION_NAMES.has(name)) return;
		try {
			// The dispatcher has already validated this ordinary file invocation.
			// Preserve its complete source once, including delegated child calls;
			// a display serializer's cap must not become a public target-count cap.
			this.saveCall?.({ version: 1, parentToolCallId: parent, call: { type: "toolCall", id, name, arguments: structuredClone(args) } });
		} catch (error) {
			if (invocation && parent === invocation.context.parentToolCallId) {
				invocation.failed = true;
				(invocation.failedRecordings ??= []).push(id);
			}
			throw error;
		}
	}

	setTools(tools: readonly AgentTool<any>[]): void {
		if (this.closed || this.tools === tools) return;
		this.tools = tools;
		this.documentationCatalogRevision++;
		this.documentationSnapshot = undefined;
		const descriptors: CodemodeTool[] = [];
		for (const tool of tools) {
			if (!nestedAllowed(tool)) continue;
			const name = tool.name;
			const fullDescription = tool.fullDescription ?? tool.description;
			const summary = fullDescription.length <= 1024 ? fullDescription : unicodePrefix(fullDescription, 900) + "\n[Summary only; await describeTools([name]) for full instructions.]";
			descriptors.push({ name, description: summary, inputSchema: tool.parameters as never,
				execute: (args, context) => this.invoke(name, args, undefined, context.callId) });
		}
		const identifiers = assignCodemodeIdentifiers(descriptors.map(descriptorName));
		if (this.sandbox) {
			for (const previous of this.descriptors) this.sandbox.unregisterTool(previous.name);
			for (const descriptor of descriptors) this.sandbox.registerTool(descriptor);
		}
		this.descriptors = descriptors;
		this.identifiers = identifiers;
		this.identifierNames.clear();
		for (const [name, identifier] of identifiers) this.identifierNames.set(identifier, name);
	}

	restoreStore(value?: unknown): void { this.pendingStore = undefined; this.store.restore(value); this.restoreError = undefined; this.clearReadEvidence(); this.outputs.clear(); }
	failStoreRestore(error: unknown): void {
		this.outputs.clear();
		this.pendingStore = undefined;
		this.store.reset();
		this.clearReadEvidence();
		this.restoreError = message(error).slice(0, 512);
	}
	finalizeStore(id: string, failed: boolean): void {
		const pending = this.pendingStore;
		if (pending?.id !== id) return;
		this.pendingStore = undefined;
		if (failed || this.closed) return;
		const previous = this.store.snapshot;
		if (this.store.apply(pending.writes)) {
			try { this.saveStore(this.store.snapshot); }
			catch (error) { this.store.restore(previous); throw error; }
		}
	}
	/** Completion hook boundary: never leave an OK summary after store/observer failure. */
	observationFailed(result: AgentToolResult<any>, error: unknown): AgentToolResult<any> {
		const content: InputContent[] = [];
		const display = result.details?.codemode;
		let digest = display?.summaryDigest;
		for (const block of result.content) {
			if (block.type === "text" && (block.text.startsWith("[CODEMODE_OK]") || block.text.startsWith("[CODEMODE_PARTIAL]")) && codemodeTextDigest(block.text) === digest) {
				const text = "[CODEMODE_FAILED]" + block.text.slice(block.text.indexOf("]") + 1);
				digest = codemodeTextDigest(text);
				content.push({ type: "text", text });
			} else content.push(block);
		}
		content.push({ type: "text", text: `[CODEMODE_OBSERVATION_FAILED] ${message(error).slice(0, 1000)}. Completed side effects are not rolled back; do not repeat mutations.` });
		return { ...result, content, isError: true, details: display ? { ...result.details, codemode: { ...display, status: "failed", summaryDigest: digest } } : result.details };
	}
	clearReadEvidence(): void { this.displayedReads.clear(); this.visibleReads.length = 0; this.readsProjected = false; }
	discardVisibleReads(): void { this.visibleReads.length = 0; }
	/** Projection retains canonical block identities before transport strips the markers.
	 * Remap only the original native span, never a textually equal script copy.
	 */
	recordToolResultProjection(source: ToolResultMessage, retained: readonly ToolResultPresentationContent[], canonical: readonly ToolResultPresentationContent[], transport: readonly ToolResultPresentationContent[], visible: readonly ToolResultPresentationContent[]): void {
		const reads = this.displayedReads.get(source.toolCallId);
		if (!reads) return;
		for (const read of reads) {
			read.projectedContentIndex = -1;
			if (!readSurvived(read, source.content)) continue;
			// A validated cache hit may own equivalent blocks from an earlier message array.
			const first = canonical[read.parentContentIndex]!;
			const start = retained.indexOf(first);
			if (start < 0) continue;
			const finalStart = transport === visible ? start : visible.indexOf(transport[start]!);
			if (finalStart < 0) continue;
			const required = read.requiredContentBlocks ?? read.content.length;
			let count = 0;
			while (count < required && retained[start + count] === canonical[read.parentContentIndex + count]
				&& visible[finalStart + count] === transport[start + count]) count++;
			if (count === required) read.projectedContentIndex = finalStart;
		}
	}

	/** Called only on the actual model projection, never previews; exact native blocks must survive. */
	recordProjection(messages: readonly Message[], remapped = false): void {
		this.visibleReads.length = 0;
		this.readsProjected = true;
		if (this.displayedReads.size === 0) return;
		// Pending reads belong to the latest tool batch: its contiguous results. Never search
		// an older batch to compensate for truncation of the current one.
		let end = messages.length - 1;
		while (end >= 0 && messages[end]!.role !== "toolResult") end--;
		for (let index = end; index >= 0; index--) {
			const result = messages[index]!;
			if (result.role !== "toolResult") break;
			if (result.toolName !== CODEMODE_NAME) continue;
			const reads = this.displayedReads.get(result.toolCallId);
			if (!reads || hasNewerResult(messages, index, end, result.toolCallId)) continue;
			for (const read of reads) {
				if (this.visibleReads.length >= MAX_SHOWN_READS) return;
				if (readSurvived(read, result.content, remapped ? read.projectedContentIndex : read.parentContentIndex)) this.visibleReads.push(read);
			}
		}
	}
	async admitVisibleReads(emit: (event: CodemodeReadEvent) => Promise<void>): Promise<void> {
		if (this.visibleReads.length === 0) return;
		const reads = this.visibleReads;
		this.visibleReads = [];
		this.displayedReads.clear();
		for (const read of reads) await emit(read);
	}

	private requireInvocation(): Invocation {
		if (!this.current || this.current.signal?.aborted) throw new Error("Codemode invocation ended or was cancelled");
		return this.current;
	}
	private async invoke(name: string, args: unknown, options?: unknown, runtimeCallId?: number, lookupSignal?: AbortSignal): Promise<unknown> {
		const invocation = this.requireInvocation();
		const sequence = ++invocation.started;
		invocation.pending++;
		try {
			if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options)
				|| (options as { allowFailure?: unknown }).allowFailure !== undefined && typeof (options as { allowFailure?: unknown }).allowFailure !== "boolean"
				|| (options as { review?: unknown }).review !== undefined && typeof (options as { review?: unknown }).review !== "boolean")) {
				throw new Error("callTool options must be an object with optional boolean allowFailure and review");
			}
			const allowFailure = (options as { allowFailure?: boolean } | undefined)?.allowFailure === true;
			const review = (options as { review?: boolean } | undefined)?.review === true;
			let expectedTool: AgentTool<any> | undefined;
			if (lookupSignal && invocation.namespaces) {
				try {
					const group = invocation.namespaces.group(name);
					if (group) {
						if (typeof group === "string") name = group;
						else {
							await group.registration.wait(lookupSignal, DEFAULT_TIMEOUT_MS);
							lookupSignal.throwIfAborted();
							this.requireInvocation();
							name = invocation.namespaces.resolve(group, name, invocation.context);
						}
						expectedTool = invocation.context.findTool(name);
						if (!expectedTool) throw new Error("[TOOL_NAMESPACE_UNAVAILABLE] Tool is no longer active.");
					}
				} catch (error) { throw new ChildToolFailure(message(error)); }
			}
			return await this.runChild(invocation, name, args, allowFailure, review, sequence, runtimeCallId, expectedTool);
		}
		catch (error) {
			const systemFailure = !(error instanceof ChildToolFailure);
			invocation.failed ||= systemFailure;
			let fact: ChildFact | undefined;
			for (const candidate of invocation.facts) if (candidate.sequence === sequence) { fact = candidate; break; }
			if (!fact) {
				fact = { toolCallId: `${invocation.context.parentToolCallId}:runtime:${runtimeCallId ?? sequence}`, toolName: name,
					sequence, runtimeCallId, isError: true, preview: message(error).slice(0, CODEMODE_DISPLAY_PREVIEW_CHARS),
					executed: systemFailure ? "unknown" : false, executionStatus: systemFailure ? undefined : "not_executed", failureHandled: false };
				invocation.facts.push(fact);
			}
			fact.systemFailure = systemFailure || fact.systemFailure === true;
			throw error;
		}
		finally {
			if (--invocation.pending === 0) { invocation.resolveIdle?.(); invocation.resolveIdle = undefined; }
		}
	}
	private async runChild(invocation: Invocation, name: string, args: unknown, allowFailure: boolean, review: boolean, sequence: number, runtimeCallId?: number, expectedTool?: AgentTool<any>): Promise<unknown> {
		if (!args || typeof args !== "object" || Array.isArray(args)) throw new ChildToolFailure("Tool arguments must be an object");
		const input = args as Record<string, unknown>;
		// Validate before effects; argument objects are never retained by the ref cache.
		this.serializer.stringify(input, 256 * 1024);
		const startedAt = Date.now();
		const raw = await invocation.context.callTool(name, input, expectedTool ? { allowFailure, review, expectedTool } : review ? allowFailure ? REVIEW_ALLOW_FAILURE : REQUEST_REVIEW : allowFailure ? ALLOW_FAILURE : undefined);
		const systemFailure = !!raw.observationFailure || invocation.signal?.aborted === true || raw.details?.requiresVerification === true
			|| invocation.failedRecordings?.includes(raw.toolCallId) === true;
		const batchPartial = raw.isError && name === "file_batch" && completedFileBatchFailure(raw.details) && !systemFailure;
		const failureHandled = raw.isError && (allowFailure || batchPartial) && !systemFailure;
		const fact: ChildFact = { toolCallId: raw.toolCallId, toolName: raw.toolName, isError: raw.isError,
			preview: raw.observationFailure ? codemodeFailureWindow(raw.observationFailure.error) : preview(raw), inputSummary: codemodeInputSummary(input), sequence, runtimeCallId, systemFailure, durationMs: Date.now() - startedAt,
			executed: raw.executionStatus !== "not_executed", resultComplete: "unknown", displayLimited: false, failureHandled };
		if (name === "bash" || name === "powershell") {
			const execution = readShellExecution(raw.details);
			if (execution) {
				fact.executionStatus = execution.executionStatus; fact.exitCode = execution.exitCode; fact.executed = execution.started;
				fact.resultComplete = execution.output.complete; fact.outputTruncated = execution.output.tailTruncated;
				if (execution.termination === "cancelled") fact.cancelled = isCleanShellCancellation(execution) && !raw.observationFailure;
			} else if (!raw.isError) {
				const id = acceptedShellTaskId(raw.details);
				if (id) fact.backgroundTaskId = id;
			}
		}
		if (raw.executionStatus === "not_executed") { fact.executionStatus = "not_executed"; fact.executed = false; }
		invocation.facts.push(fact);
		invocation.failed ||= systemFailure;
		if (CODEMODE_MUTATION_NAMES.has(name) && this.saveResult) {
			// Receipts carry the tool's own outcome. An end-event observation failure, set only by the
			// agent loop, still fails this script but is recorded beside the receipt, not inside it.
			const observation = raw.observationFailure;
			const isError = observation ? observation.executionIsError : raw.isError;
			let details: string | undefined;
			try { details = this.serializer.stringify(raw.details, 1024 * 1024); }
			catch (error) {
				invocation.failed = true;
				// Preserve the observed outcome even when optional metadata cannot be saved.
				// This is not a mutation receipt and must never authorize replay or claim rollback.
				const entry: CodemodeResultEntry = { version: 1, parentToolCallId: invocation.context.parentToolCallId,
					result: { role: "toolResult", toolCallId: raw.toolCallId, toolName: name, isError, timestamp: raw.timestamp,
						content: [], details: { codemodeResultError: message(error).slice(0, 512), requiresVerification: true } } };
				if (observation) entry.observationError = observation.error;
				this.saveResult(entry);
				throw new Error("[CODEMODE_RESULT_PROCESSING_FAILED] The tool returned, but its details could not be persisted. Its observed status was recorded; verify current state without repeating completed mutations.");
			}
			const entry: CodemodeResultEntry = { version: 1, parentToolCallId: invocation.context.parentToolCallId,
				result: { role: "toolResult", toolCallId: raw.toolCallId, toolName: name, isError, timestamp: raw.timestamp,
					content: [], details: details === undefined ? undefined : JSON.parse(details) } };
			if (observation) entry.observationError = observation.error;
			this.saveResult(entry);
		}
		const ref = `${invocation.prefix}:${++invocation.issued}`;
		fact.ref = ref;
		let outputs: OutputReference[] = [];
		let result: ToolResultMessage;
		try {
			const captured = await this.outputs.capture(raw, ref);
			outputs = captured.outputs;
			fact.outputRefs = outputs;
			result = await boundCodemodeResult(raw, this.serializer, captured.structured, invocation.extensionContext?.model);
		}
		catch (error) { invocation.failed = true; throw error; }
		if (result.details?.codemodeOutput?.capped === true) fact.resultComplete = false;
		fact.displayLimited = result.content !== raw.content;
		for (const block of result.content) if (block.type === "text") {
			if (!raw.isError) fact.preview = block.text.slice(0, CODEMODE_DISPLAY_PREVIEW_CHARS);
			fact.previewTruncated = block.text.length > CODEMODE_DISPLAY_PREVIEW_CHARS;
			break;
		}
		fact.outputDigests = codemodeOutputDigests(result.content);
		fact.outputPath = result.details?.codemodeOutput?.path ?? result.details?.fullOutputPath;
		let contentChars = 0, imageChars = 0, audioChars = 0, audioBytes = 0, mediaFrames = 0;
		for (const block of result.content) {
			if (block.type === "text") contentChars += block.text.length;
			else if (block.type === "image") {
				imageChars += block.data.length;
				if (name === "read_media") mediaFrames++;
			}
			else {
				audioChars += block.data.length;
				const ctx = invocation.extensionContext;
				const model = ctx?.model;
				if (model && acceptsAudio(model, "toolResult")) {
					invocation.remainingAudioBytes ??= remainingToolAudioBytes(ctx, model);
					audioBytes += reserveAudioBytes(block);
				}
			}
		}
		const chars = contentChars + (this.serializer.stringify(result.details, 128 * 1024)?.length ?? 0);
		const readInput = name === "read" && typeof input.path === "string" && input.path.length <= 32768
			&& (input.offset === undefined || typeof input.offset === "number") && (input.limit === undefined || typeof input.limit === "number")
			? { path: input.path, offset: input.offset, limit: input.limit } : undefined;
		const record: ChildRecord = { result, input: readInput, chars, contentChars, imageChars, audioChars, audioBytes, mediaFrames, fact, recovery: undefined, recoveryAttempted: false, recoveryPending: undefined, automaticallyShown: false };
		while ((invocation.retainedChars + chars > MAX_CODEMODE_RETAINED_CHARS
			|| invocation.retainedImageChars + imageChars > MAX_RETAINED_IMAGE_CHARS
			|| invocation.retainedAudioChars + audioChars > MAX_CODEMODE_AUDIO_CHARS
			|| invocation.records.size >= MAX_CODEMODE_RETAINED_RESULTS) && invocation.records.size) {
			const oldest = invocation.records.keys().next().value!;
			const evicted = invocation.records.get(oldest)!;
			invocation.retainedChars -= evicted.chars;
			invocation.retainedImageChars -= evicted.imageChars;
			invocation.retainedAudioChars -= evicted.audioChars;
			invocation.records.delete(oldest);
			invocation.evicted.set(oldest, evicted.fact);
			evicted.fact.evicted = true;
			invocation.recovering.set(oldest, evicted);
			try { await this.recoverRecord(evicted); }
			finally { invocation.recovering.delete(oldest); }
		}
		if (chars <= MAX_CODEMODE_RETAINED_CHARS && imageChars <= MAX_RETAINED_IMAGE_CHARS) {
			invocation.records.set(ref, record);
			invocation.retainedChars += chars;
			invocation.retainedImageChars += imageChars;
			invocation.retainedAudioChars += audioChars;
		} else {
			invocation.evicted.set(ref, fact);
			fact.evicted = true;
			await this.recoverRecord(record);
		}
		const retainedProtection = !raw.isError && CODEMODE_MUTATION_NAMES.has(name) && typeof raw.details?.skippedProtected === "number" && raw.details.skippedProtected > 0;
		if (batchPartial || retainedProtection) {
			// Completed item outcomes remain visible even when the script omits show().
			await this.show(ref); record.automaticallyShown = true;
		}
		if (result.isError && !failureHandled) {
			// Failure throws before the script can show(ref). Preserve partial browser
			// receipts in the bounded parent output, without duplicating its traceback.
			if (name === "browser_exec") for (let index = 1; index < result.content.length; index++) {
				const block = result.content[index]!;
				if (invocation.shown.length >= 256) break;
				if (block.type === "text") {
					const remaining = MAX_SHOWN_CHARS - invocation.shownChars;
					if (remaining <= 0) break;
					const notice = "\n… partial browser output truncated by the parent display budget";
					const text = block.text.length > remaining
						? unicodePrefix(block.text, Math.max(0, remaining - notice.length)) + notice.slice(0, remaining) : block.text;
					invocation.shown.push(text === block.text ? block : { type: "text", text });
					invocation.shownChars += text.length;
				} else if (block.type === "image" && invocation.shownImageChars + block.data.length <= MAX_SHOWN_IMAGE_CHARS) {
					invocation.shown.push(block);
					invocation.shownImageChars += block.data.length;
					invocation.shownImages++;
				}
			}
			// Complete short diagnostics preserve native wrapper identity used by the UI
			// to recognize a child exception. Long output needs cause plus bounded tail.
			const diagnostic = codemodeChildDiagnostic(fact.preview);
			throw new ChildToolFailure(`[${ref}] ${diagnostic}${fact.outputPath ? "\nOutput: " + fact.outputPath : ""}`);
		}
		const content = audioChars || mediaFrames || imageChars > MAX_SCRIPT_IMAGE_CHARS ? scriptContent(result.content) : result.content;
		return { content, details: result.details === undefined ? EMPTY_SCRIPT_DETAILS : result.details, isError: result.isError, ref, outputs, executed: fact.executed, resultComplete: fact.resultComplete,
			failureHandled, failureReason: result.isError ? codemodeFailureReason(fact.preview, "model") : undefined };
	}
	private show(ref: unknown): unknown {
		const invocation = this.requireInvocation();
		const record = typeof ref === "string" ? invocation.records.get(ref) ?? invocation.recovering.get(ref) : undefined;
		if (!record) {
			const evicted = typeof ref === "string" ? invocation.evicted.get(ref) : undefined;
			if (!evicted) { invocation.failed = true; throw new Error("Unknown or expired result reference; references belong to the current script"); }
			invocation.displayLimited = evicted.displayLimited = true;
			return { evicted: true, ref, path: evicted.outputPath, capped: evicted.recoveryCapped, recoveryError: evicted.recoveryError };
		}
		if (record.automaticallyShown) return;
		const limited = invocation.shownChars + record.contentChars > MAX_SHOWN_CHARS
			|| invocation.shown.length + record.result.content.length > 256
			|| invocation.shownImageChars + record.imageChars > MAX_SHOWN_IMAGE_CHARS
			|| record.mediaFrames > 0 && invocation.shownImages + record.mediaFrames > MAX_KEPT_IMAGES
			|| invocation.shownAudioChars + record.audioChars > MAX_CODEMODE_AUDIO_CHARS
			|| record.audioBytes > 0 && record.audioBytes > invocation.remainingAudioBytes!;
		if (limited) return this.showLimited(invocation, record);
		// Charge only successfully shown groups, including a repeated show of the same ref.
		if (record.audioBytes) invocation.remainingAudioBytes! -= record.audioBytes;
		this.appendShown(invocation, record, false);
	}
	/** Only display overflow crosses an I/O boundary. Ordinary show remains synchronous. */
	private async showLimited(invocation: Invocation, record: ChildRecord): Promise<void> {
		invocation.displayLimited = record.fact.displayLimited = true;
		if (record.mediaFrames) throw new Error("Cannot show this media group in full. Request fewer frames or a shorter interval.");
		// Text recovery cannot represent an audio group. Reject it before appending any block.
		if (record.audioChars) throw new Error("Cannot show this audio result in full. Compact the session or request a shorter interval or fewer frames.");
		invocation.pending++;
		try { await this.recoverRecord(record); this.appendShown(invocation, record, true); }
		catch (error) { invocation.failed = true; throw error; }
		finally { if (--invocation.pending === 0) { invocation.resolveIdle?.(); invocation.resolveIdle = undefined; } }
	}
	private appendShown(invocation: Invocation, record: ChildRecord, limited: boolean): void {
		const shownIndex = invocation.shown.length;
		for (const block of record.result.content) {
			if (invocation.shown.length >= 256) break;
			if (block.type === "audio") {
				invocation.shownAudioChars += block.data.length;
				invocation.shown.push(block);
			} else if (block.type === "image") {
				if (invocation.shownImageChars + block.data.length > MAX_SHOWN_IMAGE_CHARS) continue;
				invocation.shownImageChars += block.data.length;
				invocation.shownImages++;
				invocation.shown.push(block);
			} else {
				const remaining = MAX_SHOWN_CHARS - invocation.shownChars;
				if (remaining <= 0) continue;
				const text = block.text.length > remaining ? unicodePrefix(block.text, remaining) : block.text;
				invocation.shownChars += text.length;
				invocation.shown.push(text === block.text ? block : { type: "text", text });
			}
		}
		if (!limited && record.input && record.result.toolName === "read" && !record.result.isError &&
			(record.result.content as unknown as Record<symbol, unknown>)[MUTATION_READ_SOURCE] && invocation.reads.length < MAX_SHOWN_READS) {
			// Offset within shown blocks; execute() adds the final position of the first shown block.
			invocation.reads.push({ type: "codemode_read", toolCallId: record.result.toolCallId, parentToolCallId: invocation.context.parentToolCallId,
				input: record.input, content: record.result.content, details: record.result.details, parentContentIndex: shownIndex, projectedContentIndex: -1,
				requiredContentBlocks: requiredReadBlocks(record.result.content) });
		}
	}
	private async recoverRecord(record: ChildRecord): Promise<void> {
		if (!record.recoveryAttempted) {
			record.recoveryAttempted = true;
			record.recoveryPending = persistCodemodeResult(record.result, this.serializer);
		}
		try {
			if (record.recoveryPending) record.recovery = await record.recoveryPending;
			if (record.recovery) {
				record.fact.outputPath = record.recovery.path;
				record.fact.recoveryCapped = record.recovery.capped;
				if (record.recovery.capped) record.fact.resultComplete = false;
			}
		} catch (error) { record.fact.recoveryError = message(error).slice(0, 512); }
		finally { record.recoveryPending = undefined; }
	}
	private async describePending(invocation: Invocation, names: unknown[], options: unknown, signal: AbortSignal): Promise<string> {
		const namespaces = invocation.namespaces!;
		const selected = await namespaces.documents(names, signal);
		signal.throwIfAborted();
		if (this.requireInvocation() !== invocation) throw new Error("Codemode invocation ended");
		for (let i = 0; i < names.length; i++) {
			const name = names[i];
			if (typeof name !== "string") continue;
			const group = selected.get(name);
			if (group) names[i] = namespaces.resolve(group, name, invocation.context);
		}
		return this.describe(names, options);
	}

	private describe(names: unknown, options?: unknown, signal?: AbortSignal): string | Promise<string> {
		const invocation = this.requireInvocation();
		if (!Array.isArray(names) || names.length > MAX_DESCRIBE_TOOLS) throw new Error("describeTools expects up to 16 names");
		if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) throw new Error("describeTools options must be an object");
		const { offset = 0, limit = 8000, format = "typescript", revision } = (options ?? {}) as { offset?: number; limit?: number; format?: string; revision?: string };
		if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 256 || limit > MAX_DESCRIBE_PAGE_CHARS || (format !== "typescript" && format !== "json") || (revision !== undefined && (typeof revision !== "string" || revision.length > 512))) {
			throw new Error("describeTools expects offset >= 0, limit 256..16000, and format 'typescript' or 'json'");
		}
		if (offset > 0 && revision === undefined) throw new Error("describeTools continuation requires the revision returned by page one; restart at offset:0.");
		if (signal && invocation.namespaces) return this.describePending(invocation, names, options, signal);
		// Revalidate the live selection before reusing serialized schema text. Full descriptions
		// remain query-owned references; no work is added to child/progress delivery.
		const described: AgentTool<any>[] = [];
		const direct: string[] = [];
		let unavailable = false;
		let currentRevision = (this.documentationRevisionPrefix ??= randomUUID()) + ":" + this.documentationCatalogRevision + ":" + format + ":";
		for (const requested of names) {
			if (typeof requested !== "string") continue;
			// ALL_TOOLS lists script identifiers; accept them as well as registered names.
			const alias = this.identifierNames.get(requested);
			const tool = invocation.context.findTool(requested) ?? (alias === undefined ? undefined : invocation.context.findTool(alias));
			if (!tool) { unavailable = true; continue; }
			let version = this.documentationVersions.get(tool);
			if (version === undefined) this.documentationVersions.set(tool, version = ++this.nextDocumentationVersion);
			if (!nestedAllowed(tool)) {
				if (!direct.includes(tool.name)) { direct.push(tool.name); currentRevision += "direct-" + version + ","; }
				continue;
			}
			if (described.includes(tool)) continue;
			described.push(tool);
			currentRevision += version + ",";
		}
		currentRevision += unavailable ? "unavailable" : "";
		if (revision !== undefined && revision !== currentRevision) {
			this.documentationSnapshot = undefined;
			throw new Error("[TOOL_DOCUMENTATION_CHANGED] Tool definitions or selection changed. Discard earlier pages and restart describeTools at offset:0 without a revision.");
		}
		const directGuidance = direct.length > 0
			? `[TOOL_DIRECT_ONLY] ${direct.join(", ")} must be called directly outside CodeMode using the top-level tool schema. Searching again or launching an external agent CLI is not a substitute.\n` : "";
		if (described.length === 0) { this.documentationSnapshot = undefined; return directGuidance + (unavailable ? UNAVAILABLE_DOCUMENTATION : ""); }
		let snapshot = this.documentationSnapshot;
		if (snapshot?.revision !== currentRevision) {
			this.documentationSnapshot = undefined;
			const schemas: string[] = [];
			for (const tool of described) {
				let schema: string;
				if (format === "json") {
					try { schema = this.serializer.stringify(tool.parameters, MAX_DESCRIBE_SCHEMA_CHARS) ?? "unknown"; }
					catch { schema = "[Schema exceeds the 65536-character structural safety limit or is not serializable; do not guess arguments.]"; }
				} else {
					schema = renderToolSignature({ name: tool.name, inputSchema: tool.parameters as never }, { inputMaxChars: 16_000, identifier: this.identifiers.get(tool.name), outputType: "ToolResult" });
					if (schema.length > MAX_DESCRIBE_SCHEMA_CHARS) schema = "[Signature exceeds the structural safety limit; use format:'json' for input constraints.]";
				}
				if (tool.outputSchema) {
					let output: string;
					try { output = this.serializer.stringify(tool.outputSchema, MAX_DESCRIBE_SCHEMA_CHARS) ?? "unknown"; }
					catch { output = "[Output schema exceeds the documentation limit.]"; }
					schema += "\nStructured output JSON Schema (the script receives ToolResult):\n" + output;
				}
				schemas.push(schema);
			}
			snapshot = this.documentationSnapshot = { revision: currentRevision, schemas };
		}
		const parts: string[] = [TOOL_RESULT_DECLARATION];
		if (directGuidance) parts.push(directGuidance);
		if (unavailable) parts.push(UNAVAILABLE_DOCUMENTATION, "\n");
		for (let index = 0; index < described.length; index++) {
			const tool = described[index]!;
			parts.push(`\nTool: ${tool.name}\n`, tool.fullDescription ?? tool.description, "\n");
			if (tool.name === "bash" || tool.name === "powershell") parts.push("For native foreground commands, read result.details.shellExecution.exitCode.\n");
			if (tool.name === "powershell") parts.push("For grouped JSON rows, use $rows = @($map.GetEnumerator() | ForEach-Object { [pscustomobject]@{key=$_.Key; count=$_.Value} }); ConvertTo-Json -InputObject $rows -Compress. In JavaScript use row.key and row.count. PowerShell pipelines flatten emitted arrays.\n");
			parts.push(`Call: await callTool(${JSON.stringify(tool.name)}, args). Use this exact registered name with the current schema below.\n`);
			if (format === "json") parts.push("Input JSON Schema:\n", snapshot.schemas[index]!, "\nResult: ToolResult\n");
			else parts.push(snapshot.schemas[index]!, "\n");
		}
		parts.push("\nTypeScript is a summary; use format:'json' for exact input constraints, long defaults/patterns, or unknown types. ", CODEMODE_FAILURE_GUIDANCE,
			" Ref values belong only to this script. show(ref) reports eviction with a saved path. Audio stays on the host until show(ref). Recovery text omits audio bytes. Display limits do not change execution status.\n");
		let position = 0, pageOffset = offset, text = "", pageComplete = false;
		for (const part of parts) {
			let start = Math.max(0, pageOffset - position);
			if (!pageComplete && start < part.length && text.length < limit) {
				// Rewind an explicit mid-pair offset; shorten the end to keep the body within its limit.
				if (splitsSurrogatePair(part, start)) { start--; pageOffset--; }
				let end = Math.min(part.length, start + limit - text.length);
				if (splitsSurrogatePair(part, end)) end--;
				text += part.slice(start, end);
				// A shortened boundary must resume in this segment, not skip into the next one.
				pageComplete = end < part.length;
			}
			position += part.length;
		}
		const end = Math.min(position, pageOffset + text.length);
		if (end === position) this.documentationSnapshot = undefined;
		const continuation = end < position ? `\n[More tool documentation: describeTools with the same names/format, offset:${end}, limit:${limit}, revision:"${currentRevision}".]`
			: "\n[Tool documentation complete. No continuation is needed.]";
		return `[Tool documentation chars ${Math.min(pageOffset, position)}..${end} of ${position}; format:${format}; revision:${currentRevision}]\n${text}${continuation}`;
	}
	private async ensureSandbox(): Promise<CodemodeSandbox> {
		if (this.sandbox) return this.sandbox;
		const { CodemodeSandbox } = await import("@super-pi/codemode");
		if (this.closed) throw new Error("Codemode session is disposed");
		this.sandbox = new CodemodeSandbox({ reuseWorker: true, timeoutMode: "active", tools: this.descriptors, globals: [
			{ name: "callTool", spread: true, execute: (args, context) => {
				const [name, input, options] = args as unknown[];
				if (typeof name !== "string") { this.requireInvocation().failed = true; throw new Error("callTool requires a tool name"); }
				return this.invoke(name, input, options, context.callId, context.signal);
			} },
			{ name: "show", execute: ref => this.show(ref) },
			{ name: "readOutput", spread: true, execute: (args, context) => {
				this.requireInvocation();
				const [ref, options] = args as unknown[];
				return this.outputs.read(ref, options, context.signal);
			} },
			{ name: "describeTools", spread: true, execute: (args, context) => {
				const [names, options] = args as unknown[];
				return this.describe(names, options, context.signal);
			} },
		] });
		return this.sandbox;
	}
	private async execute(code: string, context: AgentToolExecutionContext | undefined, signal?: AbortSignal, extensionContext?: ExtensionContext) {
		if (!context || this.current || this.closed) throw new Error("Codemode requires an idle live orchestration context");
		if (this.restoreError) {
			const reason = this.restoreError;
			this.restoreError = undefined;
			return { content: [{ type: "text" as const, text: `[CODEMODE_STORE_RESTORE_FAILED] ${reason}. No tools were executed. Saved history is unchanged; this branch will continue with an empty store.` }], isError: true, details: undefined };
		}
		const parsed = parseCodemodeSource(code);
		const outputTokens = parsed.options.maxOutputTokens ?? 8000;
		if (outputTokens < 256 || outputTokens > 16384) throw new Error("Codemode max_output_tokens must be 256..16384; no tools were executed");
		const invocation: Invocation = { context, signal, extensionContext, prefix: randomUUID(), issued: 0, started: 0, records: new Map(), evicted: new Map(), recovering: new Map(), retainedChars: 0, retainedImageChars: 0,
			retainedAudioChars: 0, shownAudioChars: 0, shownChars: 0, shownImageChars: 0, shownImages: 0, shown: [], reads: [], facts: [], failed: false, failedRecordings: undefined, displayLimited: false, pending: 0, resolveIdle: undefined };
		this.current = invocation;
		let result: CodemodeResult;
		try {
			const catalog = this.namespaces;
			const groups = catalog?.groups();
			if (catalog && groups) {
				if (!context.findTool("mcp_search_tools")) {
					for (let i = groups.length - 1; i >= 0; i--) {
						if (groups[i]!.name.toLowerCase().startsWith("mcp__")) groups.splice(i, 1);
					}
				}
				if (groups.length) invocation.namespaces = new ScriptNamespaces(catalog, groups, this.activeIdentifiers);
			}
			const sandbox = await this.ensureSandbox();
			result = await sandbox.execute(parsed.code, { signal, pendingNamespaces: invocation.namespaces?.names, timeoutMs: parsed.options.timeoutMs, store: this.store.snapshot });
			let ordinaryFailuresHandled = result.ok && !result.unobservedGlobals?.length;
			for (const call of result.calls) if (call.status !== "ok" && !(call.status === "error" && call.failureHandled)) ordinaryFailuresHandled = false;
			const childFailed = await context.finish(ordinaryFailuresHandled);
			if (invocation.pending) await new Promise<void>(resolve => { invocation.resolveIdle = resolve; });
			invocation.facts.sort(compareChildSequence);
			let succeeded = 0, failedChildren = 0, handledFailures = 0, mayHaveSideEffects = false;
			let nonzeroExits = 0, hasOutputRecovery = false;
			for (const fact of invocation.facts) {
				if (fact.executed) mayHaveSideEffects = true;
				if (fact.executionStatus === "exited" && typeof fact.exitCode === "number" && fact.exitCode !== 0) nonzeroExits++;
				if (fact.outputPath || fact.outputRefs?.length) hasOutputRecovery = true;
				if (!fact.isError && !fact.systemFailure) { succeeded++; continue; }
				failedChildren++;
				fact.failureHandled = !fact.systemFailure && (fact.failureHandled === true
					|| fact.runtimeCallId !== undefined && result.handledCallIds?.includes(fact.runtimeCallId) === true);
				if (fact.failureHandled) handledFailures++;
			}
			const unhandled = failedChildren - handledFailures;
			let unobservedHelpers = 0;
			let primaryHelper: string | undefined;
			if (result.unobservedGlobals) for (const failure of result.unobservedGlobals) {
				if (hasRuntimeFact(invocation.facts, failure.id)) continue;
				if (!result.ok && failure.id === result.error.originCallId) primaryHelper = failure.name;
				else unobservedHelpers++;
			}
			let failed = invocation.failed || !result.ok || childFailed || unhandled > 0 || !!result.unobservedGlobals?.length;
			for (const call of result.calls) if (call.status !== "ok" && !(call.status === "error" && call.failureHandled)) failed = true;
			if (failed) this.documentationSnapshot = undefined;
			const content: InputContent[] = result.output;
			const beforeExecution = !result.ok && result.error.beforeExecution === true;
			if (result.ok && result.value !== undefined) content.push({ type: "text", text: typeof result.value === "string" ? result.value : JSON.stringify(result.value) });
			if (!result.ok) {
				const error = result.error;
				if (beforeExecution) {
					const location = error.sourceLocation;
					const position = location ? ` (line ${location.line}${location.byteColumn === undefined ? "" : `, byte column ${location.byteColumn}`})` : "";
					const reason = stripVTControlCharacters(error.message);
					let hint = "";
					if (reason === "unexpected end of string") {
						hint = " Check the JavaScript string delimiters around this location. A template must close with a backtick, including after interpolation.";
					} else if (location?.afterBacktick === true) {
						hint = " Check the backtick immediately before this position. If it belongs to embedded text, put that line in an ordinary quoted JavaScript string.";
					} else if (error.name === "SyntaxError" && reason === "expecting ';'") {
						hint = " If this line is a shell command, put it in the active shell tool's command string.";
					}
					content.push({ type: "text", text: `[CODEMODE_SCRIPT] ${error.name ?? "Error"}: Script did not start${position}. ${reason}${hint}` });
					if (location?.excerpt) content.push({ type: "text", text: `[Script source] ${stripVTControlCharacters(JSON.stringify(location.excerpt))}` });
				} else if (primaryHelper) {
					content.push({ type: "text", text: `[CODEMODE_HELPER] ${primaryHelper}: ${error.message}` });
				} else {
					let hint = "";
					if (error.name === "ReferenceError" && error.originCallId === undefined) {
						hint = ". Each script starts in a fresh VM. Check the local name. For new work, bind the awaited call and use that same name. Use load(key) for previously committed values. This failed script did not commit store writes.";
						if (succeeded && !hasOutputRecovery) hint += " Inspect the recorded child results. Do not rerun completed tools to recover output.";
					}
					content.push({ type: "text", text: `[CODEMODE_${error.kind.toUpperCase()}] ${error.message}${hint}` });
				}
			}
			if (result.unobservedGlobals) for (const failure of result.unobservedGlobals) if ((result.ok || failure.id !== result.error.originCallId) && !hasRuntimeFact(invocation.facts, failure.id)) content.push({ type: "text",
				text: `[CODEMODE_UNOBSERVED_CALL] ${failure.name}: ${failure.status}${failure.error ? "; " + unicodePrefix(failure.error, 512) : "; not awaited before script completion"}` });
			// Compact causes stay in the summary. A separate bounded tail preserves status
			// and secondary diagnostics without changing collapsed UI cause selection.
			if (result.ok) for (const fact of invocation.facts) if (fact.isError) content.push({ type: "text",
				text: `[Child output tail ${fact.ref}]\n${truncateTail(fact.preview.slice(-1024), SUMMARY_TAIL_OPTIONS).content}` });
			// The summary is unshifted below; capping keeps every block before the cut (and only images
			// after it), so retained text blocks keep these positions.
			const shownOffset = content.length + 1;
			for (const block of invocation.shown) content.push(block);
			let summary = `[CODEMODE_${failed ? "FAILED" : failedChildren ? "PARTIAL" : "OK"}] Child calls: ${invocation.facts.length}. Completed without tool error: ${succeeded}; failed: ${failedChildren}; unhandled: ${unhandled}.`;
			if (nonzeroExits) summary += ` Shell commands with nonzero exit: ${nonzeroExits}.`;
			if (handledFailures) summary += ` Handled failures: ${handledFailures}.`;
			if (!failed && failedChildren && !succeeded) summary += " Script completed with handled failures; no child succeeded.";
			if (failed && hasOutputRecovery) summary += "\nFor existing output, use readOutput on a listed Data reference or read a listed Output path. Do not rerun completed tools to recover output.";
			if (invocation.displayLimited) summary += "\n[CODEMODE_DISPLAY_LIMITED] Display budget reached; output omitted/truncated. Use read on the saved Output paths below; do not repeat completed tools. Each saved result is capped at 5 MiB, with an explicit marker if later bytes were not saved.";
			const imageSave = saveCodemodeImages(content);
			const imageFiles = imageSave ? await imageSave : undefined;
			// Keep the path in the retained head, before variable child previews,
			// and out of the trailing native-read group.
			if (imageFiles) summary += "\n" + imageFiles.notice;
			const imagePrefix = imageFiles ? summary.length : 0;
			for (const fact of invocation.facts) {
				const shell = fact.toolName === "bash" || fact.toolName === "powershell";
				summary += `\n${fact.toolName.slice(0, 80)}: ${fact.backgroundTaskId ? "background task accepted · " + fact.backgroundTaskId : fact.executionStatus ?? (fact.isError ? "failed" : "completed")}`;
				if (shell && fact.executionStatus) summary += "; exit=" + (fact.exitCode ?? "unknown");
				if (fact.outputTruncated) summary += "; output truncated";
				if (fact.isError) summary += " — " + codemodeFailureReason(fact.preview, "model") + (fact.ref ? " [" + fact.ref + "]" : "");
				else if (shell && fact.executionStatus === "exited" && typeof fact.exitCode === "number" && fact.exitCode !== 0 && fact.preview)
					summary += " — " + codemodeFailureReason(fact.preview, "model", fact.toolName === "powershell");
				if (fact.outputPath) summary += " Output: " + fact.outputPath;
			}
			for (const fact of invocation.facts) if (fact.outputRefs) for (const output of fact.outputRefs) summary += `\nData: ${output.ref} (${output.format}; complete=${output.complete}); use readOutput(ref,options).`;
			for (const fact of invocation.facts) if (fact.recoveryError) summary += `\n[CODEMODE_RECOVERY_UNAVAILABLE] ${fact.ref}: ${fact.recoveryError}. Do not repeat completed tools.`;
			for (const fact of invocation.facts) if (fact.evicted && fact.displayLimited) summary += `\n[CODEMODE_REF_EVICTED] ${fact.ref}: result left the memory cache.${fact.outputPath ? " Recover with read: " + fact.outputPath : " Recovery unavailable."}`;
			if (!beforeExecution && invocation.facts.length && (failed || failedChildren)) {
				summary += mayHaveSideEffects ? "\nCompleted tool side effects are not rolled back. " : "\n";
				summary += "Do not automatically retry mutations.";
			}
			const summaryBlock: TextContent & { projectionPrefix?: number } = { type: "text", text: summary };
			content.unshift(summaryBlock);
			let projected: InputContent[];
			try { projected = await capCodemodeOutput(content, outputTokens, imageFiles?.notice, imageFiles); }
			finally { if (imageFiles) imageFiles.ownedFiles = undefined; }
			summary = summaryBlock.text;
			const first = projected[0];
			if ((imageFiles?.saved || imageFiles?.timeline) && first?.type === "text" && first.text.length >= imagePrefix && summary.startsWith(first.text)) {
				(first as TextContent & { projectionPrefix?: number }).projectionPrefix = imagePrefix;
			}
			const displayedSummary = first?.type === "text" && summary.startsWith(first.text) ? first.text : summary;
			if (result.ok && !failed && !this.closed) {
				this.pendingStore = { id: context.parentToolCallId, writes: result.storeWrites };
			}
			if (this.readsProjected) { this.displayedReads.clear(); this.readsProjected = false; }
			if (invocation.reads.length && !this.closed) {
				for (const read of invocation.reads) read.parentContentIndex += shownOffset;
				if (this.displayedReads.size >= MAX_PENDING_READ_PARENTS) this.displayedReads.delete(this.displayedReads.keys().next().value!);
				this.displayedReads.set(context.parentToolCallId, invocation.reads);
			}
			return { content: projected, isError: failed, details: { codemode: { version: 1, scriptOk: result.ok,
				status: !result.ok && result.error.kind === "aborted" ? "aborted" : failed ? "failed" : failedChildren ? "partial" : "completed", succeeded, failed: failedChildren, unhandled, unobservedHelpers,
				handledFailures, displayLimited: invocation.displayLimited || projected !== content, summaryDigest: codemodeTextDigest(displayedSummary), calls: invocation.facts, runtimeCalls: result.calls, imageFiles } } };
		} catch (error) {
			this.documentationSnapshot = undefined;
			await context.finish();
			if (invocation.pending) await new Promise<void>(resolve => { invocation.resolveIdle = resolve; });
			invocation.facts.sort(compareChildSequence);
			return { content: [{ type: "text" as const, text: `[CODEMODE_FAILED] ${message(error)}. Completed tool side effects are not rolled back.` }],
				isError: true, details: { codemode: { version: 1, scriptOk: false, calls: invocation.facts } } };
		} finally {
			if (signal?.aborted) this.documentationSnapshot = undefined;
			invocation.records.clear();
			invocation.evicted.clear();
			invocation.recovering.clear();
			invocation.failedRecordings = undefined;
			invocation.shown.length = 0;
			invocation.retainedChars = invocation.retainedImageChars = invocation.shownChars = invocation.shownImageChars = 0;
			invocation.retainedAudioChars = invocation.shownAudioChars = 0;
			this.current = undefined;
		}
	}
	async close(): Promise<void> {
		this.closed = true;
		this.outputs.close();
		this.pendingStore = undefined;
		this.restoreError = undefined;
		this.documentationSnapshot = undefined;
		try {
			await this.sandbox?.close();
		} finally {
			this.sandbox = undefined;
			this.tools = EMPTY_TOOLS;
			this.descriptors.length = 0;
			this.identifiers.clear();
			this.identifierNames.clear();
			this.documentationVersions = new WeakMap();
			this.documentationRevisionPrefix = undefined;
			this.definition.description = CODEMODE_DESCRIPTION;
			this.store.reset();
			this.clearReadEvidence();
		}
	}
}
