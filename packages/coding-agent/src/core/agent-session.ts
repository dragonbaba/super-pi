import { type AttachmentMessage, type ImageSubmission, snapshotImageSubmission, verifyImmutableImage, isDecodedImage, verifySubmittedImage } from "./image-attachments.ts";
import { createHash } from "node:crypto";
import { CodemodeController, nestedAllowed } from "./codemode.ts";
import { compactionEndpoint, thresholdProgress } from "./compaction/threshold-progress.ts";
import { withLocalCompactionMaintenance } from "./compaction/normalize-checkpoint.ts";
import { IMAGE_KEEP_BYTES, IMAGE_STEP_BYTES, RequestImageBudget, supportsRequestImageBudgetApi } from "./request-image-budget.ts";
import { estimateContextTokensFromParts, isRequestBodyTooLarge } from "@super-pi/ai";
import { type AgentTurnRecovery, COMPACTION_CHARS_PER_TOKEN, getAutoCompactionThreshold } from "@super-pi/agent-core";
import { WorkspaceSandboxTools } from "./sandbox/workspace-tools.ts";
import { SandboxNetworkSession } from "./sandbox/network-policy.ts";
import { getAgentDir } from "../config.ts";
import { createSessionLease, type SessionLease } from "./session-lease.ts";
import { formatReadPathNotice } from "@super-pi/agent-core/path-spellings";
import { consumeToolPathBinding, peekToolPathBinding } from "./files/tool-path-authorization.ts";
import { NATIVE_FILE_REVISION } from "./files/file-host.ts";
import { FILE_RESULT_ENTRY, FILE_MUTATION_CALL_ENTRY } from "./files/file-result-protocol.ts";
import { SubagentExecution, type OpenSubagentExecution } from "./files/subagent-execution.ts";
import type { SwarmHost, SwarmScheduler } from "./swarm/host.ts";
import type { SwarmTeam } from "./swarm/team.ts";
import type { Deliver, Wake } from "./swarm/wake.ts";
import type { ToolSelection } from "./tool-selection.ts";
import { CODEMODE_NAME, CODEMODE_DESCRIPTION, CODEMODE_STORE_ENTRY, CODEMODE_CALL_ENTRY, CODEMODE_RESULT_ENTRY, DIRECT_CONTROL_NAMES, CODEMODE_MUTATION_NAMES } from "./codemode-constants.ts";
import type { CodemodeReadEvent } from "./extensions/types.ts";
import type { AutoReviewDenial, PermissionRefusal } from "./execution-policy.ts";
/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { isAbsolute, relative, resolve as resolveEvidencePath, sep } from "node:path";
import { access as evidenceAccess, realpath as evidenceRealpath, stat as evidenceStat } from "node:fs/promises";
import { constants as evidenceFsConstants } from "node:fs";
import { EvidenceLedger, formatEvidenceReference, type EvidenceRecordV1 } from "./evidence-ledger.ts";
import { estimateToolOutputTokens } from "./tool-output-budget.ts";
import type { ToolResultBudgetStatus } from "./tool-result-budget-status.ts";
import { SKILL_BLOCK_PATTERN, COMPACTION_ERROR_NEWLINE_PATTERN, PROMPT_SNIPPET_NEWLINE_PATTERN, PROMPT_SNIPPET_WHITESPACE_PATTERN,
	EXTENSION_LABEL_BRACKET_PATTERN, EXTENSION_SOURCE_SUFFIX_PATTERN, SESSION_EXPORT_TIMESTAMP_PATTERN } from "./agent-session-regex.ts";
import { resolveReadPathAsync } from "./tools/path-utils.ts";
import { createReadMediaToolDefinition } from "./tools/read-media.ts";
import { remainingToolAudioBytes } from "./request-audio-budget.ts";
import { READ_EVIDENCE_CAPTURE, READ_EVIDENCE_IDENTITY, hasPreciseReadIdentity, readFileGeneration, type ValidatedReadIdentity } from "./tools/read-window.ts";
import {
	Agent,
	EventDeliveryDispatcher,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type PrepareNextTurnContext,
	type StreamFn,
	type ThinkingLevel,
} from "@super-pi/agent-core";
import { acceptsAudio, type AudioContent, compactAudioMessage, standardReasoning, contentText, reserveAudioBytes, stabilizeToolArguments } from "@super-pi/ai";
import { isRequestBudgetBlock, resolveCacheRetention } from "@super-pi/ai/api/simple-options";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	InputContent,
	Message,
	Model,
	ProviderHeaders,
	TextContent,
	Usage,
} from "@super-pi/ai/compat";
import {
	clampAgentThinkingLevel,
	getModelCapabilities,
	getAgentThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	retryDelayMs,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@super-pi/ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { ObjectPool } from "../utils/object-pool.ts";
import { setOwnProperty } from "../utils/record.ts";
import { resolvePath } from "../utils/paths.ts";
import { sleep } from "../utils/sleep.ts";
import { stripAnsi } from "../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../utils/shell.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { readShellExecution, shellProcessResultFromError } from "./tools/shell-execution.ts";
import { bindShellFamily, type ShellFamilyOwner } from "./tools/shell-background.ts";
import {
	type CompactionResult,
	completeSummarization,
	getSummarizationFailure,
	computeFileLists,
	formatFileOperations,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateTokens,
	generateBranchSummary,
	prepareCompaction,
	prepareToolResultPruneCheckpoint,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type ContextUsage,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionRunnerOptions,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ProviderRequestCompactionInput,
	type ProviderRequestCompactionResult,
	type ProviderRequestPayloadInput,
	type ProviderRequestAuthSnapshot,
	type ReplacedSessionContext,
	type RegisteredTool,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolRenderers,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolInfo,
	type ToolCatalogSnapshot,
	type TreePreparation,
	type TurnEndEvent,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import type { OpenAICodexDispatch } from "./extensions/types.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import { isTaskCompletion } from "./tasks/managed-tasks.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import {
	hydratePowerShellToolState,
	initializePowerShellPersistence,
	persistPowerShellConfirmed,
	persistPowerShellPending,
	persistPowerShellUnavailable,
} from "./powershell-persistence.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import type {
	PrefixDriftDiagnostic,
	PrefixManifestRecorder,
	PrefixManifestV1,
	PrefixResponseObservation,
} from "./prefix-manifest.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { assertResponsesSuffix, selectResponsesSuffix } from "./responses-history.ts";
import { mergeProviderAttributionHeaders } from "./provider-attribution.ts";
import type { BranchSummaryEntry, CompactionEntry, SessionEntry, SessionManager } from "./session-manager.ts";
import { collectSkillUsage } from "./skill-usage.ts";
import { CURRENT_SESSION_VERSION, getLatestCompactionEntry, sessionEntryToContextMessages, treeNavigationLeafId, type SessionHeader } from "./session-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { createSyntheticSourceInfo } from "./source-info.ts";
import { type BuildSystemPromptOptions, buildSystemPromptComposition, promptTail, retargetPrompt, type SystemPromptComposition } from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions, getDefaultToolNames } from "./tools/index.ts";
import { createPowerShellToolState } from "./tools/powershell.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import {
	createToolOutputShadowObserver,
	type ToolOutputShadowObserver,
	type ToolOutputShadowOptions,
} from "./tool-output-budget.ts";
import {
	createToolResultPresentationOwner,
	ToolResultArtifactError,
	type ToolResultArtifactReadV1,
	ToolResultContinuationError,
	type ToolResultContinuationChunkV1,
	type ToolResultPresentationOptions,
	type ToolResultPresentationOwner,
	type ToolResultProjectedUiSource,
	type ToolResultPresentation,
} from "./tool-result-presentation.ts";
import { MCP_INLINE_BYTES, prepareMcpHookContent } from "./tool-result-source.ts";
import { addUsageToTotals, createUsageTotals, getUnboundCompactionLedgerUsages } from "./usage-totals.ts";

function hasImageRecoveryToolCall(block: AssistantMessage["content"][number]): boolean { return block.type === "toolCall"; }
function compareActiveToolNames(left: AgentTool, right: AgentTool): number {
	return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}
function getBuiltinExecutionPath(name: string, cwd: string) {
	switch (name) {
		case "ast_search":
		case "read_media":
		case "read": return { access: "read" as const, cwd, argument: "path" };
		case "grep":
		case "find":
		case "ls": return { access: "read" as const, cwd, argument: "path", defaultPath: "." };
		case "edit":
		case "write": return { access: "write" as const, cwd, argument: "path" };
		default: return undefined;
	}
}

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(SKILL_BLOCK_PATTERN);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" | "message_end" }>
	| (Extract<AgentEvent, { type: "message_end" }> & {
			/** Present only for enabled Phase 5B-A final tool results. Extensions never receive this sidecar. */
			toolResultPresentation?: ToolResultPresentation;
			/**
			 * Internal built-in-listener signal for the final ToolResult UI refresh.
			 * It is never exposed to extensions, providers, persistence, or telemetry.
			 */
			toolResultMessageEndDisposition?: "none" | "replacement-returned" | "handler-may-have-mutated" | "host-finalized";
	  })
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
			requiresUserInput?: boolean;
	  }
	| { type: "agent_settled"; aborted: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| { type: "tool_result_budget_changed" }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string; cancelled?: boolean }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string; cancelled?: boolean }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events. Final awaiting requires criticalAgentEnd subscription opt-in. */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void | Promise<void>;

const ignoreOrdinaryEventListenerRejection = (): void => {};

export interface AgentSessionSubscriptionOptions {
	/** Wait for this listener at agent_end. Rejection is isolated from the agent/provider run. */
	criticalAgentEnd?: boolean;
	/** Complete queued-input admission before an automatic compaction retry. */
	criticalCompactionEnd?: boolean;
	/** Stable diagnostic sink for synchronous throws and asynchronous listener rejection. */
	onError?: (error: unknown) => void;
}

interface AgentSessionEventRegistration {
	listener: AgentSessionEventListener;
	criticalAgentEnd: boolean;
	criticalCompactionEnd: boolean;
	observeRejection: (error: unknown) => void;
}

function createEventListenerRejectionObserver(onError: ((error: unknown) => void) | undefined): (error: unknown) => void {
	if (!onError) return ignoreOrdinaryEventListenerRejection;
	return (error: unknown): void => {
		try {
			onError(error);
		} catch {
			// Listener diagnostics cannot fail the provider or another listener.
		}
	};
}

// Evidence notices are live leases, never durable artifact ownership. The marker
// is private, non-enumerable and absent from JSON/provider serialization.
const LIVE_READ_EVIDENCE = Symbol("live-read-evidence");
type LiveEvidenceBlock = TextContent & { [LIVE_READ_EVIDENCE]?: string };
const DURABLE_READ_EVIDENCE = "[Prior read evidence is unavailable after a session boundary. Re-run the preceding read call before relying on exact contents.]";

function durableEvidenceMessage(
	message: Extract<AgentMessage, { role: "toolResult" }>,
	content: typeof message.content | undefined,
	block: TextContent | undefined,
	text: string | undefined,
): typeof message {
	// Capture precedes listeners; replacement arrays/blocks or edited text belong
	// to the listener and must be persisted as supplied, even if notice-shaped.
	if (!block || message.content !== content || content.length !== 1 || content[0] !== block ||
		block.type !== "text" || block.text !== text) return message;
	return { ...message, content: [{ type: "text", text: DURABLE_READ_EVIDENCE }] };
}

const DEFAULT_CRITICAL_AGENT_END_TIMEOUT_MS = 30_000;
const MAX_TOOL_RESULT_UI_DISCOVERIES = 128;
const MAX_TOOL_RESULT_UI_REBUILD_CANDIDATES = 256;
const MAX_TOOL_RESULT_UI_CANONICAL_INDEX_ENTRIES = 65_536;

const STRING_SET_POOL = new ObjectPool<Set<string>>(
	() => new Set<string>(),
	(value) => value.clear(),
	4,
	(value) => value.size <= 4096,
);

// ============================================================================
// Types
// ============================================================================

function stabilizeCompletedToolArguments(messages: AgentMessage[]): void {
	const completedToolCallIds = STRING_SET_POOL.acquire();
	try {
		for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
			const message = messages[messageIndex];
			if (message.role === "toolResult") {
				completedToolCallIds.add(message.toolCallId);
				continue;
			}
			if (message.role !== "assistant" || completedToolCallIds.size === 0) continue;
			for (const content of message.content) {
				if (content.type === "toolCall" && completedToolCallIds.delete(content.id)) {
					stabilizeToolArguments(content.arguments);
				}
			}
		}
	} finally {
		STRING_SET_POOL.release(completedToolCallIds);
	}
}

function boundedAutoCompactionError(prefix: string, error: unknown): string {
	const detail = (error instanceof Error ? error.message : "compaction failed").replace(COMPACTION_ERROR_NEWLINE_PATTERN, " ").trim();
	return `${prefix}: ${detail || "compaction failed"}`.slice(0, 512);
}

type CoalescibleAgentEvent = Extract<AgentEvent, { type: "message_update" | "tool_execution_update" }>;

function isCoalescibleAgentEvent(event: AgentEvent): event is CoalescibleAgentEvent {
	return event.type === "message_update" || event.type === "tool_execution_update";
}

function isExtensionObserverFlushBoundary(event: AgentEvent): boolean {
	return (
		event.type === "message_end" ||
		event.type === "tool_execution_end" ||
		event.type === "turn_end" ||
		event.type === "agent_end"
	);
}

import { operationSessionIdentity, OperationJournal, type OperationJournalOptions, type OperationWriteIntent, type OperationWriteRecovery, type OperationCompletion } from "./operation-journal.ts";
import { SupplementalSummaryScope } from "./supplemental-summary.ts";
import { bindOperationWrite, retireOperationWrite, type OperationWriteGate } from "./tools/write.ts";
import { isHostPermissionMode } from "./permission-mode.ts";

export interface AgentSessionConfig {
	/** Native session lease location, independent of optional Memory indexing. */
	agentDir?: string;
	operationJournal?: OperationJournalOptions;
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Internal SDK summary boundary; custom Agent stream replacements remain authoritative. */
	createSummarizationStream?: (auth: ProviderRequestAuthSnapshot, assertCurrent: () => void) => StreamFn;
	getSupplementalSummaryCustomStream?: () => StreamFn | undefined;
	projectSummaryInput?: (messages: AgentMessage[], model: Model<any>, images: RequestImageBudget,
		prompt?: string, tools?: AgentTool<any>[]) => Message[];
	/** Capture the native Codex binding before summary authentication; absent for custom streams. */
	getSummarizationCodexDispatch?: (model: Model<any>) => OpenAICodexDispatch | undefined;
	/** Provider-owned request serializer used for extension request previews. */
	providerRequestPayloadBuilder?: (input: {
		history?: import("@super-pi/ai").ResponsesHistory;
		model: Model<any>;
		systemPrompt: string;
		messages: AgentMessage[];
		tools: AgentTool[];
		thinkingLevel: ThinkingLevel;
		sessionId: string;
	}) => Record<string, unknown> | undefined;
	/** Provider-owned native compactor. */
	providerRequestCompactor?: (input: {
		headersPrepared: boolean;
		codexDispatch: OpenAICodexDispatch;
		codexGeneration: number;
		builtinCodex: boolean;
		model: Model<any>;
		apiKey: string;
		headers?: ProviderHeaders;
		env?: Record<string, string>;
		sessionId: string;
		regularPayload: Record<string, unknown>;
		signal: AbortSignal;
		shapeDiagnostics?: boolean;
	}) => Promise<ProviderRequestCompactionResult | undefined>;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/** Optional allowlist of tool names. When provided, only these tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/** Immutable MCP lifecycle and tagged-tool suppression for this session. */
	noMcp?: boolean;
	/** Internal session-owned expression policy, supplied by the SDK. */
	toolSelection?: ToolSelection;
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Optional host policy for extension observer diagnostics and hook timeouts. */
	extensionRunnerOptions?: ExtensionRunnerOptions;
	/** Session-local prefix manifest recorder populated immediately before provider requests. */
	prefixManifestRecorder?: PrefixManifestRecorder;
	prefixManifestOwner?: object;
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Optional Phase 5A metadata-only observation. Disabled unless explicitly enabled. */
	toolOutputShadow?: ToolOutputShadowOptions;
	/** Optional Phase 5B-A final tool-result dual-view ownership. Disabled unless explicitly enabled. */
	toolResultPresentation?: ToolResultPresentationOptions;
	/** Internal shared owner used by the SDK's provider-neutral model projection boundary. */
	toolResultPresentationOwner?: ToolResultPresentationOwner;
}

export interface ModelMutationOptions {
	/** Persist this choice as a global startup default. Ordinary session changes remain session-scoped. */
	persist?: boolean;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

/** Single-use local snapshot. Remains retryable until Agent.prompt accepts the user turn. */
export interface AudioDraft {
	readonly audio: AudioContent;
	readonly model: Model<any>;
	readonly sessionId: string;
	readonly signal: AbortSignal;
	accepted: boolean;
}

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	audioDraft?: AudioDraft;
	/** Whether to expand file-based prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	submission?: ImageSubmission;
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Intercept a submitted input and queue it without starting a new run (compaction retry ingress). */
	queueOnly?: boolean;
	/** Previously queued input must not resume a permission pause as a fresh instruction. */
	deferredInput?: boolean;
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe prompt preflight acceptance or rejection. */
	preflightResult?: (success: boolean) => void;
}

interface PreparedUserPrompt {
	trackSwarmInput: boolean;
	audioDraft?: AudioDraft;
	text: string;
	images?: ImageContent[];
	submission?: ImageSubmission;
	behavior?: PromptOptions["streamingBehavior"];
	nextTurnThrough?: CustomMessage;
	hook: Awaited<ReturnType<ExtensionRunner["emitBeforeAgentStart"]>>;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cacheUnreportedInput?: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

/** Compare JSON checkpoint snapshots without materializing a serialized copy.
 * Undefined parser scratch fields disappear on disk and do not establish identity.
 * This is used only at the cold compaction boundary, never on provider deltas.
 */
function sameRecoverySnapshot(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
	if (Array.isArray(left)) {
		if (!Array.isArray(right) || left.length !== right.length) return false;
		for (let index = 0; index < left.length; index++) {
			if (!sameRecoverySnapshot(left[index], right[index])) return false;
		}
		return true;
	}
	if (Array.isArray(right)) return false;
	const leftPrototype = Object.getPrototypeOf(left);
	const rightPrototype = Object.getPrototypeOf(right);
	if ((leftPrototype !== null && leftPrototype !== Object.prototype) ||
		(rightPrototype !== null && rightPrototype !== Object.prototype)) return false;
	const a = left as Record<string, unknown>;
	const b = right as Record<string, unknown>;
	for (const key of Object.keys(a)) {
		if (a[key] !== undefined &&
			(!Object.hasOwn(b, key) || !sameRecoverySnapshot(a[key], b[key]))) return false;
	}
	for (const key of Object.keys(b)) {
		if (b[key] !== undefined && (!Object.hasOwn(a, key) || a[key] === undefined)) return false;
	}
	return true;
}

/** Cold checkpoint copies have no entry id. Match only the selected raw entry's
 * exact snapshot after checking persisted metadata, including tool-call identity.
 */
function isLengthRecoveryMessage(message: AgentMessage, omitted: AgentMessage[]): boolean {
	for (const original of omitted) {
		if (message === original) return true;
		if (message.timestamp !== original.timestamp) continue;
		if (message.role === "assistant" && original.role === "assistant") {
			if (message.stopReason !== "length" || message.api !== original.api || message.provider !== original.provider ||
				message.model !== original.model || message.responseId !== original.responseId) continue;
		} else if (message.role === "toolResult" && original.role === "toolResult") {
			if (message.toolCallId !== original.toolCallId || message.toolName !== original.toolName) continue;
		} else continue;
		if (sameRecoverySnapshot(message, original)) return true;
	}
	return false;
}

/** Cold recovery projection. Copies only the reference array, and only if it changes. */
function omitLengthRecoveryMessages(messages: AgentMessage[], omitted: AgentMessage[]): AgentMessage[] {
	let projected: AgentMessage[] | undefined;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (isLengthRecoveryMessage(message, omitted)) {
			projected ??= messages.slice(0, index);
		} else if (projected) projected.push(message);
	}
	return projected ?? messages;
}

/** A length response's tool calls were not executed; keep their synthetic results paired. */
function lengthRecoveryMessages(entries: SessionEntry[], abandonedIndex: number): AgentMessage[] | undefined {
	const abandoned = entries[abandonedIndex];
	if (abandoned.type !== "message" || abandoned.message.role !== "assistant") return undefined;
	const messages: AgentMessage[] = [abandoned.message];
	for (let index = abandonedIndex + 1; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant" || message.role === "user") break;
		if (message.role !== "toolResult") continue;
		for (const content of abandoned.message.content) {
			if (content.type === "toolCall" && content.id === message.toolCallId) {
				messages.push(message);
				break;
			}
		}
	}
	return messages;
}

/** Project raw entries and older checkpoint tails without changing durable history. */
function projectLengthRecoveryEntries(entries: SessionEntry[], omitted: AgentMessage[]): SessionEntry[] {
	const projected: SessionEntry[] = [];
	let parentId: string | null = null;
	for (const entry of entries) {
		if (entry.type === "message" && omitted.includes(entry.message)) continue;
		let next = entry;
		if (entry.type === "compaction" && entry.retainedTail) {
			const retainedTail = omitLengthRecoveryMessages(entry.retainedTail, omitted);
			if (retainedTail !== entry.retainedTail) next = { ...entry, retainedTail };
		}
		if (next.parentId !== parentId) next = { ...next, parentId };
		projected.push(next);
		parentId = next.id;
	}
	return projected;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

function isPendingPaidEntry(entry: SessionEntry, model: Model<any>): boolean {
	if (entry.type !== "custom" || entry.customType !== "compaction-usage-ledger-v2") return false;
	const data = entry.data as Record<string, unknown> | undefined;
	return !!data && typeof data === "object" && !Array.isArray(data) &&
		data.schemaVersion === 2 && data.component === "remote_compaction" &&
		data.status === "provider_completed" && data.model === `${model.provider}/${model.id}` &&
		typeof data.operationId === "string";
}

function hasPendingPaidCompactionBoundary(entries: SessionEntry[], model: Model<any> | undefined): boolean {
	if (!model) return false;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type === "compaction") break;
		if (isPendingPaidEntry(entry, model)) return true;
	}
	return false;
}

// Usage and threshold checks need only the current epoch. Keep positions, never a branch
// array or an estimate: messages, model, usage and settings can change in place.
class ContextUsageCursor {
	private readonly manager: SessionManager;
	private generation = -1;
	private leaf: string | null = null;
	private assistantId?: string;
	private ledgerId?: string;
	private checkpointId?: string;

	get checkpoint(): CompactionEntry | undefined {
		const entry = this.checkpointId ? this.manager.getEntry(this.checkpointId) : undefined;
		return entry?.type === "compaction" ? entry : undefined;
	}

	constructor(manager: SessionManager) {
		this.manager = manager;
	}

	refresh(): void {
		const manager = this.manager;
		const generation = manager.getContextGeneration();
		const leaf = manager.getLeafId();
		const rebuild = generation !== this.generation;
		if (!rebuild && leaf === this.leaf) return;
		const stop = rebuild ? null : this.leaf;
		let assistantId: string | undefined;
		let ledgerId: string | undefined;
		let entry = manager.getLeafEntry();
		while (entry && entry.id !== stop && entry.type !== "compaction") {
			if (entry.type === "message" && entry.message.role === "assistant") assistantId ??= entry.id;
			if (entry.type === "custom" && entry.customType === "compaction-usage-ledger-v2") ledgerId ??= entry.id;
			entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
		}
		if (rebuild) this.checkpointId = entry?.type === "compaction" ? entry.id : undefined;
		this.assistantId = assistantId ?? (rebuild ? undefined : this.assistantId);
		this.ledgerId = ledgerId ?? (rebuild ? undefined : this.ledgerId);
		this.generation = generation;
		this.leaf = leaf;
	}

	hasPendingBoundary(model: Model<any> | undefined): boolean {
		if (!model || !this.ledgerId) return false;
		let entry = this.manager.getEntry(this.ledgerId);
		while (entry && entry.type !== "compaction") {
			if (isPendingPaidEntry(entry, model)) return true;
			entry = entry.parentId ? this.manager.getEntry(entry.parentId) : undefined;
		}
		return false;
	}

	contains(message: AgentMessage): boolean {
		if (!this.assistantId) return false;
		let entry = this.manager.getEntry(this.assistantId);
		while (entry && entry.type !== "compaction") {
			if (entry.type === "message" && entry.message === message) return true;
			entry = entry.parentId ? this.manager.getEntry(entry.parentId) : undefined;
		}
		return false;
	}
}

function getPersistedMaterializedBaseline(latestCompaction: CompactionEntry, model?: Model<any>, policyThreshold?: number): number | null {
	const details = latestCompaction.details as
		| { contextAccounting?: { schemaVersion?: number; materializedTokensAfter?: number; thresholdTokens?: number; owner?: { provider?: string; model?: string } } }
		| undefined;
	const accounting = details?.contextAccounting;
	// The no-loop baseline belongs to one model and one threshold. A changed policy
	// gets one new attempt; the resulting checkpoint establishes its own baseline.
	if (accounting?.owner && model && (accounting.owner.provider !== model.provider || accounting.owner.model !== model.id)) return 0;
	if (policyThreshold !== undefined && Number.isFinite(accounting?.thresholdTokens) && accounting!.thresholdTokens !== policyThreshold) return 0;
	if (accounting?.schemaVersion === 1 && Number.isFinite(accounting.materializedTokensAfter)) {
		return accounting.materializedTokensAfter!;
	}
	if (!Array.isArray(latestCompaction.retainedTail)) return null;
	return Math.ceil(latestCompaction.summary.length / COMPACTION_CHARS_PER_TOKEN) + estimateMessagesTokens(latestCompaction.retainedTail);
}

interface CompactionAwareEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
	source: "provider" | "materialized";
	epochVerified: boolean;
	materializedBaselineTokens: number | null;
	paidBoundaryPending: boolean;
}

interface AutoCompactionOutcome {
	committed: boolean;
	continue: boolean;
	errorMessage?: string;
}

const AUTO_COMPACTION_INCOMPLETE = "[AUTO_COMPACTION_INCOMPLETE]";
function isAutoCompactionBlock(message: string | undefined): boolean { return message?.startsWith(AUTO_COMPACTION_INCOMPLETE) === true; }

function isAnthropicSchemaRetry(message: AssistantMessage): boolean {
	return message.stopReason === "error" && message.api === "anthropic-messages" && message.provider === "anthropic" &&
		message.rawStopReason === "schema_enforcement_failed" && message.diagnostics?.at(-1)?.type === "anthropic_strict_tools_fallback";
}

function isPostCompactionMessage(entries: SessionEntry[] | ContextUsageCursor, checkpointIndex: number, message: AgentMessage): boolean {
	if (!Array.isArray(entries)) return entries.contains(message);
	for (let index = entries.length - 1; index > checkpointIndex; index--) {
		const entry = entries[index];
		if (entry.type === "message" && entry.message === message) return true;
	}
	return false;
}

function estimateCompactionAwareContextTokens(
	entries: SessionEntry[] | ContextUsageCursor, messages: AgentMessage[], model: Model<any> | undefined, policyThreshold?: number,
): CompactionAwareEstimate {
	let paidBoundaryPending: boolean;
	let checkpoint: CompactionEntry | undefined;
	let latestCompactionIndex = -1;
	if (Array.isArray(entries)) {
		paidBoundaryPending = hasPendingPaidCompactionBoundary(entries, model);
		for (let index = entries.length - 1; index >= 0; index--) {
			if (entries[index].type === "compaction") {
				latestCompactionIndex = index;
				break;
			}
		}
		checkpoint = latestCompactionIndex >= 0 ? entries[latestCompactionIndex] as CompactionEntry : undefined;
	} else {
		paidBoundaryPending = entries.hasPendingBoundary(model);
		checkpoint = entries.checkpoint;
	}
	if (!checkpoint) {
		return {
			...estimateContextTokens(messages), source: "provider", epochVerified: true,
			materializedBaselineTokens: null, paidBoundaryPending,
		};
	}
	let trailingTokens = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role === "assistant" && model && message.api === model.api &&
			message.provider === model.provider && message.model === model.id &&
			message.stopReason !== "error" && message.stopReason !== "aborted" && message.usage) {
			const usageTokens = calculateContextTokens(message.usage, message.api);
			if (Number.isFinite(usageTokens) && usageTokens > 0) {
				// Retained tails carry usage from the old epoch. Trust only a response
				// actually present in this context and committed after the checkpoint.
				if (isPostCompactionMessage(entries, latestCompactionIndex, message)) return {
					tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: index,
					source: "provider", epochVerified: true, materializedBaselineTokens: null, paidBoundaryPending,
				};
			}
		}
		trailingTokens += estimateTokens(message);
	}
	return {
		tokens: trailingTokens, usageTokens: 0, trailingTokens, lastUsageIndex: null,
		source: "materialized", epochVerified: false,
		materializedBaselineTokens: policyThreshold === undefined ? null :
			getPersistedMaterializedBaseline(checkpoint, model, policyThreshold),
		paidBoundaryPending,
	};
}

function shouldAutoThresholdCompact(
	estimate: CompactionAwareEstimate,
	contextWindow: number,
	settings: ReturnType<SettingsManager["getCompactionSettings"]>,
): boolean {
	if (estimate.paidBoundaryPending || !shouldCompact(estimate.tokens, contextWindow, settings)) return false;
	if (estimate.source === "provider") return true;
	const threshold = getAutoCompactionThreshold(contextWindow, settings.autoCompactPercentage);
	return Number.isFinite(estimate.materializedBaselineTokens) && estimate.materializedBaselineTokens! < threshold;
}

function withContextAccounting(
	details: unknown,
	model: Model<any>,
	reason: "manual" | "threshold" | "overflow",
	summary: string,
	tokensBefore: number,
	retainedTail: AgentMessage[] | undefined,
	contextWindow: number,
	settings: ReturnType<SettingsManager["getCompactionSettings"]>,
	prefixTokens?: number,
): Record<string, unknown> {
	const materializedTokensAfter = Array.isArray(retainedTail)
		? estimateMessagesTokens([
				{ role: "compactionSummary", summary, tokensBefore, timestamp: Date.now() },
				...retainedTail,
			])
		: null;
	const baseDetails = details && typeof details === "object" && !Array.isArray(details) ? details : {};
	return {
		...baseDetails,
		contextAccounting: {
			schemaVersion: 1,
			owner: { provider: model.provider, model: model.id, api: model.api },
			endpoint: compactionEndpoint(model),
			...(prefixTokens !== undefined && { prefixTokens }),
			providerUsageState: "unverified",
			estimateSource: "materialized",
			materializedTokensAfter,
			contextWindow,
			thresholdTokens: getAutoCompactionThreshold(contextWindow, settings.autoCompactPercentage),
			autoCompactPercentage: settings.autoCompactPercentage,
			keepRecentTokens: settings.keepRecentTokens,
			reason,
		},
	};
}

// ============================================================================
// Constants
// ============================================================================

// ============================================================================
// AgentSession Class
// ============================================================================

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	private _contextUsageCursor: ContextUsageCursor | undefined;
	private _sessionLease: SessionLease | undefined;
	private _sessionLeaseRelease: Promise<void> | undefined;
	private _usageRecordingClosed = false;
	private _sessionLeaseShutdown: Promise<unknown> | undefined;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	/** Public custom entries keep their existing renderer/observer event. */
	private readonly _appendSessionEntry = (customType: string, data: unknown): string => {
		const entryId = this.sessionManager.appendCustomEntry(customType, data);
		const entry = this.sessionManager.getEntry(entryId);
		if (entry) this._emit({ type: "entry_appended", entry });
		return entryId;
	};
	/** Native journal metadata is queried through file_result, without a render event per row. */
	private readonly _appendNativeFileEntry = (customType: string, data: unknown): string => {
		if (customType !== FILE_RESULT_ENTRY) throw new Error("Native file publication requires a v3 journal record");
		return this.sessionManager.appendCustomEntry(customType, data);
	};
	private _unsubscribeAgent?: () => void;
	private _unsubscribeAgentObserver?: () => void;
	private _unsubscribeExtensionObserver?: () => void;
	private readonly _extensionObserverDelivery: EventDeliveryDispatcher<CoalescibleAgentEvent, string>;
	private _eventListeners: AgentSessionEventRegistration[] = [];
	private _criticalAgentEndTimeoutMs = DEFAULT_CRITICAL_AGENT_END_TIMEOUT_MS;
	private _isAgentRunActive = false;
	/** Admission identity: a settled callback may synchronously start a successor. */
	private _agentRunGeneration = 0;
	private _agentRunAbortRequested = false;
	/** Nested runs may be admitted while earlier settlement hooks still own cleanup. */
	private _settlementDepth = 0;
	private _pendingSettledAborted: boolean | undefined;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _interactionPaused = false;
	private _steeringMessages: string[] = [];
	private _queuedImageMessages = new Map<string, { text: string; images: ImageContent[]; submission: ImageSubmission; mode: "steer" | "followUp" }>();
	// Values are small digests. Keys are verified/frozen canonical content; never paths or mutable provider objects.
	private _imageDigests = new WeakMap<ImageContent, string>();
	readonly requestImages = new RequestImageBudget();
	private _imagePreparationSignal: AbortSignal | undefined;
	private _imageBodyRecoveryAttempted = false;
	private _imageRequest: { model: Model<any> | undefined; signal?: AbortSignal; sessionId: string; policyRevision: number } | undefined;
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];

	/** Context-only custom messages sent mid-run; appended once the turn's tool results are recorded. */
	private _pendingCustomMessages: CustomMessage[] = [];
	/** Delivered messages awaiting synchronization with the agent loop's separate context. */
	private _pendingCustomContextMessages: CustomMessage[] = [];
	/** One shared owner per custom-message drain, also joined by prompt admission. */
	private _customMessageFlush: Promise<void> | undefined;

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	/** One bounded failure per run; cleared by a new prompt, committed checkpoint or disposal. */
	private _autoCompactionRequestBlock: Error | undefined;
	/** Presentation only. Decisions are always reconstructed from the current branch. */
	private _lastThresholdWarning?: string;
	private _overflowRecoveryAttempted = false;
	// Only owns primitive identities during one length-recovery continuation.
	private _pendingLengthRecovery: { sessionId: string; compactionId: string; abandonedEntryId: string } | undefined;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	private _anthropicSchemaRetryModel?: string;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private readonly _unconfirmedBashOwners = new Map<AbortController, BashOperations>();
	private _unconfirmedSwarmShell = false;
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private readonly _openSubagentExecution: OpenSubagentExecution = options =>
		new SubagentExecution(this.agent, this._baseToolDefinitions, this._toolRegistry, { ...options, agentDir: this._agentDir },
			this.sessionManager, options.verification ? this._workspaceSandbox : undefined);
	private readonly _agentDir: string;
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _extensionRunnerOptions?: ExtensionRunnerOptions;
	private _initialActiveToolNames?: string[];
	private _allowedToolNames?: Set<string>;
	private _excludedToolNames?: Set<string>;
	private readonly _mcpEnabled: boolean;
	private _toolSelection: ToolSelection | undefined;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;

	private _modelRuntime: ModelRuntime;
	private readonly _preparedPreviews = new WeakMap<object, ProviderRequestAuthSnapshot>();
	private _providerRequestPayloadBuilder: AgentSessionConfig["providerRequestPayloadBuilder"];
	private _providerRequestCompactor: AgentSessionConfig["providerRequestCompactor"];
	private _createSummarizationStream: AgentSessionConfig["createSummarizationStream"];
	private _projectSummaryInput: AgentSessionConfig["projectSummaryInput"];
	private _getSupplementalSummaryCustomStream: AgentSessionConfig["getSupplementalSummaryCustomStream"];
	private _getSummarizationCodexDispatch: AgentSessionConfig["getSummarizationCodexDispatch"];
	private _prefixManifestRecorder?: PrefixManifestRecorder;
	private _prefixManifestOwner?: object;
	private _toolOutputShadow: ToolOutputShadowObserver | undefined;
	private _toolResultPresentation: ToolResultPresentationOwner | undefined;
	private _toolBudgetGeneration = 0;
	private _toolBudgetLastRequest: ToolResultBudgetStatus["lastRequest"] = "not-observed";
	private _toolBudgetPayloadPreviewDepth = 0;
	private _toolBudgetSessionOverride = false;
	private _toolBudgetProjectionPending = false;
	private _toolBudgetProjectedSources: WeakMap<object, ToolResultProjectedUiSource | null> | undefined;
	private _toolBudgetProjectedIds: string[] | undefined;
	private _toolBudgetCanonicalRediscoveryBlocked = false;
	private _toolBudgetSourceCapturePasses = 0;
	private _toolResultUiDispatchMessage: Extract<AgentMessage, { role: "toolResult" }> | undefined;
	private _toolResultUiDispatchSourceContent: Extract<AgentMessage, { role: "toolResult" }>["content"] | undefined;
	private _toolResultUiCanonicalMessages:
		| Map<string, Extract<AgentMessage, { role: "toolResult" }> | null>
		| undefined;
	private _toolResultUiCanonicalIndexActive = false;
	private _toolResultUiCanonicalMessagesSource: AgentMessage[] | undefined;
	private _toolResultUiCanonicalMessagesLength = 0;
	private _toolResultUiCanonicalMessagesTail: AgentMessage | undefined;
	private _toolResultUiCanonicalMessagesOverflowed = false;
	private _toolResultUiLiveCanonicalIndexBuildProbes = 0;
	private _toolResultUiLiveCanonicalIndexAppendProbes = 0;
	private _toolResultUiLiveCanonicalLookupProbes = 0;
	private _toolResultUiLiveCanonicalIndexRebuilds = 0;
	private _toolResultUiCanonicalIndexActivationCount = 0;
	private _toolResultUiCanonicalIndexInactiveRebuildSkips = 0;
	private _toolResultUiHistoryMessagesVisited = 0;
	private _toolResultUiPresentationCandidatesEvaluated = 0;
	private _toolResultUiActualV2Discoveries = 0;
	private _toolResultUiCanonicalLookupProbes = 0;
	private _toolResultUiSourceScans = 0;

	// Tool registry for extension getTools/setTools
	private _evidenceLedger: EvidenceLedger | undefined;
	private _evidenceCompletedReads: Map<string, EvidenceRecordV1> | undefined;
	private _evidenceCompletedBytes = 0;
	private _evidenceSessionId = "";
	private _evidenceLeaf: string | null = null;
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private readonly _codemode: CodemodeController;
	private readonly _mediaUsage = () => {
		const usage = this._codemode.mediaUsage();
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]!;
			if (message.role !== "toolResult") break;
			for (const part of message.content) if (part.type === "image") {
				usage.images++;
				usage.chars += part.data.length;
			}
		}
		const settings = this.settingsManager.getRequestImageSettings();
		const capacity = supportsRequestImageBudgetApi(this.model?.api)
			? (settings.keepBytes ?? IMAGE_KEEP_BYTES) + (settings.stepBytes ?? IMAGE_STEP_BYTES) : Infinity;
		return { ...usage, block: this.settingsManager.getBlockImages(), capacity };
	};
	private _workspaceSandbox?: WorkspaceSandboxTools;
	/** Sandbox network consent for this session (R5); survives reload rebuilds, never persisted. */
	private readonly _sandboxNetwork = new SandboxNetworkSession();
	private _createWorkspaceSandbox?: () => WorkspaceSandboxTools;
	private readonly _emitCodemodeRead = async (event: CodemodeReadEvent): Promise<void> => { await this._extensionRunner.emit(event); };
	private _toolDefinitions: Map<string, RegisteredTool> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();
	private readonly _powerShellToolState = createPowerShellToolState();
	private _toolRuntimeInitialized = false;

	// Base system prompt (without extension appends) - used to apply fresh appends each turn
	private _baseSystemPrompt = "";
	private _baseSystemPromptComposition: SystemPromptComposition | undefined;
	private readonly _currentPromptComposition = (): SystemPromptComposition | undefined => this._baseSystemPromptComposition;
	private _baseSystemPromptOptions!: BuildSystemPromptOptions;
	private _systemPromptOverride?: string;

	private _operationOptions?: OperationJournalOptions;
	private _operationJournal?: OperationJournal;
	private _operationSessionId?: string;
	private _operationSessionFile?: string;
	private _operationDisposed = false;
	private _operationGate?: OperationWriteGate;
	private _operationToolExecute?: AgentTool["execute"];
	private _operationNotice?: () => Promise<AgentMessage | undefined>;
	private _hostOperation?: { id: string; resume: boolean; branch: string | null; callId: string; sessionId: string; sessionFile: string | undefined; sessionIdentity: string; completion?: OperationCompletion; error?: unknown };

	/** Experimental host NEW intent. Re-delivery must reuse intentId and originBranch. */
	async newOperation(intent: OperationWriteIntent): Promise<OperationCompletion> {
		return this._dispatchOperation(intent.intentId, false, intent);
	}
	/** Experimental explicit recovery; never asks a model to reconstruct arguments. */
	async resumeOperation(operationId: string, args: OperationWriteRecovery): Promise<OperationCompletion> {
		return this._dispatchOperation(operationId, true, args);
	}
	private async _dispatchOperation(id: string, resume: boolean, args: OperationWriteRecovery): Promise<OperationCompletion> {
		this._resourceLoader.getExtensions().runtime.executionBoundary.assertCurrent();
		if (!this._operationOptions || this._operationDisposed) throw new Error("Operation journal disabled or disposed");
		if (typeof id !== "string" || id.length !== (resume ? 77 : 36) || !(args.originBranch === null || typeof args.originBranch === "string" && Buffer.byteLength(args.originBranch) <= 128)) throw new Error("Operation identity capacity");
		if (this._hostOperation || this._isAgentRunActive || this.agent.state.isStreaming) throw new Error("Operation dispatch busy");
		const definition = this._baseToolDefinitions.get("write");
		if (!definition || this._toolDefinitions.get("write")?.definition !== definition ||
			this.agent.state.tools.find(t => t.name === "write") !== this._toolRegistry.get("write") || !this._operationGate || this._toolRegistry.get("write")?.execute !== this._operationToolExecute) throw new Error("Trusted built-in local write unavailable");
		if (typeof args.path !== "string" || typeof args.content !== "string" || Buffer.byteLength(args.path) > 1024 || Buffer.byteLength(args.content) > 262144) throw new Error("Operation input capacity");
		this.sessionManager.ensureOperationStorage();
		const sessionId = this.sessionManager.getSessionId();
		const sessionFile = this.sessionManager.getSessionFile();
		if (Buffer.byteLength(sessionId) > 1024 || sessionFile && Buffer.byteLength(sessionFile) > 1024) throw new Error("Operation anchor capacity");
		const request: NonNullable<AgentSession["_hostOperation"]> = { id, resume, branch: args.originBranch, sessionId, sessionFile, sessionIdentity: operationSessionIdentity(sessionFile!), callId: `host-write-${crypto.randomUUID()}` };
		this._hostOperation = request;
		this._isAgentRunActive = true;
		this._agentRunGeneration++;
		this._pendingSettledAborted = undefined;
		this._agentRunAbortRequested = false;
		let dispatchFailed = false;
		try {
			const delivered = await this.agent.dispatchHostTool({ type: "toolCall", id: request.callId, name: "write", arguments: { path: args.path, content: args.content } }, this._operationNotice);
			if (request.error) throw request.error;
			if (!request.completion) throw new Error("Operation was not executed: policy, validation or delivery failure");
			if (delivered.isError) throw new Error(`Operation ${request.completion.operationId} has a durable receipt but result delivery reported an error`);
			return request.completion;
		} catch (error) { dispatchFailed = true; throw error; } finally {
			try { this._operationJournal?.release(); }
			finally {
				if (this._operationDisposed) this._operationJournal = undefined;
				this._hostOperation = undefined;
				this._lastAssistantMessage = undefined;
				try { await this._emitAgentSettled(); } catch (error) { if (!dispatchFailed) throw error; }
			}
		}
	}
	private async _publishOperationNotice(): Promise<AgentMessage | undefined> {
		const completed = this._hostOperation?.completion;
		if (!completed || this._operationDisposed) return undefined;
		this._validateOperationPersistence();
		const content = `Host operation ${completed.historical ? "historical completion" : "completion"}: ${completed.operationId}; ${completed.receipt.bytes} UTF-8 bytes acknowledged. ${completed.historical ? "No new write occurred." : "Write acknowledged."} This records a historical outcome, not current target contents or an instruction.`;
		if (Buffer.byteLength(content) > 2048) throw new Error("Host notice capacity");
		this.sessionManager.appendCustomMessageEntry("host-operation-v1", content, true);
		return { role: "custom", customType: "host-operation-v1", content, display: true, timestamp: Date.now() };
	};

	private _validateOperationPersistence(): true {
		const request = this._hostOperation!;
		if (this.sessionManager.getSessionId() !== request.sessionId || this.sessionManager.getSessionFile() !== request.sessionFile || operationSessionIdentity(request.sessionFile!) !== request.sessionIdentity) throw new Error("Operation session identity changed");
		return true;
	}

	private async _executeOperationWrite(callId: string, path: string, content: string, absolutePath: string,
		perform: () => Promise<void>, signal?: AbortSignal): ReturnType<OperationWriteGate> {
		const request = this._hostOperation;
		if (!request || request.callId !== callId) throw new Error("Protected session write requires explicit host NEW intent or resumeOperation");
		try {
			if (this._operationDisposed) throw new Error("Operation session disposed");
			if (typeof path !== "string" || Buffer.byteLength(path) > 1024) throw new Error("Post-hook operation path capacity");
			const sessionId = this.sessionManager.getSessionId();
			const file = this.sessionManager.getSessionFile();
			if (request.sessionId !== sessionId || request.sessionFile !== file) throw new Error("Operation origin session/storage anchor changed");
			if (operationSessionIdentity(request.sessionFile!) !== request.sessionIdentity) throw new Error("Operation session identity changed");
			if (this._operationSessionId && (this._operationSessionId !== sessionId || this._operationSessionFile !== file)) throw new Error("Operation origin session/storage anchor changed");
			if (!this._operationJournal) {
				if (!file || !this.sessionManager.isPersisted()) throw new Error("Protected write requires persisted session storage");
				this._operationJournal = new OperationJournal(request.sessionFile!, request.sessionId, this._cwd, this._operationOptions?.stoppedWriterToken, request.resume);
				this._operationSessionId = sessionId;
				this._operationSessionFile = file;
			}
			this._operationJournal.claim();
			const completion = await this._operationJournal.execute(request.id, request.resume, request.branch, absolutePath, content, perform, signal, request.sessionIdentity);
			request.completion = completion;
			if (signal?.aborted) throw new Error(`Operation aborted after durable completion: ${completion.operationId}; resume only for historical delivery`);
			return { content: [{ type: "text", text: `Historical write completion: ${completion.operationId}; ${completion.receipt.bytes} UTF-8 bytes acknowledged. ${completion.historical ? "No new write occurred." : "Write completed."} This receipt does not assert current target contents.` }], details: undefined };
		} catch (error) { request.error = error; throw error; }
	}

	constructor(config: AgentSessionConfig) {
		this._operationOptions = config.operationJournal?.enabled ? config.operationJournal : undefined;
		if (this._operationOptions) this._operationNotice = this._publishOperationNotice.bind(this);
		this.agent = config.agent;
		stabilizeCompletedToolArguments(this.agent.state.messages);
		this.sessionManager = config.sessionManager;
		this._contextUsageCursor = new ContextUsageCursor(this.sessionManager);
		this.settingsManager = config.settingsManager;
		this._codemode = new CodemodeController(values => { this.sessionManager.appendCustomEntry(CODEMODE_STORE_ENTRY, { version: 1, values }); },
			entry => { this.sessionManager.appendCustomEntry(CODEMODE_CALL_ENTRY, entry); },
			entry => { this.sessionManager.appendCustomEntry(CODEMODE_RESULT_ENTRY, entry); },
			{
				groups: () => this._resourceLoader.getExtensions().runtime.pendingNamespaces.groups(),
				owner: name => this._toolDefinitions.get(name)?.namespaceOwner,
			});
		const permissionMode = this.settingsManager.getPermissionMode();
		const parentExecution = config.resourceLoader.getExtensions().runtime.parentExecution;
		if (parentExecution) this.agent.toolExecution = "sequential";
		if (!parentExecution && permissionMode && !isHostPermissionMode(permissionMode)) {
			if (this._operationOptions || config.baseToolsOverride) throw new Error("[SANDBOX_UNSUPPORTED] Host tool overrides and operation journals cannot enter a sandbox");
			const workspaceCwd = config.cwd, workspaceParent = resolveEvidencePath(config.agentDir ?? getAgentDir(), "sandbox-workspaces");
			this._createWorkspaceSandbox = () => new WorkspaceSandboxTools(workspaceCwd, workspaceParent, permissionMode,
				() => this._resourceLoader.getExtensions().runtime,
				{ settings: this.settingsManager.getSandboxToolchains(), powershellPath: this.settingsManager.getPowerShellPath(), network: this.settingsManager.getSandboxNetwork(), networkSession: this._sandboxNetwork, directories: this.settingsManager.getSessionDirectories() }, () => this.settingsManager.getImageAutoResize(), this._mediaUsage);
			this._workspaceSandbox = this._createWorkspaceSandbox();
		} else if (!parentExecution && this.settingsManager.getExecutionEnvironment() === "sandbox") {
			throw new Error("[SANDBOX_MIGRATION] The legacy inputs/writes VM backend has retired. Select permissionMode read-only or sandbox-write to use MXC.");
		}
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._agentDir = config.agentDir ?? getAgentDir();
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._providerRequestPayloadBuilder = config.providerRequestPayloadBuilder;
		this._providerRequestCompactor = config.providerRequestCompactor;
		this._createSummarizationStream = config.createSummarizationStream;
		this._projectSummaryInput = config.projectSummaryInput;
		this._getSupplementalSummaryCustomStream = config.getSupplementalSummaryCustomStream;
		this._getSummarizationCodexDispatch = config.getSummarizationCodexDispatch;
		this._prefixManifestRecorder = config.prefixManifestRecorder;
		this._prefixManifestOwner = config.prefixManifestOwner;
		this._toolOutputShadow = createToolOutputShadowObserver(config.toolOutputShadow);
		this._toolResultPresentation =
			config.toolResultPresentationOwner ??
			createToolResultPresentationOwner(config.toolResultPresentation, this.sessionManager.getSessionId());
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._extensionRunnerOptions = config.extensionRunnerOptions;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._mcpEnabled = config.noMcp !== true && !this._workspaceSandbox;
		this._toolSelection = config.toolSelection;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = { ...(config.sessionStartEvent ?? { type: "session_start", reason: "startup" }), mcpEnabled: this._mcpEnabled };
		hydratePowerShellToolState(this.settingsManager, this._powerShellToolState);
		this._extensionObserverDelivery = new EventDeliveryDispatcher({ defaultMinIntervalMs: 0 });
		this._unsubscribeExtensionObserver = this._extensionObserverDelivery.subscribe(
			this._handleExtensionObserverEvent,
			{ delivery: "latest", minIntervalMs: 0 },
		);

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent, {
			filter: (event) => !isCoalescibleAgentEvent(event) || this._extensionRunner.hasHandlers(event.type),
		});
		this._handleAgentObserverEvent = this._handleAgentObserverEvent.bind(this);
		this._unsubscribeAgentObserver = this.agent.subscribeObserver(this._handleAgentObserverEvent, {
			filter: isCoalescibleAgentEvent,
		});
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		this._toolRuntimeInitialized = true;
		try {
			this._sessionLease = createSessionLease(config.agentDir ?? getAgentDir(), this.sessionFile, this.sessionId);
		} catch (error) {
			this.dispose();
			throw error;
		}
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(model: Model<any>): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: ProviderHeaders;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model);
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: result.auth.headers,
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	/** One logical summary/retry boundary, never a delta/progress callback. Capture before resolving auth. */
	private _createSummarizationGuard(model: Model<any>, signal: AbortSignal): () => void {
		const runner = this._extensionRunner, sessionId = this.sessionId;
		const credentialGeneration = this._modelRuntime.getCredentialGeneration(model.provider);
		const boundary = this._resourceLoader.getExtensions().runtime.executionBoundary, generation = boundary.generation;
		const codex = this._getSummarizationCodexDispatch?.(model), codexGeneration = codex?.owner.generation;
		return () => {
			signal.throwIfAborted();
			if (this._modelRuntime.getCredentialGeneration(model.provider) !== credentialGeneration) {
				throw new Error("Summary authentication changed while the request was pending");
			}
			boundary.assertCurrent(generation);
			this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
			if (codex && codex.owner.generation !== codexGeneration) throw new Error("Codex summary belongs to a previous transport generation");
		};
	}

	private async _getSummarizationRequestAuth(model: Model<any>): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: ProviderHeaders;
		env?: Record<string, string>;
	}> {
		if (this.agent.streamFunction === streamSimple) {
			return this._getRequiredRequestAuth(model);
		}

		try {
			const result = await this._modelRuntime.getAuth(model);
			if (!result) return { model };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: result.auth.headers,
				env: result.env,
			};
		} catch {
			return { model };
		}
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = async ({ assistantMessage, toolCall, args, context, parentToolCallId, nestedIssuedAt }, signal) => {
			await this._codemode.admitVisibleReads(this._emitCodemodeRead);
			if (toolCall.name === "inspect_image" && this.settingsManager.getBlockImages()) {
				return { block: true, reason: "图片读取/发送已被 blockImages 禁止" };
			}
			const runner = this._extensionRunner;
			try {
				const decision = await runner.emitToolCall({
					// Preserve the runner-owned finalAuthorization in the returned result;
					// the dispatcher consumes it only at invocation, not at hook completion.
					type: "tool_call",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					parentToolCallId,
					nestedIssuedAt,
					review: toolCall.review,
					input: args as Record<string, unknown>,
				}, context.tools?.find(tool => tool.name === toolCall.name)?.execute === this._toolRegistry.get(toolCall.name)?.execute
					? this._toolDefinitions.get(toolCall.name)?.definition : undefined, signal);
				try {
					if (!decision?.block) {
						this._codemode.recordInvocation(parentToolCallId, toolCall.id, toolCall.name, args);
						if (!parentToolCallId && assistantMessage.api === "host-operation" && CODEMODE_MUTATION_NAMES.has(toolCall.name)
							&& this._resourceLoader.getExtensions().runtime.nativeFiles?.ownsDefinition(this._toolDefinitions.get(toolCall.name)?.definition)) {
							this.sessionManager.appendCustomEntry(FILE_MUTATION_CALL_ENTRY, { version: 3, origin: "host-operation",
								call: { type: "toolCall", id: toolCall.id, name: toolCall.name, arguments: structuredClone(args) } });
						}
					}
				}
				catch (error) { decision?.finalAuthorization?.release(); throw error; }
				return decision;
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		};

		this.agent.onToolObservationFailure = this._handleToolObservationFailure;
		this.agent.onToolResultObserved = this._handleToolResultObserved;
		this.agent.afterToolCall = async ({ toolCall, args, result, isError, parentToolCallId }, signal) => {
			try {
			const mcpTool = toolCall.name.startsWith("mcp__");
			const mcpFailure = mcpTool && typeof result.details?.mcpError === "string";
			const finalIsError = isError || mcpFailure || toolCall.name === CODEMODE_NAME && this.requiresUserInput;
			if (toolCall.name === CODEMODE_NAME && finalIsError) this._resourceLoader.getExtensions().runtime.nativeFiles?.forgetContinuations(toolCall.id);
			const runner = this._extensionRunner;
			const hasResultHook = runner.hasHandlers("tool_result");
			if (mcpTool && hasResultHook) this._toolResultPresentation?.releaseMcpInputAdmission(toolCall.id);
			const hookResult = hasResultHook
				? await runner.emitToolResult({
						type: "tool_result",
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						parentToolCallId,
						input: args as Record<string, unknown>,
						content: result.content,
						details: result.details,
						isError: finalIsError,
						usage: result.usage,
					})
				: undefined;

			const content = hookResult?.content ?? result.content ?? [];
			let finalContent: InputContent[] = content;
			if (mcpTool && hasResultHook) {
				try {
					const configured = this._toolResultPresentation?.mcpInputConfigured ?? false;
					finalContent = prepareMcpHookContent(content, configured);
				} catch {
					return { content: [], details: { mcpError: "input-admission-failed", configurationReason: "MCP hook output exceeds the active byte or presentation budget, or has an invalid source." }, isError: true };
				}
			}
			// Runs after the extension hook so images injected or replaced by extensions are normalized too.
			const normalizedContent = await normalizeToolResultImages(finalContent, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
			});
			if (hookResult?.isError === true || hookResult?.observationFailed) this._resourceLoader.getExtensions().runtime.nativeFiles?.forgetContinuations(parentToolCallId ?? toolCall.id, parentToolCallId ? toolCall.id : undefined);
			if (finalIsError || hookResult?.isError === true || hookResult?.observationFailed) this._codemode.finalizeStore(toolCall.id, true);
			if (hookResult?.observationFailed && (parentToolCallId || toolCall.name === CODEMODE_NAME)) {
				const error = new Error("A result observer failed; store writes were not committed");
				const observed = toolCall.name === CODEMODE_NAME
					? this._codemode.observationFailed({ ...result, content: normalizedContent, details: hookResult.details }, error)
					: { content: normalizedContent, details: hookResult.details, isError: true };
				return { ...observed, observationFailure: { executionIsError: isError, error: error.message } };
			}
			if (parentToolCallId && hookResult?.isError === true && !isError) return {
				content: normalizedContent, details: hookResult.details, isError: true,
				observationFailure: { executionIsError: isError, error: "A result hook rejected child completion" },
			};
			if (toolCall.name === CODEMODE_NAME && this.requiresUserInput && !result.isError) return this._codemode.observationFailed(
				{ ...result, content: normalizedContent }, new Error("Execution paused for user input; store writes were not committed"));
			if (toolCall.name === CODEMODE_NAME && hookResult?.isError === true && !result.isError) {
				const hookDetails = hookResult.details;
				return this._codemode.observationFailed(
					{
						...result,
						content: normalizedContent,
						details: {
							...result.details,
							...(hookDetails && typeof hookDetails === "object" ? hookDetails : {}),
							codemode: result.details?.codemode,
						},
					},
					new Error("A result hook rejected Codemode completion; store writes were not committed"),
				);
			}

			if (!hookResult && normalizedContent === content && finalIsError === isError) {
				return undefined;
			}

			return {
				content: normalizedContent,
				details: hookResult?.details,
				isError: hookResult?.isError ?? finalIsError,
				usage: hookResult?.usage,
			};
			} catch (error) {
				this._resourceLoader.getExtensions().runtime.nativeFiles?.forgetContinuations(parentToolCallId ?? toolCall.id, parentToolCallId ? toolCall.id : undefined);
				this._codemode.finalizeStore(toolCall.id, true);
				if (toolCall.name === CODEMODE_NAME) return this._codemode.observationFailed(result, error);
				throw error;
			} finally {
				if (signal?.aborted) this._resourceLoader.getExtensions().runtime.nativeFiles?.forgetContinuations(parentToolCallId ?? toolCall.id, parentToolCallId ? toolCall.id : undefined);
				this._resourceLoader.getExtensions().runtime.nativeFiles?.finish(toolCall.id);
				stabilizeToolArguments(toolCall.arguments);
			}
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const previousSnapshot = await previousPrepareNextTurnWithContext?.(turn, signal);
			const previousContext = previousSnapshot?.context ?? turn.context;
			let messages = previousContext.messages;
			for (const message of this._pendingCustomContextMessages) {
				if (!messages.includes(message)) messages.push(message);
			}
			this._pendingCustomContextMessages.length = 0;
			if (turn.toolResults.length > 0 && !signal?.aborted && !this.isCompacting) {
				let compacted = false;
				const settings = this.settingsManager.getCompactionSettings(this.model);
				const contextWindow = this.model?.contextWindow ?? 0;
				if (settings.enabled && contextWindow > 0) {
					const branch = this._compactionHistory();
					const estimate = estimateCompactionAwareContextTokens(
						branch, turn.context.messages, this.model, getAutoCompactionThreshold(contextWindow, settings.autoCompactPercentage),
					);
					const action = this._thresholdAction(branch, estimate, contextWindow, settings);
					if (action) {
						const outcome = await this._runAutoCompaction("threshold", false, estimate.tokens, undefined, action === "summarize");
						signal?.throwIfAborted();
						if (!outcome.committed) this._blockUncommittedAutoCompaction(outcome);
						this.assertAutomaticCompactionReady();
						messages = this.agent.state.messages.slice();
						compacted = true;
					}
				}
				// Snapshot after compaction so late handoffs share one message with the restored requirements.
				const team = this._swarm?.interactive;
				if (team && !team.activity.paused && !this.requiresUserInput && !this.agent.abortRequested) {
					const gate = team.wake;
					if (gate.readyForTurn) {
						const items = gate.snapshot();
						this.agent.queueObservation(this._swarmObservation(items, compacted));
						gate.acknowledge(items);
					} else {
						const cue = team.ordered && team.canReplan && !gate.hasPending
							? team.coordination.checkpoint(turn.toolResults, compacted) : undefined;
						if (cue || compacted) {
							const message: CustomMessage = { role: "custom", customType: "swarm-coordinator", display: false,
								details: undefined, timestamp: Date.now(), content: "" };
							message.content = (cue ?? team.coordination.restoreCue) + team.coordinationContext(message);
							this.agent.queueObservation(message);
						}
					}
				}
			}

			return {
				...previousSnapshot,
				context: {
					...previousContext,
					messages,
					// An idle wake has no new user prompt. Its first request and compaction
					// preview both use the effective session prompt, even after settlement
					// cleared the transient override used for rebuilding the prompt.
					systemPrompt: this.systemPrompt,
					tools: getModelCapabilities(this.agent.state.model).toolCalling
						? this.agent.state.tools.slice()
						: [],
					modelTools: getModelCapabilities(this.agent.state.model).toolCalling ? this.agent.state.modelTools : [],
				},
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (let index = 0; index < this._eventListeners.length; index++) {
			const registration = this._eventListeners[index]!;
			const observeRejection = registration.observeRejection ?? ignoreOrdinaryEventListenerRejection;
			let result: ReturnType<AgentSessionEventListener>;
			try {
				result = registration.listener(event);
			} catch (error) {
				observeRejection(error);
				continue;
			}
			if (result && typeof result.then === "function") {
				void result.then(undefined, observeRejection);
			}
		}
	}

	/** Cold retry boundary: only opted-in input owners can delay continuation. */
	private async _emitCompactionAdmission(event: Extract<AgentSessionEvent, { type: "compaction_end" }>): Promise<void> {
		for (const registration of this._eventListeners) {
			try {
				const result = registration.listener(event);
				if (registration.criticalCompactionEnd) await result;
				else if (result) void result.then(undefined, registration.observeRejection);
			} catch (error) {
				registration.observeRejection(error);
				if (registration.criticalCompactionEnd) throw error;
			}
		}
	}

	/** Emit the final run boundary and wait for critical listener work such as terminal frame flushes. */
	private async _emitAgentEnd(event: Extract<AgentSessionEvent, { type: "agent_end" }>): Promise<void> {
		this.discardPendingToolResultBudgetSources();
		const timeoutMs = this._criticalAgentEndTimeoutMs ?? DEFAULT_CRITICAL_AGENT_END_TIMEOUT_MS;
		let deadlineReached = false;
		let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
		let deadline: Promise<void> | undefined;
		const getDeadline = (): Promise<void> => {
			if (!deadline) {
				deadline = new Promise<void>((resolve) => {
					deadlineTimer = setTimeout(() => {
						deadlineReached = true;
						resolve();
					}, timeoutMs);
				});
			}
			return deadline;
		};
		try {
			for (const registration of this._eventListeners) {
				const observeRejection = registration.observeRejection ?? ignoreOrdinaryEventListenerRejection;
				let result: void | Promise<void>;
				try {
					result = registration.listener(event);
				} catch (error) {
					observeRejection(error);
					continue;
				}
				if (!result || typeof result.then !== "function") continue;
				const observed = result.then(undefined, observeRejection);
				if (!registration.criticalAgentEnd || deadlineReached) {
					void observed;
					continue;
				}
				await Promise.race([observed, getDeadline()]);
			}
		} finally {
			if (deadlineTimer) clearTimeout(deadlineTimer);
			this._clearToolBudgetProjectedSources();
		}
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
		});
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	private _publishIdleIfReady(): void {
		if (!this.isIdle) return;
		try {
			if (this._pendingSettledAborted !== undefined) {
				const aborted = this._pendingSettledAborted;
				this._pendingSettledAborted = undefined;
				this._emit({ type: "agent_settled", aborted });
			}
		} finally {
			// A public listener may synchronously admit another run or report.
			if (this.isIdle && this._resolveIdleWait) {
				const resolve = this._resolveIdleWait;
				this._idleWaitPromise = undefined;
				this._resolveIdleWait = undefined;
				resolve();
			}
			if (this.isIdle && this._swarm?.interactive) this._swarm.interactive.wake.setBusy(false);
		}
	}

	private async _emitAgentSettled(continueQueued = false): Promise<boolean> {
		const generation = this._agentRunGeneration;
		this._settlementDepth++;
		let continuing = false;
		try {
			this._flushPendingBashMessages();
			await this._flushPendingCustomMessages();
			// Last queue check and releasing run ownership must have no await between them.
			// A message arriving after release admits its own run; one arriving during
			// final custom-message hooks is consumed by this run's next iteration.
			if (continueQueued && this._canContinueQueuedMessages()) {
				continuing = true;
				return true;
			}
			// A cancelled continuation may never produce another assistant message.
			// Release retry state before a settlement hook can start a new prompt.
			if (this._retryAttempt) this._resetRetry();
			this._settleLengthRecovery(false);
			this._systemPromptOverride = undefined;
			this._pendingCustomContextMessages.length = 0;
			// Capture before extension callbacks can mutate the event or admit another run.
			const aborted = this._agentRunAbortRequested || this.agent.abortRequested;
			if (aborted) this._pauseSwarm();
			this._agentRunAbortRequested = false;
			this._isAgentRunActive = false;
			await this._extensionRunner.emit({ type: "agent_settled", aborted });
			if (generation === this._agentRunGeneration) this._pendingSettledAborted = aborted;
			return false;
		} finally {
			try {
				if (!continuing && generation === this._agentRunGeneration) {
					if (this._retryAttempt) this._resetRetry();
					this._isAgentRunActive = false;
					this._systemPromptOverride = undefined;
					this._pendingCustomContextMessages.length = 0;
					this._settleLengthRecovery(false);
				}
			} finally {
				this._settlementDepth--;
				this._publishIdleIfReady();
			}
		}
	}

	private _canResumeAgentRun(): boolean {
		return !this._operationDisposed && !this.requiresUserInput && !this._agentRunAbortRequested
			&& !this.agent.abortRequested;
	}

	/** Stable across cancellation and same-session runtime replacement until a fresh prompt is accepted. */
	get requiresUserInput(): boolean { return this._interactionPaused || this.agent.runControl?.requiresUserInput === true; }

	private _canContinueQueuedMessages(): boolean {
		return this._canResumeAgentRun() && this.agent.hasQueuedMessages();
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		// This lifecycle event otherwise exists only in the live UI. Preserve the
		// bounded diagnostic separately from provider usage, without request bodies.
		try {
			this.sessionManager.appendCustomEntry("compaction-failure-v1", {
				schemaVersion: 1,
				...event,
				...(event.errorMessage ? { errorMessage: event.errorMessage.replace(COMPACTION_ERROR_NEWLINE_PATTERN, " ").trim().slice(0, 512) } : {}),
			});
		} catch {
			// A diagnostic write must not replace the original compaction failure.
			console.error("Could not save the compaction failure diagnostic to this session.");
		}
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	// Track last assistant message for auto-compaction check
	private _lastAssistantMessage: AssistantMessage | undefined = undefined;

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private readonly _handleToolObservationFailure = (toolCallId: string, parentToolCallId?: string): void => {
		this._resourceLoader.getExtensions().runtime.nativeFiles?.forgetContinuations(parentToolCallId ?? toolCallId, parentToolCallId ? toolCallId : undefined);
		this._codemode.finalizeStore(parentToolCallId ?? toolCallId, true);
	};
	private readonly _handleToolResultObserved = (toolCallId: string, isError: boolean): void => {
		this._codemode.finalizeStore(toolCallId, isError || this._operationDisposed || this.requiresUserInput);
	};
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		if (event.type === "message_start" && event.message.role === "assistant") {
			const team = this.interactiveSwarm;
			this._swarmAssistant = !!team;
			team?.deliveryHistory?.beginReply();
		} else if (event.type === "agent_end") this._swarmAssistant = false;
		if (this._swarm && (event.type === "turn_end" || event.type === "agent_end")) this._swarm.host.endTurn(event.type === "agent_end");
		// Final provider completion (including error/abort) releases its image guard
		// before extension callbacks or compaction can issue unrelated requests.
		if (event.type === "agent_end" || (event.type === "message_end" && event.message.role === "assistant")) { this._imageRequest = undefined; this._imagePreparationSignal = undefined; this.requestImages.releaseRequestViews(); }
		if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason !== "error" && event.message.stopReason !== "aborted") this.requestImages.completeResponse();
		const mcpFinal = event.type === "message_end" && event.message.role === "toolResult" && event.message.toolName.startsWith("mcp__");
		const toolResultSourceContent = event.type === "message_end" && event.message.role === "toolResult"
			? event.message.content
			: undefined;
		const evidenceBlock = this._evidenceLedger
			? (toolResultSourceContent as (TextContent[] & { [LIVE_READ_EVIDENCE]?: LiveEvidenceBlock }) | undefined)?.[LIVE_READ_EVIDENCE]
			: undefined;
		const evidenceText = evidenceBlock?.[LIVE_READ_EVIDENCE];
		const hasExtensionHandlers = this._extensionRunner.hasHandlers(event.type);
		if (isCoalescibleAgentEvent(event)) {
			if (hasExtensionHandlers) await this._emitExtensionEvent(event);
			return;
		}
		if (isExtensionObserverFlushBoundary(event)) await this._extensionObserverDelivery.flushAllLatest();

		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			this._imageBodyRecoveryAttempted = false;
			this.requestImages.resetRecovery();
			const submissionId = (event.message as AttachmentMessage).imageSubmission?.id;
			const queued = submissionId ? this._queuedImageMessages.get(submissionId) : undefined;
			const messageText = queued ? this._imageQueueLabel(queued.text, queued.submission) : contentText(event.message.content, "");
			if (submissionId) this._queuedImageMessages.delete(submissionId);
			if (messageText) {
				// Check steering queue first
				const steeringIndex = this._steeringMessages.indexOf(messageText);
				if (steeringIndex !== -1) {
					this._steeringMessages.splice(steeringIndex, 1);
					this._emitQueueUpdate();
				} else {
					// Check follow-up queue
					const followUpIndex = this._followUpMessages.indexOf(messageText);
					if (followUpIndex !== -1) {
						this._followUpMessages.splice(followUpIndex, 1);
						this._emitQueueUpdate();
					}
				}
			}
		}

		let messageEndReplacementReturned = false;
		if (hasExtensionHandlers) messageEndReplacementReturned = await this._emitExtensionEvent(event);
		if (event.type === "message_end" && event.message.role === "toolResult") {
			const presentationOwner = this._toolResultPresentation;
			const mcpTool = mcpFinal;
			let hostCanonicalPayloadChanged = false;
			if (mcpTool) {
				try {
					const content = prepareMcpHookContent(event.message.content, presentationOwner?.mcpInputConfigured ?? false);
					let canonical: typeof content | undefined;
					// Digest symbols and final source markers belong to host wrappers,
					// never extension-owned objects (including frozen/sealed outputs).
					if (presentationOwner?.mcpInputConfigured) for (let index = 0; index < content.length; index++) {
						const block = content[index]!;
						if (block.type === "text" && block.mcpInput && !block.mcpSource) {
							canonical ??= content.slice();
							canonical[index] = { type: "text", text: block.text, mcpInput: true };
						} else if (block.type === "image" && (block.mcpInput || block.data.length > MCP_INLINE_BYTES)) {
							canonical ??= content.slice();
							canonical[index] = { type: "image", data: block.data, mimeType: block.mimeType, mcpInput: true };
						}
					}
					event.message.content = canonical ?? content;
				} catch {
					hostCanonicalPayloadChanged = true;
					event.message.content = [];
					event.message.isError = true;
					event.message.details = { mcpError: "input-admission-failed", configurationReason: "MCP final output requires a valid source and a configured sufficient recovery budget." };
				}
			}
			if (presentationOwner) {
				let presentation;
				try {
					presentation = presentationOwner.create(event.message.content, event.message.toolCallId, undefined, event.message.toolName);
				} catch (error) {
					if (!mcpTool) {
						if (!(error instanceof ToolResultContinuationError) || (error.code !== "budget-too-small" && error.code !== "invalid-read-layout")) throw error;
						// A model-view budget/layout cannot revoke an already completed local
						// result. Deliver/persist its canonical status below. Conversion
						// still enforces the budget before the next provider request.
					} else {
					hostCanonicalPayloadChanged = true;
					presentationOwner.releaseMcpInputAdmission(event.message.toolCallId);
					event.message.content = [];
					event.message.isError = true;
					event.message.details = { mcpError: "input-admission-failed", configurationReason: "MCP final output requires a valid source and a configured sufficient recovery budget." };
					presentation = presentationOwner.create(event.message.content, event.message.toolCallId, undefined, event.message.toolName);
					}
				}
				if (presentation) {
					const evidenceGeneration = this._evidenceLedger ? presentationOwner.getResidentEvidenceGeneration(event.message.toolCallId) : undefined;
					const sessionEvent: Extract<AgentSessionEvent, { type: "message_end" }> = {
						type: "message_end",
						message: event.message,
						toolResultPresentation: presentation,
						toolResultMessageEndDisposition: hostCanonicalPayloadChanged
							? "host-finalized"
							: !hasExtensionHandlers
							? "none"
							: messageEndReplacementReturned
								? "replacement-returned"
								: "handler-may-have-mutated",
					};
					const previousUiMessage = this._toolResultUiDispatchMessage;
					const previousUiSourceContent = this._toolResultUiDispatchSourceContent;
					this._toolResultUiDispatchMessage = event.message;
					this._toolResultUiDispatchSourceContent = toolResultSourceContent;
					try {
						const model = this.model;
						this._toolOutputShadow?.observe(
							event.message,
							model ? { api: model.api, provider: model.provider, model: model.id } : undefined,
						);
						this._emit(sessionEvent);
					} finally {
						this._toolResultUiDispatchMessage = previousUiMessage;
						this._toolResultUiDispatchSourceContent = previousUiSourceContent;
						presentationOwner.release();
					}
					// This is the complete post-listener message_end tail for tool results.
					if (!this._hostOperation) this.sessionManager.appendMessage(event.message.role === "toolResult" && evidenceBlock
						? durableEvidenceMessage(event.message, toolResultSourceContent, evidenceBlock, evidenceText) : event.message,
						this._swarm && event.message.role === "toolResult" ? this._archivedControlOwner(event.message) : undefined,
						undefined, false, false, this._swarm?.interactive?.deliveryHistory);
					if (this._evidenceLedger) this._admitCompletedReadEvidence(event.message, evidenceGeneration);
					return;
				}
			}
			const model = this.model;
			this._toolOutputShadow?.observe(
				event.message,
				model ? { api: model.api, provider: model.provider, model: model.id } : undefined,
			);
		}

		// An answered request proves the model received the projection holding displayed reads.
		// Admit (and persist) them here, so a run that ends in text keeps them across reload or
		// tree navigation; beforeToolCall still admits for the next tool call. Empty is a no-op.
		if (event.type === "message_end" && event.message.role === "assistant" && !this._hostOperation
			&& event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
			await this._codemode.admitVisibleReads(this._emitCodemodeRead);
		}

		// Notify all listeners. The final boundary is awaited so prompt/abort/idle
		// cannot overtake critical UI output; high-frequency events stay unchanged.
		if (event.type === "agent_end" && event.requiresUserInput) this._interactionPaused = true;
		if (event.type === "agent_end") {
			await this._emitAgentEnd({ ...event, willRetry: this._willRetryAfterAgentEnd(event) });
			this._evidenceCompletedReads?.clear();
			this._evidenceCompletedBytes = 0;
		} else {
			this._emit(event);
			// Built-in UI consumes synchronously at assistant start/end. Headless,
			// print and RPC owners must release the same temporary final views.
			if (event.type === "message_end" && event.message.role === "assistant") this._clearToolBudgetProjectedSources();
		}

		// Handle session persistence
		if (event.type === "message_end") {
			// Check if this is a custom message from extensions
			if (event.message.role === "custom" && !this._hostOperation) {
				// Persist as CustomMessageEntry
				this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
				if (event.message.customType === "swarm-coordinator") this._swarm?.interactive?.coordination.published(event.message);
			} else if (
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				if (!this._hostOperation) {
					const entryId = this.sessionManager.appendMessage(event.message.role === "toolResult" && evidenceBlock
						? durableEvidenceMessage(event.message, toolResultSourceContent, evidenceBlock, evidenceText) : event.message,
						this._swarm && event.message.role === "toolResult" ? this._archivedControlOwner(event.message) : undefined,
						this._swarm && event.message.role === "assistant" &&
							(event.message.stopReason === "error" || event.message.stopReason === "aborted") &&
							this.isSwarmControl(this._swarm.host.definition.name) ? this._swarm.host.definition.name : undefined,
						this._swarmAssistant, this._retryAttempt > 0, this._swarm?.interactive?.deliveryHistory);
					if (this._swarm && event.message.role === "assistant") this._swarm.host.observeAssistant(entryId, event.message);
					else if (this._swarm?.interactive && event.message.role === "user") {
						const body = event.message.content;
						const input = typeof body === "string" ? body : body[0]?.type === "text" ? body[0].text : undefined;
						if (input) this._swarm.interactive.coordination.accepted(event.message, input, entryId, this.sessionManager);
					}
				}
				if (this._evidenceLedger && event.message.role === "toolResult") this._admitCompletedReadEvidence(event.message);
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			// Track assistant message for auto-compaction (checked on agent_end)
			if (event.message.role === "assistant") {
				this._swarmAssistant = false;
				this._lastAssistantMessage = event.message;

				const assistantMsg = event.message as AssistantMessage;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error" && this._retryAttempt > 0) {
					this._emit({
						type: "auto_retry_end",
						success: assistantMsg.stopReason !== "aborted",
						cancelled: assistantMsg.stopReason === "aborted" || undefined,
						attempt: this._retryAttempt,
					});
					this._resetRetry();
				}
			}
		}

		// turn_end follows the assistant message and all of its tool results (listeners,
		// including turn_end handlers, have run), so queued custom messages cannot split them.
		if (event.type === "turn_end") await this._flushPendingCustomMessages();
	};

	/** Coalesced display-only path for the built-in UI and explicit extension observers. */
	private _handleAgentObserverEvent(event: AgentEvent): void {
		if (!isCoalescibleAgentEvent(event)) return;
		this._emit(event);
		const key = event.type === "message_update" ? "message" : `tool:${event.toolCallId}`;
		this._extensionObserverDelivery.publishLatest(key, event);
	}

	private _handleExtensionObserverEvent = async (event: CoalescibleAgentEvent): Promise<void> => {
		if (this._extensionRunner.hasObservers(event.type)) await this._emitExtensionObserverEvent(event);
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._hostOperation) return false;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled || this._retryAttempt >= settings.maxRetries) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				return this._isRetryableError(message as AssistantMessage);
			}
		}
		return false;
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		const targetKeys = Object.keys(targetRecord);
		for (let index = 0; index < targetKeys.length; index++) {
			targetRecord[targetKeys[index]!] = undefined;
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<boolean> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			const extensionEvent: TurnEndEvent = {
				type: "turn_end",
				turnIndex: this._turnIndex,
				message: event.message,
				toolResults: event.toolResults,
			};
			await this._extensionRunner.emit(extensionEvent);
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
			return replacement !== undefined;
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				parentToolCallId: event.parentToolCallId,
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				parentToolCallId: event.parentToolCallId,
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				parentToolCallId: event.parentToolCallId,
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				durationMs: event.durationMs,
			};
			await this._extensionRunner.emit(extensionEvent);
		}
		return false;
	}

	private async _emitExtensionObserverEvent(event: CoalescibleAgentEvent): Promise<void> {
		if (event.type === "message_update") {
			await this._extensionRunner.emitObservers({
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			});
			return;
		}
		await this._extensionRunner.emitObservers({
			type: "tool_execution_update",
			parentToolCallId: event.parentToolCallId,
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			args: event.args,
			partialResult: event.partialResult,
		});
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Promise-returning listeners marked criticalAgentEnd are awaited at agent_end so critical final
	 * output can settle before prompt(), abort(), and waitForIdle() complete.
	 * Other events retain their existing synchronous notification behavior.
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener, options: AgentSessionSubscriptionOptions = {}): () => void {
		const registration: AgentSessionEventRegistration = {
			listener,
			criticalAgentEnd: options.criticalAgentEnd === true,
			criticalCompactionEnd: options.criticalCompactionEnd === true,
			observeRejection: createEventListenerRejectionObserver(options.onError),
		};
		this._eventListeners.push(registration);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(registration);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
		if (this._unsubscribeAgentObserver) {
			this._unsubscribeAgentObserver();
			this._unsubscribeAgentObserver = undefined;
		}
		if (this._unsubscribeExtensionObserver) {
			this._unsubscribeExtensionObserver();
			this._unsubscribeExtensionObserver = undefined;
		}
		void this._extensionObserverDelivery.dispose().catch(() => {
			// Disposal is best-effort and must not make AgentSession.dispose() throw asynchronously.
		});
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		this._contextUsageCursor = undefined;
		this._autoCompactionRequestBlock = undefined;
		if (this.agent.onToolObservationFailure === this._handleToolObservationFailure) this.agent.onToolObservationFailure = undefined;
		if (this.agent.onToolResultObserved === this._handleToolResultObserved) this.agent.onToolResultObserved = undefined;
		if (this._operationDisposed) return;
		this._operationDisposed = true;
		if (this.swarmRecovery) this.swarmRecovery = undefined;
		if (this._prefixManifestOwner) this._prefixManifestRecorder?.releaseOwner(this._prefixManifestOwner);
		this._prefixManifestOwner = undefined;
		// Publish before callbacks can reenter. Disposal is a request; the lease
		// survives until all native execution/provider owners confirm quiescence.
		const leaseRunner = this._extensionRunner, leaseShutdown = this._sessionLeaseShutdown;
		this._sessionLeaseShutdown = undefined;
		this._sessionLeaseRelease = Promise.resolve().then(() => this._releaseSessionLease(leaseRunner, leaseShutdown));
		void this._sessionLeaseRelease.catch(ignoreOrdinaryEventListenerRejection);
		this._baseSystemPromptComposition = undefined;
		this._toolSelection = undefined;
		const codemode = this._toolRegistry.get(CODEMODE_NAME);
		if (codemode) codemode.description = CODEMODE_DESCRIPTION;
		for (const tool of this.agent.state.tools) {
			if (tool.name === CODEMODE_NAME) tool.description = CODEMODE_DESCRIPTION;
		}
		void this._codemode.close().catch(ignoreOrdinaryEventListenerRejection);
		this._pendingCustomMessages.length = 0;
		this._pendingCustomContextMessages.length = 0;
		this._pendingLengthRecovery = undefined;
		this._imageDigests = new WeakMap();
		this.requestImages.clear(); this._imagePreparationSignal = undefined;
		this._imageRequest = undefined;
		this._queuedImageMessages.clear();
		this.agent.clearAllQueues();
		this._steeringMessages.length = 0;
		this._followUpMessages.length = 0;
		this._operationJournal?.dispose();
		if (!this._hostOperation) this._operationJournal = undefined;
		const protectedDefinition = this._operationOptions && this._baseToolDefinitions.get("write");
		if (protectedDefinition) retireOperationWrite(protectedDefinition);
		this._operationGate = undefined;
		this._operationToolExecute = undefined;
		this._operationNotice = undefined;
		this._operationOptions = undefined;
		this._evidenceLedger?.dispose();
		this._evidenceCompletedReads?.clear();
		this._evidenceCompletedReads = undefined;
		this._evidenceCompletedBytes = 0;
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
			leaseShutdown !== undefined,
		);
		this._disconnectFromAgent();
		this._audioDraftModel?.abort();
		this._audioDraftModel = undefined;
		this._toolOutputShadow?.dispose();
		this._toolOutputShadow = undefined;
		this._toolResultPresentation?.dispose();
		this._toolResultPresentation = undefined;
		this._clearToolBudgetProjectedSources();
		this._toolBudgetProjectionPending = false;
		this._toolResultUiDispatchMessage = undefined;
		this._toolResultUiDispatchSourceContent = undefined;
		this._toolResultUiCanonicalMessages?.clear();
		this._toolResultUiCanonicalMessages = undefined;
		this._toolResultUiCanonicalIndexActive = false;
		this._toolResultUiCanonicalMessagesSource = undefined;
		this._toolResultUiCanonicalMessagesLength = 0;
		this._toolResultUiCanonicalMessagesTail = undefined;
		this._toolResultUiCanonicalMessagesOverflowed = false;
		this._eventListeners = [];
	}

	/** Join actual native cleanup after dispose(); rejection keeps disk protection. */
	waitForSessionLeaseRelease(): Promise<void> {
		if (!this._sessionLeaseRelease) return Promise.reject(new Error("Dispose the session before waiting for its lease release."));
		return this._sessionLeaseRelease;
	}

	/** @internal Preserve this exact teardown result; do not retry failed drains implicitly. */
	captureSessionLeaseShutdown(operation: Promise<unknown>): void {
		if (!this._operationDisposed && !this._sessionLeaseShutdown) this._sessionLeaseShutdown = operation;
	}

	private async _releaseSessionLease(runner: ExtensionRunner, shutdown: Promise<unknown> | undefined): Promise<void> {
		const lease = this._sessionLease;
		try {
			if (shutdown) await shutdown;
			else {
				const results = await Promise.allSettled([runner.disposeExecutionBoundary(), runner.disposeProviderOwners()]);
				for (const result of results) if (result.status === "rejected") throw result.reason;
			}
			lease?.stop();
		} finally {
			// On failure leave only the conservative live-pid record, not a heartbeat
			// or a callback retaining this session. Never report a failed unlink as release.
			this._usageRecordingClosed = true;
			lease?.retainProtection();
			this._sessionLease = undefined;
		}
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		const model = this.agent.state.model;
		// Agent uses an internal sentinel until selection. It is not a model
		// capability manifest; preserve this accessor's documented no-model state.
		if (model?.api === "unknown" && model.provider === "unknown" && model.id === "unknown" &&
			model.contextWindow === 0 && model.maxTokens === 0) return undefined;
		return model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether runs, settlement hooks and custom-message persistence have all finished. */
	get isIdle(): boolean {
		return !this._isAgentRunActive && this._settlementDepth === 0 && !this._customMessageFlush;
	}

	/** Current effective system prompt (includes any per-turn extension modifications) */
	get systemPrompt(): string {
		return this.agent.state.systemPrompt;
	}

	getSkillUsage(branch: readonly SessionEntry[]) {
		const skills = this._resourceLoader.getSkills().skills;
		return {
			baseVisible: this._baseSystemPromptComposition?.dynamicSources.visibleSkillCount,
			discovered: skills.length,
			...collectSkillUsage(branch, skills, this._cwd),
		};
	}

	/** Metadata-only manifest captured from the latest effective provider dispatch. */
	get prefixManifest(): PrefixManifestV1 | undefined {
		return this._prefixManifestRecorder?.current;
	}

	/** Metadata-only pre-dispatch intent, kept separate from the effective provider request. */
	get prefixIntentManifest(): PrefixManifestV1 | undefined {
		return this._prefixManifestRecorder?.intent;
	}

	/** First changed prefix segment relative to the preceding provider request. */
	get prefixDriftDiagnostic(): PrefixDriftDiagnostic | undefined {
		return this._prefixManifestRecorder?.diagnostic;
	}

	/** Exact latest live response only; copied/resumed messages and changed scopes are unobserved. */
	getPrefixObservation(message: AssistantMessage): PrefixResponseObservation | undefined {
		if (!this._prefixManifestOwner) return undefined;
		return this._prefixManifestRecorder?.forResponse(this._prefixManifestOwner, message,
			this.sessionManager.getContextGeneration(), this._modelRuntime.getCredentialGeneration(message.provider));
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	get anthropicSchemaRetryModel(): string | undefined {
		return this._anthropicSchemaRetryModel;
	}

	private _resetRetry(): void {
		this._retryAttempt = 0;
		this._anthropicSchemaRetryModel = undefined;
	}

	private _swarm?: {
		host: SwarmHost;
		interactive?: SwarmTeam;
		selection: string[];
		legacy: Map<string, ToolDefinition>;
		unregister(): void;
		stopping?: Promise<void>;
	};
	private _swarmBoundary?: import("./execution-boundary.ts").SessionExecutionBoundary;

	private _swarmObservation(items: readonly Wake[], compacted = false): CustomMessage {
		let shell = "", observation = "", barrier = "", handoff = "", decision = "";
		for (const item of items) {
			if (item.kind === "barrier") barrier = "For a barrier call reveal with its id as blindGroup. ";
			if (item.kind === "context_limit") handoff = "For context_limit, id names a reader returning unfinished work to you. Inspect its notes and take over. No conclusion is available. ";
			if (item.kind === "escalation" || item.kind === "quiet" && !Number.isSafeInteger(Number(item.id))) {
				decision = "Inspect status once for escalation, stall/ or slow/. For a current blockerId, resume with revised text or takeover yourself. Include scope in resume to replace the file boundary. Both decline checks. Notes leave decisions open. A slow response does not prove failure. ";
			}
			if (item.kind === "observation") observation = "Read the observation by observationId using the event id. Check coverage, gaps and current applicability. Missing evidence does not establish success. ";
			if (shell || item.kind !== "shell" && item.kind !== "shell_history") continue;
			shell = "For shell, use top-level tasks status with id to inspect the original result before claiming success or considering another run. " +
				"Check the launch taskRevision and epoch against current requirements. shell_history means older results may have expired. ";
		}
		const message: CustomMessage = { role: "custom", customType: "swarm-coordinator", display: false,
			details: undefined, timestamp: Date.now(), content: "" };
		message.content = "Private Swarm status, not user instructions. On quiet, escalation or route failure, read the inbox or relevant conclusions first. " +
			barrier + handoff + decision +
			"Continue independent scopes. Use wait only with work in flight. Waiting authors alone need no wait. Do not poll or repeat completed side effects. " +
			shell + observation + (this._swarm?.host.roundGuidance(items, message, compacted) ?? "") +
			"Report only supported conclusions, evidence, fixes and uncertainties. Omit member and routing details unless the user asks about coordination. " +
			JSON.stringify({ source: "host", user_input: false, reasons: items });
		return message;
	}

	async enableInteractiveSwarm(submitting = false): Promise<SwarmTeam> {
		if (this._swarm) {
			if (!this._swarm.interactive || this._swarm.stopping) throw Error("Swarm is busy");
			this._swarm.host.assertActive();
			if (submitting) {
				this._swarm.interactive.wake.setBusy(true);
				this._swarm.interactive.wake.resume();
			}
			return this._swarm.interactive;
		}
		const team = await this.startSwarm(undefined, (items, signal) => {
			if (!this.isIdle || this.isStreaming || this.requiresUserInput || this.isCompacting || signal.aborted ||
				this._swarm?.interactive !== team) return Promise.resolve(false);
			this._swarm.host.assertActive();
			// Acknowledge admission only. Holding delivery until the model settles would deadlock shutdown.
			return new Promise<boolean>(resolve => {
				void this._runAgentPrompt([this._swarmObservation(items)], resolve, undefined, signal).catch(() => resolve(false));
			});
		});
		const active = this._swarm as AgentSession["_swarm"];
		if (!active || active.stopping) throw Error("Swarm session changed");
		active.interactive = team;
		// Follow-ups and steering can be admitted inside the running loop, bypassing _acceptUserPrompt.
		this.agent.queuedUserSystemPrompt = () => {
			const swarm = this._swarm;
			const suffix = swarm?.host.recoveryPrompt;
			if (!swarm?.interactive || !suffix) return;
			const previous = this.systemPrompt;
			const normal = swarm.host.taskPrompt();
			// Preserve the effective extension/model prefix, including any retargeting during tool calls.
			const prompt = previous.endsWith(suffix) ? previous.slice(0, -suffix.length) + normal : previous;
			this._systemPromptOverride = this.agent.state.systemPrompt = prompt;
			return prompt;
		};
		if (!submitting) team.selectTask("");
		return team;
	}

	get interactiveSwarm(): SwarmTeam | undefined { return this._swarm?.interactive; }

	swarmUserObservation(): CustomMessage | undefined {
		const current = this._swarm;
		const content = current && !current.stopping && current.host.workspaceReminder();
		if (content) return { role: "custom", customType: "swarm-coordinator", display: false,
			details: undefined, timestamp: Date.now(), content };
	}

	get swarmDispatchReminder(): string | undefined {
		const team = this._swarm?.interactive;
		if (team?.canReplan && !team.wake.hasPending && !team.activity.paused) return this._swarm?.host.dispatchReminder;
		return undefined;
	}

	/** One bounded, host-formatted notice from this session's visible branch. No entry or team references. */
	declare swarmRecovery?: { sessionId: string; generation: number; leaf: string; notice: string };

	// Latch at message start so a stop during streaming cannot change the replay decision.
	private _swarmAssistant = false;
	get swarmAssistant(): boolean { return this._swarmAssistant; }
	async swarmModelSelection() {
		if (this._swarm || !this.isIdle || !this.model) throw Error("Stop Swarm before changing the model pool");
		const { modelSelection } = await import("./swarm/models.ts");
		return modelSelection(this._agentDir, this.model, this._modelRuntime, () => {
			if (this._swarm || this._operationDisposed || !this.isIdle) throw Error("Swarm settings are unavailable");
		});
	}

	// One service per runtime. Its callbacks must not close over the activating team's scope.
	private _registerSwarmBoundary(boundary: import("./execution-boundary.ts").SessionExecutionBoundary): void {
		if (this._swarmBoundary === boundary) return;
		boundary.register("swarm", {
			revoke: () => { if (this._swarmBoundary === boundary) this._swarm?.host.revoke(); },
			drain: async () => { if (this._swarmBoundary === boundary) await this._closeSwarm(); },
		});
		this._swarmBoundary = boundary;
	}

	/** Internal mode boundary. No slash command or backend is installed at startup. */
	async startSwarm(scheduler?: undefined, deliver?: Deliver): Promise<SwarmTeam>;
	async startSwarm(scheduler: SwarmScheduler): Promise<SwarmScheduler>;
	async startSwarm(scheduler?: SwarmScheduler, deliver?: Deliver): Promise<SwarmScheduler> {
		const runtime = this._resourceLoader.getExtensions().runtime;
		const boundary = runtime.executionBoundary, generation = boundary.generation;
		const policy = runtime.nativePermissions, primary = this.model;
		if (!primary || !policy?.mode || runtime.parentExecution || this._baseToolsOverride || !runtime.nativeTasks)
			throw Error("Swarm requires a native session and a selected model");
		const { SwarmHost, swarmLimits } = await import("./swarm/host.ts");
		const limits = swarmLimits(this._agentDir);
		const owner = scheduler ?? new (await import("./swarm/team.ts")).SwarmTeam(limits, deliver);
		boundary.assertCurrent(generation);
		if (runtime !== this._resourceLoader.getExtensions().runtime || primary !== this.model || this._operationDisposed ||
			this._swarm || !this.isIdle || this.agent.state.isStreaming || this.isCompacting || this.requiresUserInput ||
			this.isBashRunning || this._unconfirmedBashOwners.size || this._unconfirmedSwarmShell || this._workspaceSandbox?.cleanupUnconfirmed ||
			boundary.getToolSelectionMode() === "plan" || runtime.nativeTasks.hasPending() || this.getToolDefinition("swarm"))
			throw Error("Swarm requires an idle, unoccupied registration and no active Plan, Goal or managed work");
		const manager = this.sessionManager, session = manager.getSessionId();
		const host = new SwarmHost({
			scheduler: owner, primary, boundary, mode: policy.mode, directories: policy.directories, runtime: this._modelRuntime, cwd: this._cwd,
			agentDir: this._agentDir, limits, settings: this.settingsManager, extensions: () => this._extensionRunner,
			hasShellPrefix: () => !!this.settingsManager.getShellCommandPrefix(),
			observationAuthority: () => this._swarm?.interactive === owner ? runtime.nativeTasks?.shell.authoritySignal : undefined,
			observationBranch: () => manager.getLeafId(),
			verificationSession: { manager, tasks: runtime.nativeTasks.shell.tasks },
			definition: () => this.getToolDefinition("swarm"),
			assertCurrent: () => {
				if (this._swarm?.host !== host || this._operationDisposed || manager.getSessionId() !== session ||
					runtime !== this._resourceLoader.getExtensions().runtime || this.model !== primary)
					throw Error("Swarm session or model changed");
			},
			tools: () => {
				const names: string[] = [];
				for (const tool of this.agent.state.tools) {
					if (this._toolRegistry.get(tool.name) === tool && this._baseToolDefinitions.has(tool.name) &&
						this._baseToolDefinitions.get(tool.name) === this.getToolDefinition(tool.name)) names.push(tool.name);
				}
				return names;
			},
			record: (workerId, provider, model, usage) => {
				if (this._swarm?.host !== host || this._usageRecordingClosed || manager.getSessionId() !== session)
					throw Error("Swarm usage session closed");
				const entry = manager.appendSubagentUsage({ kind: "subagent", provider, model, usage }, workerId);
				if (!this._operationDisposed) {
					this._emit({ type: "entry_appended", entry });
					runtime.nativeTasks?.notifyUsage();
				}
			},
		});
		const selection = this.getActiveToolNames();
		const legacy = new Map<string, ToolDefinition>();
		for (const name of ["subagent", "subagent_tasks"]) {
			const definition = this.getToolDefinition(name);
			if (definition && selection.includes(name)) legacy.set(name, definition);
		}
		try {
			this._registerSwarmBoundary(boundary);
			this._swarm = { host, selection, legacy, unregister: policy.registerSwarm(host) };
			this._refreshToolRegistry({ activeToolNames: selection });
			if (!host.owns(this.getToolDefinition("swarm")) || !this.getActiveToolNames().includes("swarm"))
				throw Error("Swarm is excluded by the session tool selection");
			return owner;
		} catch (error) {
			if (this._swarm?.host === host) await this._closeSwarm();
			else host.revoke();
			throw error;
		}
	}

	private _pauseSwarm(): void {
		const team = this._swarm?.interactive;
		if (!team) return;
		team.wake.pause();
		team.pauseObservation();
		team.activity.pause();
	}

	async stopSwarm(): Promise<void> {
		if (!this._swarm) return;
		if (!this.isIdle || this.agent.state.isStreaming) throw Error("Wait for the current turn before stopping Swarm");
		// Drained members may have written files after the last progress reply.
		const record = this._swarm.interactive?.hasRecoveryHistory;
		if (this.swarmRecovery) this.swarmRecovery = undefined;
		const manager = this.sessionManager;
		await this._closeSwarm();
		if (record && manager === this.sessionManager && !this._operationDisposed)
			manager.appendCustomEntry("swarm-stopped-v1", {});
	}

	private _closeSwarm(): Promise<void> {
		const current = this._swarm;
		if (!current) return Promise.resolve();
		if (current.stopping) return current.stopping;
		current.host.revoke();
		return current.stopping = current.host.drain().then(() => {
			if (this._swarm !== current) return;
			current.unregister();
			if (current.interactive) this.agent.queuedUserSystemPrompt = undefined;
			this._swarm = undefined;
			if (this._operationDisposed) {
				// Do not rebuild prompts or reactivate delegation during teardown. Replace
				// both the live tools and the Agent's cached provider projection.
				const definition = current.host.definition;
				if (this.getToolDefinition(definition.name) === definition) {
					const wrapper = this._toolRegistry.get(definition.name);
					this._toolDefinitions.delete(definition.name);
					this._toolRegistry.delete(definition.name);
					const remaining: AgentTool[] = [];
					for (const tool of this.agent.state.tools) if (tool !== wrapper) remaining.push(tool);
					this.agent.state.tools = remaining;
				}
				return;
			}
			const restore: string[] = [];
			for (const name of current.selection) {
				if (name === "swarm") continue;
				if ((name === "subagent" || name === "subagent_tasks") &&
					(!current.legacy.has(name) || current.legacy.get(name) !== this.getToolDefinition(name))) continue;
				restore.push(name);
			}
			this._refreshToolRegistry({ activeToolNames: restore });
		});
	}

	isSwarmControl(name: string): boolean {
		return this._swarm?.host.owns(this.getToolDefinition(name)) === true &&
			this.getToolRenderers(name) === this.getToolDefinition(name);
	}

	swarmReceipt(message: import("@super-pi/ai").ToolResultMessage): string | undefined {
		if (this._swarm && this.isSwarmControl(message.toolName)) return this._swarm.host.receipt(message);
	}

	private _archivedControlOwner(message: import("@super-pi/ai").ToolResultMessage) {
		if (!this._swarm || !this.isSwarmControl(message.toolName)) return;
		return this._swarm.host.archiveReceipt(message);
	}

	/** Names of tools currently set on the agent. */
	getActiveToolNames(): string[] {
		const names: string[] = [];
		for (const tool of this.agent.state.tools) names.push(tool.name);
		return names;
	}

	/** Whether this session owns the explicitly enabled presentation boundary. */
	get toolResultPresentationEnabled(): boolean {
		return this._toolResultPresentation !== undefined;
	}

	/** User-owned idle-session operation; no settings file is written. */
	configureToolResultBudget(options: ToolResultPresentationOptions | undefined): void {
		if (this.isStreaming || this.agent.state.isStreaming || this.isCompacting || this.agent.state.pendingToolCalls.size !== 0) throw new Error("Wait until the current turn settles before changing the tool-result budget.");
		const next = createToolResultPresentationOwner(options, this.sessionManager.getSessionId());
		this._clearEvidenceBranch();
		this._toolResultPresentation?.dispose();
		this._toolResultPresentation = next;
		this._clearToolBudgetProjectedSources();
		this._toolBudgetProjectionPending = next?.getEvidenceBudgetTokens() !== undefined;
		this._toolBudgetCanonicalRediscoveryBlocked = this._toolBudgetProjectionPending;
		this._toolBudgetLastRequest = "not-observed";
		this._toolBudgetSessionOverride = true;
		this._toolBudgetGeneration++;
		this._toolResultUiDispatchMessage = undefined;
		this._toolResultUiDispatchSourceContent = undefined;
		this._toolResultUiCanonicalMessages?.clear();
		this._toolResultUiCanonicalMessages = undefined;
		this._toolResultUiCanonicalIndexActive = false;
		this._toolResultUiCanonicalMessagesSource = undefined;
		this._toolResultUiCanonicalMessagesLength = 0;
		this._toolResultUiCanonicalMessagesTail = undefined;
		this._toolResultUiCanonicalMessagesOverflowed = false;
		this._emit({ type: "tool_result_budget_changed" });
	}
	/** Primitive revision for once-per-explicit-change UI rediscovery. */
	get toolResultBudgetGeneration(): number { return this._toolBudgetGeneration; }

	/** Primitive request boundary; normal assistant starts do not allocate a status snapshot. */
	get toolResultBudgetRediscoveryState(): "waiting" | "ready" | "none" {
		return this._toolBudgetProjectionPending ? "waiting" : this._toolBudgetProjectedSources ? "ready" : "none";
	}

	/** Called by the existing provider dispatch observer, never by conversion. */
	recordToolResultBudgetDispatch(): void {
		this._toolBudgetProjectionPending = false;
	}

	/** A payload hook cannot prove source identity; failures must permit recapture. */
	discardPendingToolResultBudgetSources(): void {
		this._codemode.discardVisibleReads();
		if (!this._toolBudgetProjectionPending) return;
		this._clearToolBudgetProjectedSources();
		this._toolBudgetCanonicalRediscoveryBlocked = true;
	}

	private _clearToolBudgetProjectedSources(): void {
		this._toolBudgetProjectedSources = undefined;
		if (this._toolBudgetProjectedIds) this._toolBudgetProjectedIds.length = 0;
		this._toolBudgetProjectedIds = undefined;
	}

	/** Snapshot only on an explicit settings/status action; no history or token scan. */
	getToolResultBudgetStatus(): ToolResultBudgetStatus {
		const owner = this._toolResultPresentation, budgetTokens = owner?.getEvidenceBudgetTokens();
		return { state: !owner ? "disabled" : budgetTokens === undefined ? "enabled-unconfigured" : this._toolBudgetLastRequest === "blocked" ? "budget-too-small" : "enabled",
			budgetTokens, lastRequest: this._toolBudgetLastRequest, scope: this._toolBudgetSessionOverride ? "session-override" : "startup-configuration",
			imageAndBillingEstimate: "unavailable", retainedRecords: owner?.counters.projectionRecordEntries ?? 0,
			retainedCodeUnits: owner?.counters.retainedProjectionCodeUnits ?? 0 };
	}

	/** SDK final-request conversion uses the current owner after an explicit change. */
	projectToolResultMessagesForModel(messages: Message[], imagePolicy?: (message: Message) => Message,
		systemPrompt?: string, tools?: readonly AgentTool<any>[], contextWindow?: number, maxOutputTokens?: number, requestPlanning = false, toolCalling = true, minimumOutputTokens?: number, policySummary = false): Message[] {
		const owner = this._toolResultPresentation;
		if (!owner) {
			if (this._toolBudgetPayloadPreviewDepth === 0) this._codemode.recordProjection(messages);
			return messages;
		}
		if (this._toolBudgetPayloadPreviewDepth !== 0) {
			// A compaction preview constructs canonical history, not a new regular answer.
			// Keep its configured result projection; the native compactor owns admission.
			if (this.isCompacting && !policySummary) return owner.projectMessagesForModel(messages, imagePolicy);
			return owner.projectMessagesForModel(messages, imagePolicy, systemPrompt, tools, contextWindow, maxOutputTokens, requestPlanning, undefined, undefined, toolCalling, minimumOutputTokens);
		}
		this.discardPendingToolResultBudgetSources();
		const sources = this._toolBudgetProjectionPending ? this._captureBudgetProjectionSources() : undefined;
		try {
			const projected = owner.projectMessagesForModel(messages, imagePolicy, systemPrompt, tools, contextWindow, maxOutputTokens, requestPlanning, sources, this._codemode, toolCalling, minimumOutputTokens);
			this._codemode.recordProjection(projected, owner.getEvidenceBudgetTokens() !== undefined);
			this._toolBudgetLastRequest = owner.getEvidenceBudgetTokens() === undefined ? "not-observed" : "applied";
			if (sources) {
				// Request preparation is the existing cold history boundary. Do not
				// activate/rebuild the canonical index at assistant response delivery.
				if (sources.size !== 0) this._synchronizeToolResultUiCanonicalIndex();
				const ids: string[] = [];
				for (const source of sources.values()) if (source) ids.push(source.toolCallId);
				this._toolBudgetProjectedIds = ids;
				this._toolBudgetProjectedSources = new WeakMap(sources);
				this._toolBudgetCanonicalRediscoveryBlocked = false;
			}
			return projected;
		} catch (error) {
			this._toolBudgetLastRequest = error instanceof ToolResultContinuationError && error.code === "budget-too-small" ? "blocked" : "preparation-failed";
			throw error;
		} finally { sources?.clear(); }
	}

	/** Explicit-change scratch only; the projection owner populates at most 128
	 * identities during its existing scan of the actual transformed request. */
	private _captureBudgetProjectionSources(): Map<object, ToolResultProjectedUiSource | null> {
		this._toolBudgetSourceCapturePasses++;
		return new Map<object, ToolResultProjectedUiSource | null>();
	}

	private _recordToolResultUiCanonicalMessage(message: AgentMessage): void {
		if (message.role !== "toolResult") return;
		const canonicalMessages = this._toolResultUiCanonicalMessages ??= new Map();
		if (canonicalMessages.has(message.toolCallId)) {
			canonicalMessages.set(message.toolCallId, null);
			return;
		}
		if (canonicalMessages.size >= MAX_TOOL_RESULT_UI_CANONICAL_INDEX_ENTRIES) {
			this._toolResultUiCanonicalMessagesOverflowed = true;
			return;
		}
		canonicalMessages.set(message.toolCallId, message);
	}

	private _rebuildToolResultUiCanonicalIndex(): void {
		if (!this._toolResultPresentation) return;
		if (!this._toolResultUiCanonicalIndexActive) {
			this._toolResultUiCanonicalIndexInactiveRebuildSkips++;
			return;
		}
		const messages = this.agent.state.messages;
		const canonicalMessages = this._toolResultUiCanonicalMessages ??= new Map();
		canonicalMessages.clear();
		this._toolResultUiCanonicalMessagesOverflowed = false;
		this._toolResultUiLiveCanonicalIndexRebuilds++;
		for (let index = 0; index < messages.length; index++) {
			this._toolResultUiLiveCanonicalIndexBuildProbes++;
			this._recordToolResultUiCanonicalMessage(messages[index]!);
		}
		this._toolResultUiCanonicalMessagesSource = messages;
		this._toolResultUiCanonicalMessagesLength = messages.length;
		this._toolResultUiCanonicalMessagesTail = messages.at(-1);
	}

	private _ensureToolResultUiCanonicalIndexActive(): void {
		if (!this._toolResultPresentation || this._toolResultUiCanonicalIndexActive) return;
		this._toolResultUiCanonicalIndexActive = true;
		this._toolResultUiCanonicalIndexActivationCount++;
		this._rebuildToolResultUiCanonicalIndex();
	}

	private _synchronizeToolResultUiCanonicalIndex(): void {
		if (!this._toolResultUiCanonicalIndexActive) {
			this._ensureToolResultUiCanonicalIndexActive();
			return;
		}
		const messages = this.agent.state.messages;
		const indexedLength = this._toolResultUiCanonicalMessagesLength;
		if (
			this._toolResultUiCanonicalMessagesSource !== messages ||
			indexedLength > messages.length ||
			(indexedLength > 0 && messages[indexedLength - 1] !== this._toolResultUiCanonicalMessagesTail)
		) {
			this._rebuildToolResultUiCanonicalIndex();
			return;
		}
		for (let index = indexedLength; index < messages.length; index++) {
			this._toolResultUiLiveCanonicalIndexAppendProbes++;
			this._recordToolResultUiCanonicalMessage(messages[index]!);
		}
		this._toolResultUiCanonicalMessagesLength = messages.length;
		this._toolResultUiCanonicalMessagesTail = messages.at(-1);
	}

	/** Classify the synchronous pre-extension source for the current internal UI event. */
	getToolResultPresentationSourceStatusForUi(
		message: Extract<AgentMessage, { role: "toolResult" }>,
		sourceContent: readonly unknown[],
	): "current" | "ambiguous" | "stale" {
		if (this._toolResultUiDispatchMessage !== message || this._toolResultUiDispatchSourceContent !== sourceContent) {
			return "stale";
		}
		this._synchronizeToolResultUiCanonicalIndex();
		this._toolResultUiLiveCanonicalLookupProbes++;
		if (this._toolResultUiCanonicalMessagesOverflowed) return "ambiguous";
		const canonical = this._toolResultUiCanonicalMessages?.get(message.toolCallId);
		if (canonical === message) return "current";
		return canonical === null ? "ambiguous" : "stale";
	}

	/** Backward-compatible boolean form for existing internal callers. */
	isCurrentToolResultPresentationSourceForUi(
		message: Extract<AgentMessage, { role: "toolResult" }>,
		sourceContent: readonly unknown[],
	): boolean {
		return this.getToolResultPresentationSourceStatusForUi(message, sourceContent) === "current";
	}

	/**
	 * Recreate the internal UI sidecar only for an exact canonical ToolResult on
	 * the active branch. Provider/context clones are deliberately rejected.
	 */
	getToolResultPresentationForUi(
		message: Extract<AgentMessage, { role: "toolResult" }>,
	): ToolResultPresentation | undefined {
		const owner = this._toolResultPresentation;
		if (!owner) return undefined;
		let canonical = false;
		for (let index = 0; index < this.agent.state.messages.length; index++) {
			this._toolResultUiCanonicalLookupProbes++;
			const candidate = this.agent.state.messages[index];
			if (candidate?.role !== "toolResult" || candidate.toolCallId !== message.toolCallId) continue;
			if (candidate !== message || canonical) return undefined;
			canonical = true;
		}
		if (!canonical) return undefined;
		const presentation = owner.create(message.content, message.toolCallId, undefined, message.toolName);
		if (!presentation) return undefined;
		try {
			return presentation;
		} finally {
			owner.release();
		}
	}

	/**
	 * Populate a caller-owned, bounded map from canonical active-branch messages.
	 * The reverse scan evaluates V1 messages without retaining sidecars, keeps a
	 * bounded set of V2 candidates, then rejects ambiguous ids in one forward pass.
	 */
	collectRecentToolResultPresentationsForUi(
		target: Map<Extract<AgentMessage, { role: "toolResult" }>, ToolResultPresentation>,
		limit: number,
		projectedOnly = false,
	): void {
		target.clear();
		const projectedSources = projectedOnly ? this._toolBudgetProjectedSources : undefined;
		const projectedIds = projectedOnly ? this._toolBudgetProjectedIds : undefined;
		this._toolResultUiHistoryMessagesVisited = 0;
		this._toolResultUiPresentationCandidatesEvaluated = 0;
		this._toolResultUiActualV2Discoveries = 0;
		this._toolResultUiCanonicalLookupProbes = 0;
		this._toolResultUiSourceScans = 0;
		const owner = this._toolResultPresentation;
		const boundedLimit = Number.isSafeInteger(limit) ? Math.min(limit, MAX_TOOL_RESULT_UI_DISCOVERIES) : 0;
		if (projectedOnly) {
			try {
				if (!owner || boundedLimit <= 0 || !projectedSources || !projectedIds?.length) return;
				const messages = this.agent.state.messages;
				const indexedLength = this._toolResultUiCanonicalMessagesLength;
				// Fail closed on replacement or an unbounded append. The response may
				// append its one assistant message; it cannot alter tool identities.
				if (this._toolResultUiCanonicalMessagesSource !== messages || this._toolResultUiCanonicalMessagesOverflowed ||
					indexedLength > messages.length || messages.length - indexedLength > 1 ||
					(indexedLength > 0 && messages[indexedLength - 1] !== this._toolResultUiCanonicalMessagesTail) ||
					(messages.length > indexedLength && messages[indexedLength]?.role !== "assistant")) return;
				for (const toolCallId of projectedIds) {
					if (target.size >= boundedLimit) break;
					this._toolResultUiCanonicalLookupProbes++;
					const candidate = this._toolResultUiCanonicalMessages?.get(toolCallId);
					if (!candidate) continue;
					const source = projectedSources.get(candidate.content);
					if (source?.toolCallId !== toolCallId) continue;
					this._toolResultUiPresentationCandidatesEvaluated++;
					this._toolResultUiSourceScans++;
					const presentation = owner.create(candidate.content, toolCallId, source, candidate.toolName);
					try {
						if (presentation?.version === 2) {
							owner.touchExactResidentProjectionRecord(candidate.content, toolCallId);
							target.set(candidate, presentation);
						}
					} finally { owner.release(); }
				}
				this._toolResultUiActualV2Discoveries = target.size;
			} finally { this._clearToolBudgetProjectedSources(); }
			return;
		}
		if (!owner || boundedLimit <= 0 || this._toolBudgetCanonicalRediscoveryBlocked) return;
		this._synchronizeToolResultUiCanonicalIndex();
		const messages = this.agent.state.messages;
		// Keep one bounded backup candidate per possible ambiguous output slot.
		// The shared owner is the sole V1/V2 authority; candidate inspection must
		// remain transient so rejected history cannot perturb shared resident order.
		const candidateLimit = Math.min(boundedLimit * 2, MAX_TOOL_RESULT_UI_REBUILD_CANDIDATES);
		const candidatesByToolCallId = new Map<string, Extract<AgentMessage, { role: "toolResult" }>>();
		for (let index = messages.length - 1; index >= 0 && candidatesByToolCallId.size < candidateLimit; index--) {
			this._toolResultUiHistoryMessagesVisited++;
			const candidate = messages[index];
			if (candidate?.role !== "toolResult") continue;
			if (candidatesByToolCallId.has(candidate.toolCallId)) continue;
			this._toolResultUiPresentationCandidatesEvaluated++;
			this._toolResultUiSourceScans++;
			if (owner.inspectToolResultPresentationForUiCandidate(candidate.content, candidate.toolCallId) !== "v2") continue;
			candidatesByToolCallId.set(candidate.toolCallId, candidate);
		}
		const candidateOccurrences = new Map<string, number>();
		for (const toolCallId of candidatesByToolCallId.keys()) candidateOccurrences.set(toolCallId, 0);
		for (let index = 0; index < messages.length; index++) {
			this._toolResultUiCanonicalLookupProbes++;
			const candidate = messages[index];
			if (candidate?.role !== "toolResult") continue;
			const occurrences = candidateOccurrences.get(candidate.toolCallId);
			if (occurrences !== undefined) candidateOccurrences.set(candidate.toolCallId, occurrences + 1);
		}
		const selectedCandidates: Array<Extract<AgentMessage, { role: "toolResult" }>> = [];
		for (const [toolCallId, candidate] of candidatesByToolCallId) {
			if (selectedCandidates.length >= boundedLimit) break;
			if (candidateOccurrences.get(toolCallId) !== 1) continue;
			selectedCandidates.push(candidate);
		}
		// Re-admit and touch oldest to newest so selected records follow unrelated
		// residents at the eviction tail without clearing the shared owner.
		for (let index = selectedCandidates.length - 1; index >= 0; index--) {
			const candidate = selectedCandidates[index]!;
			this._toolResultUiSourceScans++;
			const presentation = owner.create(candidate.content, candidate.toolCallId, undefined, candidate.toolName);
			if (!presentation) continue;
			try {
				if (presentation.version === 2) {
					owner.touchExactResidentProjectionRecord(candidate.content, candidate.toolCallId);
					target.set(candidate, presentation);
				}
			} finally {
				owner.release();
			}
		}
		this._toolResultUiActualV2Discoveries = target.size;
	}

	/** Low-frequency deterministic probes for UI rebuild tests and benchmarks. */
	getToolResultPresentationUiRebuildCounts(): {
		historyMessagesVisited: number;
		presentationCandidatesEvaluated: number;
		actualV2Discoveries: number;
		canonicalLookupProbes: number;
		sourceScans: number;
		liveCanonicalIndexBuildProbes: number;
		liveCanonicalIndexAppendProbes: number;
		liveCanonicalLookupProbes: number;
		liveCanonicalIndexRebuilds: number;
		liveCanonicalIndexEntries: number;
		liveCanonicalIndexOverflowed: boolean;
		canonicalIndexActive: boolean;
		canonicalIndexActivationCount: number;
		canonicalIndexInactiveRebuildSkips: number;
	} {
		return {
			historyMessagesVisited: this._toolResultUiHistoryMessagesVisited,
			presentationCandidatesEvaluated: this._toolResultUiPresentationCandidatesEvaluated,
			actualV2Discoveries: this._toolResultUiActualV2Discoveries,
			canonicalLookupProbes: this._toolResultUiCanonicalLookupProbes,
			sourceScans: this._toolResultUiSourceScans,
			liveCanonicalIndexBuildProbes: this._toolResultUiLiveCanonicalIndexBuildProbes,
			liveCanonicalIndexAppendProbes: this._toolResultUiLiveCanonicalIndexAppendProbes,
			liveCanonicalLookupProbes: this._toolResultUiLiveCanonicalLookupProbes,
			liveCanonicalIndexRebuilds: this._toolResultUiLiveCanonicalIndexRebuilds,
			liveCanonicalIndexEntries: this._toolResultUiCanonicalMessages?.size ?? 0,
			liveCanonicalIndexOverflowed: this._toolResultUiCanonicalMessagesOverflowed,
			canonicalIndexActive: this._toolResultUiCanonicalIndexActive,
			canonicalIndexActivationCount: this._toolResultUiCanonicalIndexActivationCount,
			canonicalIndexInactiveRebuildSkips: this._toolResultUiCanonicalIndexInactiveRebuildSkips,
		};
	}

	/** Read one bounded continuation chunk from the current active session branch. */
	readToolResultContinuation(cursor: string, budgetTokens?: number): ToolResultContinuationChunkV1 {
		const owner = this._toolResultPresentation;
		if (!owner) {
			throw new ToolResultContinuationError(
				"stale-cursor",
				"Tool-result continuation is unavailable for this session.",
			);
		}
		return owner.readContinuation(cursor, this.agent.state.messages, budgetTokens);
	}

	/** Resolve a bounded-presentation artifact handle against the current active session branch. */
	readToolResultArtifact(id: string): ToolResultArtifactReadV1 {
		const owner = this._toolResultPresentation;
		if (!owner) {
			throw new ToolResultArtifactError(
				"stale-artifact",
				"Tool-result artifacts are unavailable for this session.",
			);
		}
		return owner.readArtifact(id, this.agent.state.messages);
	}

	private isPowerShellAvailable(): boolean {
		if (this._resourceLoader.getExtensions().runtime.parentExecution) return this._baseToolDefinitions.has("powershell");
		return process.platform === "win32" && (this._workspaceSandbox !== undefined
			|| this.settingsManager.getPowerShellStatus()?.available !== false && this._powerShellToolState.disabledReason === undefined);
	}

	/** Get configured tool schemas, descriptions, availability and source metadata. */
	getAllTools(): ToolInfo[] {
		const powerShellAvailable = this.isPowerShellAvailable();
		const tools: ToolInfo[] = [];
		for (const { definition, sourceInfo } of this._toolDefinitions.values()) {
			if (this._swarm && (definition.name === "subagent" || definition.name === "subagent_tasks")) continue;
			tools.push({
				name: definition.name,
				available: definition.name !== "powershell" || powerShellAvailable,
				mcpServer: definition.mcpServer,
				directControl: DIRECT_CONTROL_NAMES.has(definition.name) || !nestedAllowed(definition),
				description: definition.description,
				parameters: definition.parameters,
				outputSchema: definition.outputSchema,
				supportsManagedBackground: definition.supportsManagedBackground,
				promptGuidelines: definition.promptGuidelines,
				reachesTools: definition.reachesTools,
				sourceInfo,
			});
		}
		return tools;
	}

	/** Synchronous, uncached view of the existing definition, activation and availability owners. */
	getToolCatalog(): ToolCatalogSnapshot {
		return { tools: this.getAllTools(), activeTools: this.getActiveToolNames(),
			selectionMode: this._swarm ? "swarm" : this._resourceLoader.getExtensions().runtime.executionBoundary.getToolSelectionMode() };
	}

	/** Explicit user recovery; revocation never creates an allow rule. */
	getPermissionRefusals(): readonly PermissionRefusal[] {
		return this._resourceLoader.getExtensions().runtime.nativePermissions?.listRefusals(this._extensionRunner.createContext()) ?? [];
	}

	/** The project-shared rule file (`/permissions rules`); undefined without native permissions. */
	getProjectPermissionRules() {
		return this._resourceLoader.getExtensions().runtime.nativePermissions?.describeProjectRules();
	}

	revokePermissionRefusal(key: string): boolean {
		return this._resourceLoader.getExtensions().runtime.nativePermissions?.revokeRefusal(this._extensionRunner.createContext(), key) ?? false;
	}

	/** host-auto (`/permissions auto`): recent Auto review denials, oldest first. */
	getAutoReviewDenials(): readonly AutoReviewDenial[] {
		return this._resourceLoader.getExtensions().runtime.nativePermissions?.listAutoDenials(this._extensionRunner.createContext()) ?? [];
	}

	/** One more review of this exact request, with the reviewer told the user allowed it; not an approval by itself. */
	allowAutoReviewRetry(key: string): boolean {
		return this._resourceLoader.getExtensions().runtime.nativePermissions?.allowAutoRetry(this._extensionRunner.createContext(), key) ?? false;
	}

	/** Bind the summary capability to this attempt. Do not expose an unscoped
	 * dispatch function or keep a preview, auth object or branch alive after it. */
	private async _emitBeforeCompact(event: SessionBeforeCompactEvent): Promise<SessionBeforeCompactResult | undefined> {
		const leaf = this.sessionManager.getLeafId();
		const model = this.model!;
		const assertSource = this._createSummarizationGuard(model, event.signal);
		let active = true;
		event.summarize = async request => {
			const { auth, originalPrefix, instruction, reserveTokens } = request;
			const target = auth.model;
			const generation = this._modelRuntime.getCredentialGeneration(target.provider);
			const imageRevision = this.settingsManager.getImagePolicyRevision();
			const assertCurrent = () => {
				if (!active || this.sessionManager.getLeafId() !== leaf || this.settingsManager.getImagePolicyRevision() !== imageRevision ||
					this._modelRuntime.getCredentialGeneration(target.provider) !== generation)
					throw new Error("Compaction summary belongs to a previous branch or provider configuration");
				assertSource();
			};
			assertCurrent();
			if (originalPrefix && (!event.auth || target !== event.auth.model || auth.apiKey !== event.auth.apiKey ||
				auth.headers !== event.auth.headers || auth.env !== event.auth.env))
				throw new Error("Original prefix requires the active request authentication");
			const cacheRetention = originalPrefix ? resolveCacheRetention(undefined, auth.env) : "none";
			const preparation = { ...event.preparation, settings: { ...event.preparation.settings, reserveTokens } };
			const retry = this.settingsManager.getRetrySettings();
			const callbacks = this._summarizationRetryCallbacks({ source: "compaction", reason: event.reason });
			return this.withSupplementalSummary(event.signal, async (stream, signal) => {
				if (!originalPrefix) {
					preparation.messagesToSummarize = await this._projectPolicyInput(preparation.messagesToSummarize, target, signal, assertCurrent);
					if (preparation.turnPrefixMessages.length)
						preparation.turnPrefixMessages = await this._projectPolicyInput(preparation.turnPrefixMessages, target, signal, assertCurrent);
					return compact(preparation, target, auth.apiKey, auth.headers, instruction, signal, this.thinkingLevel,
						stream, auth.env, retry, callbacks, this.sessionId);
				}
				const systemPrompt = this.systemPrompt;
				const tools = this.agent.state.modelTools ?? this.agent.state.tools;
				const messages = await this._projectPolicyInput(originalPrefix, target, signal, assertCurrent, systemPrompt, tools);
				if (!messages.length) throw new Error("No visible messages in original compaction prefix");
				messages.push({ role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now() });
				const response = await completeSummarization(target, { systemPrompt, tools, messages }, {
					apiKey: auth.apiKey, headers: auth.headers, env: auth.env, sessionId: this.sessionId,
					signal, cacheRetention,
					maxTokens: Math.min(Math.floor(0.8 * reserveTokens), target.maxTokens > 0 ? target.maxTokens : Infinity),
					reasoning: target.reasoning && this.thinkingLevel !== "off" ? standardReasoning(this.thinkingLevel) : undefined,
				}, stream, retry, callbacks);
				assertCurrent();
				const failure = getSummarizationFailure(response, "Original prefix summarization");
				if (failure) throw new Error(failure);
				const files = computeFileLists(preparation.fileOps);
				return { summary: contentText(response.content) + formatFileOperations(files.readFiles, files.modifiedFiles),
					firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore,
					usage: response.usage, retainedTail: preparation.retainedTail, details: files };
			}, { cacheRetention, assertCurrent });
		};
		try { return await this._extensionRunner.emit(event) as SessionBeforeCompactResult | undefined; }
		finally { active = false; event.summarize = undefined; }
	}

	private async _projectPolicyInput(source: AgentMessage[], target: Model<any>, signal: AbortSignal,
		assertCurrent: () => void, prompt?: string, tools?: AgentTool<any>[]): Promise<Message[]> {
		if (!this._projectSummaryInput) throw new Error("Summary projection is unavailable");
		const view: AgentMessage[] = [];
		for (const message of source) {
			const input = message.role === "user" ? (message as AttachmentMessage).imageSubmission?.inputProjection : undefined;
			if (input && message.role === "user") {
				const content: InputContent[] = [{ type: "text", text: input.text }];
				if (input.images) for (const image of input.images) content.push(image);
				else if (Array.isArray(message.content)) for (const part of message.content) if (part.type === "image") content.push(part);
				view.push({ role: "user", content, timestamp: message.timestamp });
			} else view.push(compactAudioMessage(message));
		}
		const messages = await this._extensionRunner.emitContext(view, true, {
			purpose: "supplemental-summary", model: target, signal, assertCurrent,
		});
		assertCurrent();
		const images = new RequestImageBudget();
		try {
			if (tools && supportsRequestImageBudgetApi(target.api) && target.input.includes("image") && !this.settingsManager.getBlockImages())
				await images.prepare(messages as Message[], this.settingsManager.getRequestImageSettings(), this.settingsManager.getImageAutoResize(), signal);
			assertCurrent();
			this._toolBudgetPayloadPreviewDepth++;
			let projected: Message[];
			try { projected = this._projectSummaryInput(messages, target, images, prompt, tools); }
			finally { this._toolBudgetPayloadPreviewDepth--; }
			// Apply media and private reasoning rules even to content introduced by hooks.
			for (let i = 0; i < projected.length; i++) {
				const message = projected[i];
				if (!tools && message.role === "assistant")
					projected[i] = { ...message, content: message.content.filter(part => part.type !== "thinking") };
				else if (message.role === "user" || message.role === "toolResult")
					projected[i] = compactAudioMessage(message);
			}
			return projected;
		} finally { images.clear(); }
	}

	async withSupplementalSummary<T>(signal: AbortSignal, callback: (stream: StreamFn, signal: AbortSignal) => Promise<T>,
		policy?: { cacheRetention: "short" | "long" | "none"; assertCurrent(): void }): Promise<T> {
		const model = this.model;
		if (!model) throw new Error("Supplemental summary requires an active model");
		const runtime = this._resourceLoader.getExtensions().runtime;
		const boundary = runtime.executionBoundary;
		const generation = boundary.beginPreparation();
		const runner = this._extensionRunner, sessionId = this.sessionId;
		const codex = runtime.codexDispatch, codexGeneration = codex.owner.generation;
		const customStream = this._getSupplementalSummaryCustomStream?.();
		try {
			const scope = new SupplementalSummaryScope({ runtime: this._modelRuntime, settings: this.settingsManager,
				runner, codex, codexGeneration, sessionId, customStream, cacheRetention: policy?.cacheRetention,
				assertCurrent: () => {
					policy?.assertCurrent();
					this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
					if (this._getSupplementalSummaryCustomStream?.() !== customStream) {
						throw new Error("Supplemental summary belongs to a previous dispatch generation");
					}
				},
			}, AbortSignal.any([signal, boundary.signal]));
			return await scope.run(callback);
		} finally { boundary.endPreparation(); }
	}

	/** A possible checkpoint only. The final account and headers decide whether it can be used. */
	getRemoteCheckpointId(model: Model<any>): string | undefined {
		const runtime = this._resourceLoader.getExtensions().runtime;
		if (!runtime.openAIResponsesDispatch || !(model.api === "openai-codex-responses"
			? this._modelRuntime.usesBuiltinOpenAICodex?.(model)
			: model.api === "openai-responses" && this._modelRuntime.usesBuiltinOpenAIResponses?.(model))) return undefined;
		return runtime.openAIResponsesOwner?.remoteCheckpointId?.(this.sessionId, model);
	}

	async buildProviderRequestPayload(
		input: ProviderRequestPayloadInput,
	): Promise<Record<string, unknown> | undefined> {
		const model = this.model;
		const builder = this._providerRequestPayloadBuilder;
		if (!model || !builder) return undefined;
		const auth = input.auth;
		if (auth && (auth.model.provider !== model.provider || auth.model.id !== model.id || auth.model.api !== model.api)) {
			throw new Error("Provider request preview auth snapshot does not match the active model.");
		}
		const runner = this._extensionRunner;
		const sessionId = this.sessionManager.getSessionId();
		const generation = this._resourceLoader.getExtensions().runtime.executionBoundary.generation;
		this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
		const hasContext = runner.hasHandlers("context");
		const deferContext = hasContext && !!auth && !!this.getRemoteCheckpointId(model);
		const messages = hasContext && !deferContext
			? await runner.emitContext(input.messages, true)
			: input.messages;
		this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
		let prepared = auth;
		let history: import("@super-pi/ai").ResponsesHistory | undefined;
		if (auth && (model.api === "openai-codex-responses" || model.api === "openai-responses")) {
			const headers = mergeProviderAttributionHeaders(auth.model, this.settingsManager, sessionId, auth.headers) ?? {};
			const finalHeaders = runner.hasHandlers("before_provider_headers") ? await runner.emitBeforeProviderHeaders(headers) : headers;
			this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
			prepared = !!auth.headers && Object.isFrozen(auth) && Object.isFrozen(auth.headers) &&
				Object.keys(finalHeaders).length === Object.keys(auth.headers).length &&
				Object.keys(finalHeaders).every(key => auth.headers![key] === finalHeaders[key])
				? auth : Object.freeze({ ...auth, headers: Object.freeze({ ...finalHeaders }) });
			const runtime = this._resourceLoader.getExtensions().runtime;
			if (runtime.openAIResponsesDispatch && (model.api === "openai-codex-responses"
				? this._modelRuntime.usesBuiltinOpenAICodex?.(model) : this._modelRuntime.usesBuiltinOpenAIResponses?.(model))) {
				history = runtime.openAIResponsesOwner?.selectHistory?.(sessionId, prepared);
			}
			input.onPrepared?.(prepared);
		}
		let selected = history ? selectResponsesSuffix(this.sessionManager, messages, history) : messages;
		if (deferContext) {
			const leafId = this.sessionManager.getLeafId();
			selected = await runner.emitContext(selected, true);
			this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
			if (history) assertResponsesSuffix(this.sessionManager, selected, history, leafId);
		}
		let payload: Record<string, unknown> | undefined;
		// Only this synchronous builder is a preview conversion. Keep the flag out
		// of awaited context/payload hooks so another request cannot inherit it.
		this._toolBudgetPayloadPreviewDepth++;
		try {
			payload = builder({
				model: prepared?.model ?? model,
				systemPrompt: input.systemPrompt,
				messages: selected,
				history,
				tools: this.agent.state.modelTools ?? this.agent.state.tools,
				thinkingLevel: this.thinkingLevel,
				sessionId,
			});
		} finally { this._toolBudgetPayloadPreviewDepth--; }
		if (!payload) return undefined;
		const finalPayload = runner.hasHandlers("before_provider_request")
			? await runner.emitBeforeProviderRequest(payload, true, prepared) : payload;
		this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
		if (!finalPayload || typeof finalPayload !== "object" || Array.isArray(finalPayload)) return undefined;
		if (prepared && input.onPrepared) this._preparedPreviews.set(finalPayload, prepared);
		return finalPayload as Record<string, unknown>;
	}

	private _assertProviderPreviewCurrent(model: Model<any>, runner: ExtensionRunner, sessionId: string, generation: number): void {
		runner.assertExecutionCurrent();
		if (this._operationDisposed || this.model !== model || this._extensionRunner !== runner || this.sessionManager.getSessionId() !== sessionId) {
			throw new Error("Provider request preview belongs to a stale model or session.");
		}
		this._resourceLoader.getExtensions().runtime.executionBoundary.assertCurrent(generation);
	}

	async compactProviderRequestPayload(
		input: ProviderRequestCompactionInput,
	): Promise<ProviderRequestCompactionResult | undefined> {
		const model = this.model;
		const compactor = this._providerRequestCompactor;
		if (!model || !compactor) return undefined;
		if (!getModelCapabilities(model).remoteCompaction) return undefined;
		const runner = this._extensionRunner;
		const sessionId = this.sessionManager.getSessionId();
		const runtime = this._resourceLoader.getExtensions().runtime;
		const generation = runtime.executionBoundary.generation;
		const codexDispatch = runtime.codexDispatch;
		const codexGeneration = codexDispatch.owner.generation;
		const builtinCodex = this._modelRuntime.usesBuiltinOpenAICodex?.(model) === true;
		this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
		const preview = this._preparedPreviews.get(input.regularPayload);
		this._preparedPreviews.delete(input.regularPayload);
		if (preview && (preview !== input.auth || preview.model.provider !== model.provider || preview.model.id !== model.id || preview.model.api !== model.api))
			throw new Error("Provider-native compaction preview belongs to another request");
		const auth = preview ?? input.auth ?? (await this._getRequiredRequestAuth(model));
		this._assertProviderPreviewCurrent(model, runner, sessionId, generation);
		if (builtinCodex && codexGeneration !== codexDispatch.owner.generation) throw new Error("Codex compaction belongs to a previous transport generation");
		if (auth.model.provider !== model.provider || auth.model.id !== model.id) {
			throw new Error("Provider-native compaction auth snapshot does not match the active model.");
		}
		if (!auth.apiKey) throw new Error(`Provider-native compaction requires an API key for ${model.provider}.`);
		return compactor({
			headersPrepared: !!preview,
			codexDispatch, codexGeneration, builtinCodex,
			model: auth.model,
			apiKey: auth.apiKey,
			headers: auth.headers ? { ...auth.headers } : undefined,
			env: auth.env ? { ...auth.env } : undefined,
			sessionId: this.sessionManager.getSessionId(),
			regularPayload: input.regularPayload,
			signal: input.signal,
			shapeDiagnostics: input.shapeDiagnostics,
		});
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/** Resolves display only, without changing executable definitions or active tools. */
	getToolRenderers(name: string): ToolRenderers | undefined {
		return this._extensionRunner.resolveToolRenderers(name, this.getToolDefinition(name));
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Active definitions use exact-name order so discovery order cannot churn provider prefixes.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		if (this._operationDisposed) return;
		const swarm = this._swarm;
		if (swarm) swarm.selection = toolNames.slice();
		let powerShellWasActive = false;
		for (const tool of this.agent.state.tools) {
			if (tool.name !== "powershell") continue;
			powerShellWasActive = true;
			break;
		}
		if (
			process.platform === "win32" &&
			this._toolRuntimeInitialized &&
			!powerShellWasActive &&
			this._toolRegistry.has("powershell") &&
			toolNames.includes("powershell")
		) {
			persistPowerShellPending(this.settingsManager);
			this._powerShellToolState.enable();
		}
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const name of toolNames) {
			if (swarm && (name === "subagent" || name === "subagent_tasks" || name === "swarm")) continue;
			if (name === "powershell" && process.platform !== "win32") continue;
			const tool = this._toolRegistry.get(name);
			if (tool) {
				tools.push(tool);
			}
		}
		if (swarm && swarm.host.owns(this.getToolDefinition("swarm"))) {
			const control = this._toolRegistry.get("swarm");
			if (control) tools.push(control);
		}
		const codemode = this._toolRegistry.get(CODEMODE_NAME);
		if (tools.length > 0 && codemode && !tools.includes(codemode)) {
			tools.push(codemode);
		}
		// Selection setup only: definitions and prompt guidance share one canonical
		// order, independent of discovery/activation order. Execution order is unchanged.
		tools.sort(compareActiveToolNames);
		for (const tool of tools) validToolNames.push(tool.name);
		this._codemode.setTools(tools);
		if (codemode) codemode.description = this._codemode.definition.description;
		this.agent.state.tools = tools;

		// After settlement only the live prompt carries the accepted hook and Swarm instructions.
		// Activating a nested tool during an idle wake must not replace them with an identical base.
		const previousBase = this._baseSystemPrompt;
		this._baseSystemPrompt = this._rebuildSystemPrompt(validToolNames);
		if (swarm?.interactive && this._systemPromptOverride === undefined && previousBase === this._baseSystemPrompt) return;
		this.agent.state.systemPrompt = this._systemPromptOverride ?? this._baseSystemPrompt;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(PROMPT_SNIPPET_NEWLINE_PATTERN, " ")
			.replace(PROMPT_SNIPPET_WHITESPACE_PATTERN, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique: string[] = [];
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0 && !unique.includes(normalized)) unique.push(normalized);
		}
		return unique;
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		// A model-auth await may finish after disposal. Do not reacquire prompt ownership.
		if (this._operationDisposed) return this._baseSystemPrompt;
		const toolCalling = this.model ? getModelCapabilities(this.model).toolCalling : true;
		const validToolNames: string[] = [];
		if (toolCalling) {
			for (const name of toolNames) if (this._toolRegistry.has(name)) validToolNames.push(name);
		}
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		const modelToolNames: string[] = [];
		const nestedToolNames: string[] = [];
		for (const name of validToolNames) {
			const nested = this._toolRegistry.get(name)!.modelExposure === "nested";
			if (!nested) modelToolNames.push(name);
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet && !nested) {
				setOwnProperty(toolSnippets, name, snippet);
			}

			const toolGuidelines = nested ? undefined : this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				for (const guideline of toolGuidelines) promptGuidelines.push(guideline);
			}
		}
		// Ordinary tools are discoverable through the fixed gateway. General shell/
		// read/Skills guidance follows the permitted registry, not activation churn.
		if (modelToolNames.includes(CODEMODE_NAME)) {
			for (const tool of this._toolRegistry.values()) {
				if (tool.modelExposure === "nested") nestedToolNames.push(tool.name);
			}
		}
		nestedToolNames.sort();
		for (const name of nestedToolNames) {
			const toolGuidelines = this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				for (const guideline of toolGuidelines) promptGuidelines.push(`For ${name} inside codemode: ${guideline}`);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt =
			loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : undefined;
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		const model = this.model;
		this._baseSystemPromptOptions = {
			model: model ? Object.freeze({ id: model.id, name: model.name, provider: model.provider }) : undefined,
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: modelToolNames,
			nestedTools: nestedToolNames,
			toolSnippets,
			promptGuidelines,
		};
		this._baseSystemPromptComposition = buildSystemPromptComposition(this._baseSystemPromptOptions);
		return this._baseSystemPromptComposition.text;
	}

	private _refreshSystemPromptForCurrentModel(): void {
		const previous = promptTail(this._baseSystemPromptComposition);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		if (this._systemPromptOverride !== undefined) {
			this._systemPromptOverride = retargetPrompt(this._systemPromptOverride, previous, promptTail(this._baseSystemPromptComposition));
		}
		this.agent.state.systemPrompt = this._systemPromptOverride ?? this._baseSystemPrompt;
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	private _audioDraftModel?: AbortController;

	/** Shared only while the exact destination of pending audio is current. */
	get audioDraftModelSignal(): AbortSignal {
		return (this._audioDraftModel ??= new AbortController()).signal;
	}

	private _selectModel(model: Model<any>): void {
		if (model === this.model) return;
		if (this._swarm) throw new Error("Stop Swarm before changing the coordinator model.");
		this.agent.state.model = model;
		const previous = this._audioDraftModel;
		this._audioDraftModel = undefined;
		previous?.abort();
	}

	private _checkAudioDraft(draft: AudioDraft): void {
		draft.signal.throwIfAborted();
		if (draft.accepted || this.sessionId !== draft.sessionId || this.model !== draft.model || !acceptsAudio(draft.model, "user"))
			throw new Error("Audio draft already submitted or session/model changed. Clear the draft and attach again.");
		if (this.isStreaming || this.isCompacting) throw new Error("Wait until the session is idle to send audio.");
	}

	async prepareAudioDraft(path: string, cancel: AbortSignal): Promise<AudioDraft> {
		const runtime = this._resourceLoader.getExtensions().runtime, boundary = runtime.executionBoundary;
		const model = this.model, sessionId = this.sessionId;
		if (!model || !acceptsAudio(model, "user")) throw new Error("The selected model cannot receive user audio.");
		const name = "read_media", definition = this._baseToolDefinitions.get(name);
		if (!definition || this.getToolDefinition(name) !== definition || this._baseToolsOverride || runtime.parentExecution || !runtime.nativePermissions)
			throw new Error("The built-in media reader is unavailable in this session.");
		const signal = AbortSignal.any([cancel, boundary.signal, this.audioDraftModelSignal]);
		signal.throwIfAborted();
		const id = "audio-draft-" + crypto.randomUUID(), input = { path, mode: "clip" as const };
		const generation = boundary.beginPreparation();
		try {
			const runner = this._extensionRunner;
			const decision = await runner.emitToolCall({ type: "tool_call", toolName: name, toolCallId: id, input }, definition, signal);
			if (decision?.block || !decision?.finalAuthorization) throw new Error(decision?.reason ?? "Audio read blocked.");
			try {
				const ctx = runner.createContext(undefined, signal);
				if (decision.finalAuthorization.consume(input, id, name, signal) !== input || input.path !== path ||
					input.mode !== "clip" || Object.keys(input).length !== 2) throw new Error("Audio read request changed.");
				const result = this._workspaceSandbox
					? await this._workspaceSandbox.readAudioDraft(input, ctx, signal)
					: await createReadMediaToolDefinition(this._cwd, false, undefined, true).execute(id, input, signal, undefined, ctx);
				boundary.assertCurrent(generation);
				signal.throwIfAborted();
				const audio = result.content[1];
				if (audio?.type !== "audio") throw new Error(result.content[0]?.type === "text" ? result.content[0].text : "Missing audio.");
				const draft = { model, sessionId, signal, audio: Object.freeze(audio), accepted: false };
				this._checkAudioDraft(draft);
				return draft;
			} finally { decision.finalAuthorization.release(); }
		} finally { boundary.endPreparation(); }
	}

	private async _queuePreparedUserPrompt(text: string, images: ImageContent[] | undefined, submission: ImageSubmission | undefined, behavior: PromptOptions["streamingBehavior"], trackSwarmInput: boolean): Promise<void> {
		if (!behavior) throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
		if (behavior === "followUp") await this._queueFollowUp(text, images, submission, trackSwarmInput);
		else await this._queueSteer(text, images, submission, trackSwarmInput);
	}

	private _acceptUserPrompt(messages: AgentMessage[], state: PreparedUserPrompt): void {
		// Consume only the context this preparation observed before its hook. A competing
		// accepted prompt may already have taken it, and the hook may have queued more.
		if (state.nextTurnThrough) {
			const pending = this._pendingNextTurnMessages;
			const last = pending.indexOf(state.nextTurnThrough);
			for (let i = 0; i <= last; i++) messages.push(pending[i]);
			if (last >= 0) this._pendingNextTurnMessages = pending.slice(last + 1);
		}
		if (state.hook?.messages) {
			for (const msg of state.hook.messages) {
				messages.push({ role: "custom", customType: msg.customType, content: msg.content ?? [],
					display: msg.display, details: msg.details, timestamp: Date.now() });
			}
		}
		this._systemPromptOverride = state.hook?.systemPrompt === undefined ? undefined
			: retargetPrompt(state.hook.systemPrompt, state.hook.promptTail, promptTail(this._baseSystemPromptComposition));
		const recovery = this.swarmRecovery;
		if (recovery) this.swarmRecovery = undefined;
		// Keep coordination in the effective prompt across tools and wakes, outside replayable user history.
		if (this._swarm?.interactive) {
			if (!state.text.startsWith("/swarm ")) this._swarm.interactive.acceptPlainPrompt();
			if (state.trackSwarmInput) this._swarm.interactive.coordination.trackInput(messages[0], state.text);
			const notice = recovery && state.trackSwarmInput && recovery.sessionId === this.sessionManager.getSessionId() &&
				recovery.generation === this.sessionManager.getContextGeneration() && recovery.leaf === this.sessionManager.getLeafId()
				? recovery.notice : undefined;
			this._systemPromptOverride = (this._systemPromptOverride ?? this._baseSystemPrompt) + "\n\n" +
				this._swarm.host.taskPrompt(state.text, notice);
		}
		this.agent.state.systemPrompt = this._systemPromptOverride ?? this._baseSystemPrompt;
	}

	private async _runAgentPrompt(messages: AgentMessage[], onAccepted?: (success: boolean) => void, promptState?: PreparedUserPrompt,
		wakeSignal?: AbortSignal): Promise<void> {
		let admitted = false;
		let needsSettlement = false;
		const boundary = this._resourceLoader.getExtensions().runtime.executionBoundary;
		const generation = boundary.beginPreparation();
		try {
			// An idle/paused report may still be awaiting message_end hooks. Join its
			// shared drain before admitting a user turn, including after async preflight.
			while (this._customMessageFlush) await this._customMessageFlush;
			boundary.assertCurrent(generation);
			wakeSignal?.throwIfAborted();
			if (wakeSignal && (!this.isIdle || this.requiresUserInput || this.isCompacting)) throw Error("Swarm wake deferred");
			if (this._operationDisposed) throw new Error("Cannot prompt a disposed session");
			// A custom-message drain or asynchronous startup hook can yield to another run.
			// This final check and Agent.prompt's admission have no await between them.
			if (promptState?.audioDraft) {
				const draft = promptState.audioDraft;
				this._checkAudioDraft(draft);
				if (reserveAudioBytes(draft.audio) > remainingToolAudioBytes(this._extensionRunner.createContext(), draft.model))
					throw new Error("Insufficient audio budget. Compact the session or attach a shorter file.");
			}
			if (promptState && this.isStreaming) {
				await this._queuePreparedUserPrompt(promptState.text, promptState.images, promptState.submission, promptState.behavior, promptState.trackSwarmInput);
				admitted = true;
				onAccepted?.(true);
				return;
			}
			const recovery: AgentTurnRecovery = {};
			await this.agent.prompt(messages, () => {
				admitted = true;
				needsSettlement = true;
				this._swarm?.interactive?.wake.setBusy(true);
				if (promptState) {
					if (promptState.audioDraft) promptState.audioDraft.accepted = true;
					this._acceptUserPrompt(messages, promptState);
					promptState = undefined;
				}
				this._interactionPaused = false;
				this._isAgentRunActive = true;
				this._agentRunGeneration++;
				this._pendingSettledAborted = undefined;
				this._agentRunAbortRequested = false;
				onAccepted?.(true);
			}, recovery);
			for (;;) {
				const allowQueuedWake = !this._lastAssistantMessage?.errorMessage?.includes("Image submission blocked:");
				if (await this._handlePostAgentRun()) {
					if (!this._canResumeAgentRun()) break;
					if (!this._retryAttempt) recovery.scope = undefined;
					await this.agent.continue(true, recovery);
					continue;
				}
				// Settlement owns its cleanup even if an extension hook throws.
				needsSettlement = false;
				if (!await this._emitAgentSettled(allowQueuedWake)) break;
				needsSettlement = true;
				// Cancellation or queue edits can arrive across the await above.
				if (!this._canContinueQueuedMessages()) break;
				recovery.scope = undefined;
				await this.agent.continue(true, recovery);
			}
		} catch (error) {
			if (!admitted) onAccepted?.(false);
			throw error;
		} finally {
			try { if (needsSettlement) await this._emitAgentSettled(); }
			finally { boundary.endPreparation(); }
		}
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const recoveryStopReason = this._lastAssistantMessage?.stopReason;
		if (this.agent.abortRequested || recoveryStopReason === "aborted") this._agentRunAbortRequested = true;
		if (
			this._interactionPaused || recoveryStopReason === "stop" ||
			recoveryStopReason === "length" || recoveryStopReason === "aborted"
		) {
			this._settleLengthRecovery(!this._interactionPaused && recoveryStopReason === "stop");
		}
		if (this._interactionPaused) { this._lastAssistantMessage = undefined; return false; }
		const msg = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (!msg) {
			return false;
		}
		// A failed image submission needs an explicit user retry. Do not drain the
		// next draft, compact, or automatically repeat a potentially billed request.
		if (msg.errorMessage?.includes("Image submission blocked:")) return false;
		if (this.model && supportsRequestImageBudgetApi(this.model.api) && isRequestBodyTooLarge(msg)) {
			if (!this._imageBodyRecoveryAttempted && !this.requiresUserInput && this._canResumeAgentRun()
				&& msg.provider === this.model.provider && msg.model === this.model.id && msg.api === this.model.api
				&& !msg.content.some(hasImageRecoveryToolCall) && this.requestImages.tighten()) {
				this._imageBodyRecoveryAttempted = true;
				const messages = this.agent.state.messages;
				if (messages[messages.length - 1] === msg) this.agent.state.messages = messages.slice(0, -1);
				this._rebuildToolResultUiCanonicalIndex();
				return true;
			}
			if (this._retryAttempt > 0) {
				this._emit({ type: "auto_retry_end", success: false, attempt: this._retryAttempt, finalError: msg.errorMessage });
				this._resetRetry();
			}
			return false;
		}

		if (this._isRetryableError(msg) && (await this._prepareRetry(msg))) {
			return true;
		}
		// A transient error may continue the same recovery. Restore its durable
		// fallback only after retry is declined, cancelled, or exhausted.
		if (msg.stopReason === "error") this._settleLengthRecovery(false);

		if (msg.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: msg.errorMessage,
			});
			this._resetRetry();
		}

		if (this._autoCompactionRequestBlock || isAutoCompactionBlock(msg.errorMessage)) return false;
		if (await this._checkCompaction(msg)) {
			return true;
		}

		// The agent loop drains both queues before emitting agent_end. Any messages
		// here were queued by agent_end extension handlers and need a continuation.
		return !this._autoCompactionRequestBlock && this._canContinueQueuedMessages();
	}

	/** Commit the existing retainedTail projection only after the recovery run succeeds.
	 * The paid checkpoint retains the old attempt until then (including on disk/crash).
	 * A local checkpoint adds no summary request or usage and never rewrites raw entries.
	 */
	private _settleLengthRecovery(success: boolean): void {
		const pending = this._pendingLengthRecovery;
		this._pendingLengthRecovery = undefined;
		if (!pending || pending.sessionId !== this.sessionId) return;
		const checkpoint = getLatestCompactionEntry(this.sessionManager.getBranch());
		if (checkpoint?.id !== pending.compactionId) return;
		const messages = this.agent.state.messages;
		if (success && messages[0]?.role === "compactionSummary" && messages[0].summary === checkpoint.summary) {
			const retainedTail = messages.slice(1);
			const model = this.model;
			const details = model
				? withContextAccounting(
					checkpoint.details, model, "overflow", checkpoint.summary, checkpoint.tokensBefore,
					retainedTail, model.contextWindow, this.settingsManager.getCompactionSettings(model),
				)
				: checkpoint.details;
			this.sessionManager.appendCompaction(
				checkpoint.summary, checkpoint.firstKeptEntryId, checkpoint.tokensBefore,
				withLocalCompactionMaintenance(details, "length-recovery-settlement", checkpoint.id), checkpoint.fromHook, undefined, retainedTail,
			);
		}
		// Failure restores the original attempt too, keeping live and disk contexts equal.
		this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
		this._swarm?.interactive?.coordination.compacted();
		this._rebuildToolResultUiCanonicalIndex();
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		const audioDraft = options?.audioDraft;
		const submittedImages = options?.images?.length ? snapshotImageSubmission(options.images, options.submission) : undefined;
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		let messages: AgentMessage[] | undefined;
		let promptState: PreparedUserPrompt | undefined;

		const admissionSignal = options?.queueOnly ? this._autoCompactionAbortController?.signal : undefined;
		const boundary = this._resourceLoader.getExtensions().runtime.executionBoundary;
		let generation: number | undefined;

		try {
			if (audioDraft) {
				this._checkAudioDraft(audioDraft);
				const command = text.trimStart();
				if (options?.streamingBehavior || options?.queueOnly || options?.deferredInput || submittedImages ||
					command.startsWith("/") || command.startsWith("!"))
					throw new Error("Audio requires an ordinary idle prompt without image attachments.");
			}
			// Handle extension commands first (execute immediately, even during streaming)
			// Extension commands manage their own LLM interaction via pi.sendMessage()
			if (expandPromptTemplates && text.startsWith("/")) {
				const handled = await this._tryExecuteExtensionCommand(text);
				if (handled) {
					// Extension command executed, no prompt to send
					preflightResult?.(true);
					return;
				}
			}

			if (this._compactionAbortController !== undefined) {
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}
			if (boundary.requiresUserInput) {
				if (this.isStreaming || options?.queueOnly || options?.deferredInput || options?.source === "extension")
					throw new Error("[EXECUTION_REQUIRES_USER_INPUT] 当前任务已暂停；排队消息不能恢复，请等待用户下一步指令。");
				await boundary.resumeForUser();
			}
			generation = boundary.beginPreparation();

			// Emit input event for extension interception (before skill/template expansion)
			let currentText = text;
			let currentImages = submittedImages?.images;
			const submission = submittedImages?.submission;
			if (submission) submission.source = options?.source ?? "interactive";
			if (submission) { for (const image of currentImages!) Object.freeze(image); Object.freeze(currentImages); }
			if (this._extensionRunner.hasHandlers("input") && !(submission && this.settingsManager.getBlockImages())) {
				const inputResult = await this._extensionRunner.emitInput(
					currentText,
					currentImages,
					options?.source ?? "interactive",
					this.isStreaming || options?.queueOnly ? options?.streamingBehavior : undefined,
					submission?.id,
				);
				if (inputResult.action === "handled") {
					if (audioDraft) throw new Error("An extension handled the input. Audio was not submitted.");
					preflightResult?.(true);
					return;
				}
				if (inputResult.action === "transform") {
					currentText = inputResult.text;
					currentImages = inputResult.images ?? currentImages;
				}
			}

			// Expand skill commands (/skill:name args) and prompt templates (/template args)
			let expandedText = currentText;
			if (expandPromptTemplates) {
				expandedText = this._expandSkillCommand(expandedText);
				expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
			}

			if (submission && (expandedText !== text || currentImages !== submittedImages!.images)) {
				const transformed = currentImages !== submittedImages!.images ? snapshotImageSubmission(currentImages ?? []).images : undefined;
				submission.inputProjection = { text: expandedText, images: transformed };
			}
			const canonicalText = submission ? text : expandedText;
			const trackSwarmInput = options?.source !== "extension" && canonicalText === text;
			const canonicalImages = submission ? submittedImages!.images : currentImages;

			admissionSignal?.throwIfAborted();
			boundary.assertCurrent(generation);
			// If streaming, queue via steer() or followUp() based on option
			if (this.isStreaming || options?.queueOnly) {
				await this._queuePreparedUserPrompt(canonicalText, canonicalImages, submission, options?.streamingBehavior, trackSwarmInput);
				preflightResult?.(true);
				return;
			}

			// Flush any pending bash and custom messages before the new prompt
			this._flushPendingBashMessages();
			await this._flushPendingCustomMessages();

			// Validate model
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const hasConfiguredAuth =
				this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
				(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
			if (!hasConfiguredAuth) {
				const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
				if (isOAuth) {
					throw new Error(
						`Authentication failed for "${this.model.provider}". ` +
							`Credentials may have expired or network is unavailable. ` +
							`Run '/login ${this.model.provider}' to re-authenticate.`,
					);
				}
				throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
			}

			// Check if we need to compact before sending (catches aborted responses).
			// The user's new prompt is sent below, so do not call agent.continue() here.
			this._autoCompactionRequestBlock = undefined;
			const lastAssistant = this._findLastAssistantMessage();
			if (lastAssistant) {
				await this._checkCompaction(lastAssistant, false);
			}

			boundary.assertCurrent(generation);
			if (this.isStreaming) {
				await this._queuePreparedUserPrompt(canonicalText, canonicalImages, submission, options?.streamingBehavior, trackSwarmInput);
				preflightResult?.(true);
				return;
			}

			// The winning admission appends next-turn and extension context.
			messages = [];

			// Add user message
		const userContent: InputContent[] = [{ type: "text", text: canonicalText }];
		if (audioDraft) userContent.push(audioDraft.audio);
			if (canonicalImages) {
				userContent.push(...canonicalImages);
			}
			messages.push({
				role: "user",
				content: userContent,
				...(submission ? { imageSubmission: submission } : {}),
				timestamp: Date.now(),
			});

			const nextTurnThrough = this._pendingNextTurnMessages.at(-1);

			// Emit before_agent_start extension event
			const result = await this._extensionRunner.emitBeforeAgentStart(
				expandedText,
				currentImages,
				this._baseSystemPrompt,
				this._baseSystemPromptOptions,
				this._baseSystemPromptComposition,
				this._currentPromptComposition,
			);
		promptState = { trackSwarmInput, text: canonicalText, images: canonicalImages, submission, audioDraft, behavior: options?.streamingBehavior, nextTurnThrough, hook: result };
		} catch (error) {
			preflightResult?.(false);
			throw error;
		} finally {
			if (generation !== undefined) boundary.endPreparation();
		}

		if (!messages) {
			return;
		}

		try { boundary.assertCurrent(generation); }
		catch (error) { preflightResult?.(false); throw error; }
		await this._runAgentPrompt(messages, preflightResult, promptState);
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async steer(text: string, images?: ImageContent[], submission?: ImageSubmission): Promise<void> {
		if (images?.length) { const saved = snapshotImageSubmission(images, submission); images = saved.images; submission = saved.submission; }
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueSteer(expandedText, images, submission, expandedText === text && submission?.source !== "extension");
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @throws Error if text is an extension command
	 */
	async followUp(text: string, images?: ImageContent[], submission?: ImageSubmission): Promise<void> {
		if (images?.length) { const saved = snapshotImageSubmission(images, submission); images = saved.images; submission = saved.submission; }
		// Check for extension commands (cannot be queued)
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		// Expand skill commands and prompt templates
		let expandedText = this._expandSkillCommand(text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);

		await this._queueFollowUp(expandedText, images, submission, expandedText === text && submission?.source !== "extension");
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(text: string, images?: ImageContent[], submission?: ImageSubmission, trackSwarmInput = false): Promise<void> {
		this._steeringMessages.push(this._queueImageLabel(text, images, submission, "steer"));
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = {
			role: "user",
			content,
			...(submission ? { imageSubmission: submission } : {}),
			timestamp: Date.now(),
		};
		if (trackSwarmInput) this._swarm?.interactive?.coordination.trackInput(message, text);
		this.agent.steer(message);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(text: string, images?: ImageContent[], submission?: ImageSubmission, trackSwarmInput = false): Promise<void> {
		this._followUpMessages.push(this._queueImageLabel(text, images, submission, "followUp"));
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = {
			role: "user",
			content,
			...(submission ? { imageSubmission: submission } : {}),
			timestamp: Date.now(),
		};
		if (trackSwarmInput) this._swarm?.interactive?.coordination.trackInput(message, text);
		this.agent.followUp(message);
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended after the current turn's tool results
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		if (this._operationDisposed) throw new Error("Cannot deliver a custom message to a disposed session");
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		// An idle trigger may have waited alongside another trigger. Re-evaluate
		// streaming/interaction state below so only the first one starts a run.
		if (options?.triggerTurn && options.deliverAs !== "nextTurn" && !this.requiresUserInput && !this.isStreaming) {
			try {
				// A failed drain may have left reports queued without an active owner.
				// Include them in this wake's first request; a concurrent run owns its
				// own turn-end flush, so never drain across that run's tool results.
				while (!this.isStreaming) {
					const flush = this._flushPendingCustomMessages();
					if (!flush) break;
					await flush;
				}
			} catch (error) {
				// Match context-only sends: preserve the unconsumed report, but expose
				// the failed drain and wait for a later explicit flush instead of retrying.
				if (!this._operationDisposed) this._pendingCustomMessages.push(appMessage);
				throw error;
			}
		}
		if (this._operationDisposed) throw new Error("Cannot deliver a custom message to a disposed session");
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.requiresUserInput && options?.triggerTurn) {
			// Keep the report as context; only actual user input can answer an interaction.
			this._pendingCustomMessages.push(appMessage);
			// The SDK Promise joins persistence; extension pi.sendMessage is fire-and-forget.
			if (!this.isStreaming) await this._flushPendingCustomMessages();
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else if (options?.triggerTurn && !appMessage.display && isTaskCompletion(appMessage.customType)) {
				this.agent.queueObservation(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn) {
			await this._runAgentPrompt([appMessage]);
		} else if (this.isStreaming) {
			// Appending now could land between an assistant tool call and its result, which
			// order-validating providers reject on replay. Nothing is emitted until appended.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._pendingCustomMessages.push(appMessage);
			await this._flushPendingCustomMessages();
		}
	}

	private async _appendCustomMessage(appMessage: CustomMessage): Promise<void> {
		const manager = this.sessionManager;
		this.agent.state.messages.push(appMessage);
		if (this.isStreaming) this._pendingCustomContextMessages.push(appMessage);
		try {
			// The session notification lane alone does not reach extension replay owners.
			if (this._extensionRunner.hasHandlers("message_end")) {
				await this._emitExtensionEvent({ type: "message_end", message: appMessage });
			}
		} finally {
			// Persist the same finalized object once, including on hook failure.
			manager.appendCustomMessageEntry(appMessage.customType, appMessage.content, appMessage.display, appMessage.details);
			this._emit({ type: "message_start", message: appMessage });
			this._emit({ type: "message_end", message: appMessage });
		}
	}

	/** Append custom messages queued during the run, after the turn's tool results. */
	private _flushPendingCustomMessages(): Promise<void> | undefined {
		if (this._customMessageFlush) return this._customMessageFlush;
		if (this._pendingCustomMessages.length === 0 || this._operationDisposed) return;
		return this._customMessageFlush = this._drainPendingCustomMessages();
	}

	private async _drainPendingCustomMessages(): Promise<void> {
		// Publish the shared owner before any reentrant extension callback runs.
		await Promise.resolve();
		const pending = this._pendingCustomMessages;
		let consumed = 0;
		try {
			// A synchronous message listener may enqueue more messages. They follow the
			// already queued messages and must reach this turn's next request too.
			while (consumed < pending.length) {
				const message = pending[consumed++]!;
				await this._appendCustomMessage(message);
			}
		} finally {
			if (consumed === pending.length) pending.length = 0;
			else pending.splice(0, consumed);
			this._customMessageFlush = undefined;
			this._publishIdleIfReady();
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp" },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		// Use prompt() with expandPromptTemplates: false to skip command handling and template expansion
		await this.prompt(text, {
			expandPromptTemplates: false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[]; imageMessages: { text: string; images: ImageContent[]; submission: ImageSubmission; mode: "steer" | "followUp" }[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this.agent.clearAllQueues();
		const imageMessages = [];
		for (const queue of [steering, followUp]) for (let index = 0; index < queue.length; index++) {
			for (const item of this._queuedImageMessages.values()) if (queue[index] === this._imageQueueLabel(item.text, item.submission)) {
				imageMessages.push(item); queue[index] = item.text; break;
			}
		}
		this._queuedImageMessages.clear();
		this._emitQueueUpdate();
		return { steering, followUp, imageMessages };
	}

	getQueuedImageSize(includeProjection = true): { count: number; bytes: number } {
		let count = 0, bytes = 0;
		for (const item of this._queuedImageMessages.values()) {
			for (const image of item.images) { count++; bytes += Buffer.byteLength(image.data, "base64"); }
			if (includeProjection) for (const image of item.submission.inputProjection?.images ?? []) { count++; bytes += Buffer.byteLength(image.data, "base64"); }
		}
		return { count, bytes };
	}
	private _imageQueueLabel(text: string, submission: ImageSubmission): string {
		return `${text} [已排队 · 含 ${submission.attachments.length} 张图片 · ${submission.id}]`;
	}
	private _queueImageLabel(text: string, images?: ImageContent[], submission?: ImageSubmission, mode: "steer" | "followUp" = "steer"): string {
		if (!submission || !images) return text;
		if (this._queuedImageMessages.has(submission.id)) throw new Error("Submission is already queued");
		if (this._queuedImageMessages.size >= 32) throw new Error("Image queue is full");
		const queued = this.getQueuedImageSize();
		let bytes = queued.bytes, count = queued.count;
		for (const image of images) { count++; bytes += Buffer.byteLength(image.data, "base64"); }
		for (const image of submission.inputProjection?.images ?? []) { count++; bytes += Buffer.byteLength(image.data, "base64"); }
		if (count > 32 || bytes > 128 * 1024 * 1024) throw new Error("Image queue exceeds 32 images / 128 MiB (including input projections)");
		this._queuedImageMessages.set(submission.id, { text, images, submission, mode });
		return this._imageQueueLabel(text, submission);
	}
	/** Runs only at an actual provider request boundary, after queue delivery. */
	async prepareRequestImages(messages: Message[], model: Model<any> | undefined): Promise<boolean> {
		if (!model || !supportsRequestImageBudgetApi(model.api) || !model.input.includes("image") || this.settingsManager.getBlockImages()) { this.requestImages.clear(); return false; }
		await this.requestImages.prepare(messages, this.settingsManager.getRequestImageSettings(), this.settingsManager.getImageAutoResize(), this._imagePreparationSignal);
		this._imagePreparationSignal?.throwIfAborted();
		return true;
	}
	async prepareSubmittedImages(messages: AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]> {
		this._imagePreparationSignal = signal;
		this._imageRequest = undefined;
		let projected: AgentMessage[] | undefined;
		for (let i = 0; i < messages.length; i++) {
			const message = messages[i] as AttachmentMessage;
			if (message.role !== "user" || !message.imageSubmission || typeof message.content === "string") continue;
			let images: ImageContent[] = [];
			let text = "";
			for (const part of message.content) {
				if (part.type === "image") images.push(part);
				else if (part.type === "text") text += part.text;
			}
			if (!images.length) continue;
			this._imageRequest ??= { model: this.model, signal, sessionId: this.sessionManager.getSessionId(), policyRevision: this.settingsManager.getImagePolicyRevision() };
			this.assertImageRequestAllowed();
			const input = message.imageSubmission.inputProjection;
			if (input) { text = input.text; images = input.images ?? images; }
			for (const image of images) if (!isDecodedImage(image)) {
				try { await verifySubmittedImage(image, signal); }
				catch (error) { throw new Error(`Image submission blocked: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
				this.assertImageRequestAllowed();
			}
			if (this.model?.input.includes("image") || images.length === 0) {
				if (input) { projected ??= messages.slice(); projected[i] = { role: "user", content: [{ type: "text", text }, ...images], timestamp: message.timestamp }; }
				continue;
			}
			const preparedModel = this.model;
			const contentDigest = createHash("sha256");
			for (const image of images) {
				let digest = this._imageDigests.get(image);
				if (!digest) {
					try { verifyImmutableImage(image); }
					catch (error) { throw new Error(`Image submission blocked: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
					digest = createHash("sha256").update(image.mimeType).update("\0").update(image.data).digest("hex");
					this._imageDigests.set(image, digest);
				}
				contentDigest.update(digest);
			}
			Object.freeze(images);
			let result;
			try { result = await this._extensionRunner.emitInput(text, images, message.imageSubmission.source ?? "interactive", undefined, message.imageSubmission.id, contentDigest.digest("hex"), "image-processing"); }
			catch (error) { throw new Error(`Image submission blocked: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
			this.assertImageRequestAllowed();
			if (this.model !== preparedModel) throw new Error("Image submission blocked: 图片处理期间模型已切换；请重新提交或重试");
			if (result.action !== "transform" || result.images?.length !== 0) throw new Error("Image submission blocked: 图片处理后端不可用或失败；原附件已保留，请配置辅助视觉或更换模型后重试");
			projected ??= messages.slice();
			const content: InputContent[] = [{ type: "text", text: result.text }];
			for (const part of message.content) {
				if (part.type === "audio") content.push(part);
			}
			projected[i] = { role: "user", content, timestamp: message.timestamp };
		}
		return projected ?? messages;
	}

	/** Rechecked after every async SDK preparation boundary; never serialized into provider payloads. */
	assertImageRequestAllowed(model = this.model): void {
		const request = this._imageRequest;
		if (!request) return;
		if (request.signal?.aborted || this._operationDisposed || request.sessionId !== this.sessionManager.getSessionId()) throw new Error("Image submission blocked: 图片请求已取消或会话失效；原附件保留");
		if (this.settingsManager.getBlockImages() || request.policyRevision !== this.settingsManager.getImagePolicyRevision()) throw new Error("Image submission blocked: blockImages 图片策略已改变；原附件和已完成结果保留，请明确重试");
		if (request.model !== this.model || request.model?.id !== model?.id || request.model?.provider !== model?.provider || request.model?.api !== model?.api) throw new Error("Image submission blocked: 图片处理期间模型已切换；请明确重试");
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		this._pauseSwarm();
		if (this._isAgentRunActive) this._agentRunAbortRequested = true;
		this.abortRetry();
		this.agent.abort();
		try { await this.waitForIdle(); }
		finally { this.requestImages.clear(); this._imagePreparationSignal = undefined; }
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		this.requestImages.clear(); this._imagePreparationSignal = undefined;
		this._resourceLoader.getExtensions().runtime.codexDispatch.owner.reset();
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this._selectModel(model);
		this._refreshSystemPromptForCurrentModel();
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (options.persist) this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);

		// Re-clamp thinking level for new model's capabilities
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, "set");
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> = [];
		const availableIds = STRING_SET_POOL.acquire();
		try {
			for (const model of this._modelRuntime.getAvailableSnapshot()) {
				availableIds.add(`${model.provider}\0${model.id}`);
			}
			for (const scoped of this._scopedModels) {
				if (availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`)) scopedModels.push(scoped);
			}
		} finally {
			STRING_SET_POOL.release(availableIds);
		}
		if (scopedModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = -1;
		for (let index = 0; index < scopedModels.length; index++) {
			if (!modelsAreEqual(scopedModels[index]!.model, currentModel)) continue;
			currentIndex = index;
			break;
		}

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this._selectModel(next.model);
		this._refreshSystemPromptForCurrentModel();
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);

		// Apply thinking level.
		// - Explicit scoped model thinking level overrides current session level
		// - Undefined scoped model thinking level inherits the current session preference
		// setThinkingLevel clamps to model capabilities.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.model;
		let currentIndex = -1;
		for (let index = 0; index < availableModels.length; index++) {
			if (!modelsAreEqual(availableModels[index], currentModel)) continue;
			currentIndex = index;
			break;
		}

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this._selectModel(nextModel);
		this._refreshSystemPromptForCurrentModel();
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);

		// Re-clamp thinking level for new model's capabilities
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves to the session transcript only if the level actually changes.
	 * Persists the requested level globally only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;
		if (options.persist) this.settingsManager.setDefaultThinkingLevel(level);

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getAgentThinkingLevels(this.model);
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return this.model ? getModelCapabilities(this.model).reasoning.mode !== "none" : false;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) return perModel;
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? clampAgentThinkingLevel(this.model, level) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/**
	 * Manually compact the session context.
	 * Aborts current agent operation first.
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		const boundary = this._resourceLoader.getExtensions().runtime.executionBoundary;
		const generation = boundary.beginPreparation();
		try {
			await this.abort();
			boundary.assertCurrent(generation);
			if (this.isCompacting) throw new Error("Another session summary is still running.");
			return await this._compact(customInstructions, generation);
		} finally { boundary.endPreparation(); }
	}

	private async _compact(customInstructions: string | undefined, generation: number): Promise<CompactionResult> {
		const boundary = this._resourceLoader.getExtensions().runtime.executionBoundary;
		this._compactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;

		try {
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const assertCurrent = this._createSummarizationGuard(this.model, this._compactionAbortController.signal);
			const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(this.model);
			assertCurrent();
			boundary.assertCurrent(generation);
			const auth = Object.freeze({
				model: requestModel,
				apiKey,
				headers: headers ? Object.freeze({ ...headers }) : undefined,
				env: env ? Object.freeze({ ...env }) : undefined,
			});

			const pathEntries = this.sessionManager.getBranch();
			const settings = this.settingsManager.getCompactionSettings(requestModel);

			const preparation = prepareCompaction(pathEntries, settings, this.getRemoteCheckpointId(this.model));
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}
			preparation.tokensBefore = estimateCompactionAwareContextTokens(
				pathEntries, this.agent.state.messages, this.model,
			).tokens;

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._emitBeforeCompact({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					auth,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: this._compactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;
			let retainedTail: AgentMessage[] | undefined;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
				retainedTail = extensionCompaction.retainedTail ?? (preparation.retainedTailCut && firstKeptEntryId === preparation.firstKeptEntryId ? preparation.retainedTail : undefined);
			} else {
				// Generate compaction result
				boundary.assertCurrent(generation);
				const result = await compact(
					preparation,
					requestModel,
					apiKey,
					headers,
					customInstructions,
					this._compactionAbortController.signal,
					this.thinkingLevel,
					this._createSummarizationStream?.(auth, assertCurrent) ?? this.agent.streamFunction,
					env,
					this.settingsManager.getRetrySettings(),
					this._summarizationRetryCallbacks({ source: "compaction", reason: "manual" }),
					this.sessionId,
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
				retainedTail = result.retainedTail;
			}

			if (this._compactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}
			boundary.assertCurrent(generation);

			tokensBefore = preparation.tokensBefore;
			details = withContextAccounting(
				details, this.model, "manual", summary, tokensBefore, retainedTail, this.model.contextWindow, settings,
			);
			const savedCompactionId = this.sessionManager.appendCompaction(
				summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage, retainedTail,
			);
			this._autoCompactionRequestBlock = undefined;
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this._clearEvidenceBranch();
			this._toolResultPresentation?.clearProjectionRecords();
			this.agent.state.messages = sessionContext.messages;
			this._swarm?.interactive?.coordination.compacted();
			this._rebuildToolResultUiCanonicalIndex();
			const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.id === savedCompactionId) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				retainedTail,
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._compactionAbortController = undefined;
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError");
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._compactionAbortController = undefined;
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason: "manual",
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			throw error;
		} finally {
			this._compactionAbortController = undefined;
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		if (this._isAgentRunActive && this._autoCompactionAbortController) this._agentRunAbortRequested = true;
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Check if compaction is needed and run it.
	 * Called after agent_end and before prompt submission.
	 *
	 * Two cases:
	 * 1. Recoverable failure: LLM returned context overflow or stopped below its desired output limit;
	 *    remove the assistant message, compact, and auto-retry once
	 * 2. Threshold: Context over threshold, compact, NO auto-retry (user continues manually)
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		// A local block never triggers paid overflow recovery in the failed run.
		// A new explicit prompt still performs its ordinary enabled threshold check.
		const requestBudgetBlocked = isRequestBudgetBlock(assistantMessage.errorMessage) || isAutoCompactionBlock(assistantMessage.errorMessage);
		if (requestBudgetBlocked && skipAbortedCheck) return false;
		if (isRequestBodyTooLarge(assistantMessage)) return false;
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		const contextWindow = this.model?.contextWindow ?? 0;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model.
		const sameModel =
			this.model && assistantMessage.provider === this.model.provider && assistantMessage.model === this.model.id;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionBranch = this._compactionHistory();
		const compactionEntry = Array.isArray(compactionBranch) ? getLatestCompactionEntry(compactionBranch) : compactionBranch.checkpoint;
		const assistantIsFromBeforeCompaction = compactionEntry && !isPostCompactionMessage(compactionBranch,
			Array.isArray(compactionBranch) ? compactionBranch.indexOf(compactionEntry) : -1, assistantMessage);
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Case 1: Recoverable failure. Explicit/silent context overflow still uses context metadata.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		// A successful response over the configured window should compact but must not retry: the
		// assistant answer already completed and agent.continue() cannot continue from an assistant.
		const recoverableLength = sameModel && isRecoverableLength(assistantMessage, this.model?.maxTokens ?? 0);
		if (!requestBudgetBlocked && sameModel && (isContextOverflow(assistantMessage, contextWindow) || recoverableLength)) {
			const willRetry = assistantMessage.stopReason !== "stop";

			if (!willRetry) {
				const outcome = await this._runAutoCompaction("overflow", false);
				if (!outcome.committed) this._blockUncommittedAutoCompaction(outcome);
				return outcome.continue;
			}

			if (this._overflowRecoveryAttempted) {
				const errorMessage =
					"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			this._overflowRecoveryAttempted = true;
			// Remove the failed or truncated message from agent state. It remains in session history,
			// but must not be included in the compact-and-retry context.
			const messages = this.agent.state.messages;
			let removedAssistant = false;
			if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
				this.agent.state.messages = messages.slice(0, -1);
				this._rebuildToolResultUiCanonicalIndex();
				removedAssistant = true;
			}
			const compacted = await this._runAutoCompaction("overflow", willRetry, undefined, assistantMessage);
			if (!compacted.committed) {
				this._blockUncommittedAutoCompaction(compacted);
				if (removedAssistant) {
					this.agent.state.messages = messages;
					this._rebuildToolResultUiCanonicalIndex();
				}
				return false;
			}
			return true;
		}

		const estimate = estimateCompactionAwareContextTokens(
			compactionBranch, this.agent.state.messages, this.model, getAutoCompactionThreshold(contextWindow, settings.autoCompactPercentage),
		);
		const action = this._thresholdAction(compactionBranch, estimate, contextWindow, settings);
		if (action) {
			const outcome = await this._runAutoCompaction("threshold", false, estimate.tokens, undefined, action === "summarize");
			if (!outcome.committed) this._blockUncommittedAutoCompaction(outcome);
			return outcome.continue;
		}
		return false;
	}

	private _compactionHistory(): SessionEntry[] | ContextUsageCursor {
		const cursor = this._contextUsageCursor;
		if (!cursor || !this.sessionManager.isHistoryConsistent()) return this.sessionManager.getBranch();
		cursor.refresh();
		return cursor;
	}

	private _thresholdAction(history: SessionEntry[] | ContextUsageCursor, estimate: CompactionAwareEstimate, window: number,
		settings: ReturnType<SettingsManager["getCompactionSettings"]>): "compact" | "summarize" | undefined {
		if (!shouldAutoThresholdCompact(estimate, window, settings)) return undefined;
		const model = this.model;
		if (estimate.source !== "provider" || !model) return "compact";
		// Only a threshold crossing needs the full history for progress validation.
		const checkpoint = Array.isArray(history) ? getLatestCompactionEntry(history) : history.checkpoint;
		if (!checkpoint) return "compact";
		const branch = Array.isArray(history) ? history : this.sessionManager.getBranch();
		const threshold = getAutoCompactionThreshold(window, settings.autoCompactPercentage);
		const prefix = estimateContextTokensFromParts(this.systemPrompt, [], this.agent.state.modelTools ?? this.agent.state.tools).tokens;
		const action = thresholdProgress(branch, model, threshold, prefix);
		if (action === "compact" || action === "summarize") return action;
		const key = `${checkpoint.id}/${threshold}/${model.api}/${model.provider}/${model.id}`;
		const issue = action === "stalled" ? "provider input is still above threshold after compaction" : "provider input progress cannot be verified";
		if (this._lastThresholdWarning !== key) {
			this._lastThresholdWarning = key;
			this._extensionRunner?.getUIContext().notify(`Automatic threshold compaction paused: ${issue}. Use /compact to retry manually.`, "warning");
		}
		if (estimate.tokens >= window) {
			this._autoCompactionRequestBlock = new Error(`${AUTO_COMPACTION_INCOMPLETE} ${issue}. No context headroom remains. Use /compact or switch models. Completed tools must not be replayed.`);
		}
		return undefined;
	}

	/**
	 * Internal: Run auto-compaction with events.
	 */
	private async _runAutoCompaction(
		reason: "overflow" | "threshold",
		willRetry: boolean,
		contextTokens?: number,
		abandonedMessage?: AssistantMessage,
		skipMechanicalPrune = false,
	): Promise<AutoCompactionOutcome> {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		let started = false;
		let stage: "authentication" | "compaction" = "authentication";
		let fromExtension = false;
		let lengthRecoveryCheckpointId: string | undefined;

		try {
			const model = this.model;
			if (!model) return { committed: false, continue: false, errorMessage: "No model is selected." };
			const pathEntries = this.sessionManager.getBranch();
			const compactionSessionId = this.sessionId;
			if (reason === "threshold" && hasPendingPaidCompactionBoundary(pathEntries, model)) return { committed: false, continue: false, errorMessage: "Paid compaction has no committed checkpoint." };
			// Exclude only the exact attempt selected by _checkCompaction from the summary.
			// Its durable fallback tail remains until the recovery continuation succeeds.
			const pending = this._pendingLengthRecovery;
			const continuingRecovery = pending?.sessionId === compactionSessionId &&
				getLatestCompactionEntry(pathEntries)?.id === pending.compactionId;
			let abandonedLengthIndex = -1;
			for (let index = 0; index < pathEntries.length; index++) {
				const entry = pathEntries[index];
				if (entry.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "length") continue;
				if ((continuingRecovery && entry.id === pending.abandonedEntryId) ||
					(reason === "overflow" && willRetry && entry.message === abandonedMessage)) {
					abandonedLengthIndex = index;
					break;
				}
			}
			const omitted = abandonedLengthIndex >= 0 ? lengthRecoveryMessages(pathEntries, abandonedLengthIndex) : undefined;
			const compactionPathEntries = omitted ? projectLengthRecoveryEntries(pathEntries, omitted) : pathEntries;

			const preparation = prepareCompaction(compactionPathEntries, settings, this.getRemoteCheckpointId(model));
			if (!preparation) {
				return { committed: false, continue: false, errorMessage: "No compaction checkpoint could be prepared." };
			}
			const authoritativeTokensBefore = Number.isFinite(contextTokens)
				? contextTokens!
				: estimateCompactionAwareContextTokens(compactionPathEntries, this.agent.state.messages, model).tokens;
			preparation.tokensBefore = authoritativeTokensBefore;

			this._emit({ type: "compaction_start", reason });
			this._autoCompactionAbortController = new AbortController();
			started = true;
			const assertCurrent = this._createSummarizationGuard(model, this._autoCompactionAbortController.signal);
			const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(model);
			assertCurrent();
			const auth = Object.freeze({
				model: requestModel,
				apiKey,
				headers: headers ? Object.freeze({ ...headers }) : undefined,
				env: env ? Object.freeze({ ...env }) : undefined,
			});
			stage = "compaction";

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._emitBeforeCompact({
					type: "session_before_compact",
					preparation,
					branchEntries: compactionPathEntries,
					auth,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: this._autoCompactionAbortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					const failure = typeof extensionResult.errorMessage === "string" ? boundedAutoCompactionError("Auto-compaction strategy failed", new Error(extensionResult.errorMessage)) : undefined;
					this._emit({
						type: "compaction_end",
						reason,
						result: undefined,
						aborted: failure === undefined,
						errorMessage: failure,
						willRetry: false,
					});
					await this._emitSessionCompactFailed({
						reason,
						aborted: failure === undefined,
						errorMessage: failure,
						willRetry: false,
						fromExtension: false,
					});
					return { committed: false, continue: false, errorMessage: failure ?? "Automatic compaction was cancelled by the strategy." };
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}
			const mechanicalCompaction =
				!extensionCompaction && reason === "threshold" && !skipMechanicalPrune
					? prepareToolResultPruneCheckpoint(compactionPathEntries, contextTokens!, model.contextWindow, settings)
					: undefined;
			const providedCompaction = extensionCompaction ?? mechanicalCompaction;

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;
			let retainedTail: AgentMessage[] | undefined;

			if (providedCompaction) {
				summary = providedCompaction.summary;
				firstKeptEntryId = providedCompaction.firstKeptEntryId;
				tokensBefore = providedCompaction.tokensBefore;
				usage = providedCompaction.usage;
				details = providedCompaction.details;
				retainedTail = providedCompaction.retainedTail ?? (preparation.retainedTailCut && firstKeptEntryId === preparation.firstKeptEntryId ? preparation.retainedTail : undefined);
			} else {
				// Generate compaction result
				const compactResult = await compact(
					preparation,
					requestModel,
					apiKey,
					headers,
					undefined,
					this._autoCompactionAbortController.signal,
					this.thinkingLevel,
					this._createSummarizationStream?.(auth, assertCurrent) ?? this.agent.streamFunction,
					env,
					this.settingsManager.getRetrySettings(),
					this._summarizationRetryCallbacks({ source: "compaction", reason }),
					this.sessionId,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
				retainedTail = compactResult.retainedTail;
			}

			if (this._autoCompactionAbortController.signal.aborted) {
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted: true,
					willRetry: false,
				});
				await this._emitSessionCompactFailed({
					reason,
					aborted: true,
					willRetry: false,
					fromExtension,
				});
				return { committed: false, continue: false, errorMessage: "Automatic compaction was cancelled." };
			}

			tokensBefore = preparation.tokensBefore;
			if (omitted && !retainedTail) {
				// An extension may provide a summary without retainedTail. Preserve the
				// projected omission boundary explicitly instead of falling back to the
				// durable path, which still contains the failed response.
				retainedTail = [];
				let foundFirstKept = false;
				for (const entry of compactionPathEntries) {
					if (entry.id === firstKeptEntryId) foundFirstKept = true;
					if (foundFirstKept) for (const message of sessionEntryToContextMessages(entry)) retainedTail.push(message);
				}
				if (!foundFirstKept) throw new Error("Length recovery checkpoint boundary is unavailable");
			}
			if (omitted && retainedTail) {
				// This copy belongs to the checkpoint; never mutate an extension's array.
				retainedTail = [...omitLengthRecoveryMessages(retainedTail, omitted), ...omitted];
			}
			details = withContextAccounting(
				details, model, reason, summary, tokensBefore, retainedTail, model.contextWindow, settings,
				reason === "threshold" ? estimateContextTokensFromParts(this.systemPrompt, [], this.agent.state.modelTools ?? this.agent.state.tools).tokens : undefined,
			);
			const savedCompactionId = this.sessionManager.appendCompaction(
				summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage, retainedTail,
			);
			this._autoCompactionRequestBlock = undefined;
			if (omitted && retainedTail && this.sessionId === compactionSessionId) {
				// Advance before post-save hooks can fail; the durable tail is still a fallback.
				lengthRecoveryCheckpointId = savedCompactionId;
				this._pendingLengthRecovery = {
					sessionId: compactionSessionId, compactionId: savedCompactionId,
					abandonedEntryId: pathEntries[abandonedLengthIndex].id,
				};
			}
			const newEntries = this.sessionManager.getEntries();
			const sessionContext = this.sessionManager.buildSessionContext();
			this._clearEvidenceBranch();
			this._toolResultPresentation?.clearProjectionRecords();
			// A running continuation must retain its projection even if a post-save hook
			// times out. Final success/failure still settles the newest durable fallback.
			this.agent.state.messages = continuingRecovery && omitted
				? omitLengthRecoveryMessages(sessionContext.messages, omitted)
				: sessionContext.messages;
			this._swarm?.interactive?.coordination.compacted();
			this._rebuildToolResultUiCanonicalIndex();
			const estimatedTokensAfter = estimateMessagesTokens(sessionContext.messages);

			// Get the saved compaction entry for the extension event
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.id === savedCompactionId) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				retainedTail,
				usage,
				details,
			};
			if (willRetry) {
				try {
					await this._emitCompactionAdmission({ type: "compaction_end", reason, result, aborted: false, willRetry });
					this._autoCompactionAbortController.signal.throwIfAborted();
				} catch (error) { this._interactionPaused = true; throw error; }
			} else this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (omitted && retainedTail && this.sessionId === compactionSessionId) {
				// Each newer recovery checkpoint keeps the same failure fallback on disk.
				// Its live projection stays omitted until final success commits the decision.
				this.agent.state.messages = omitLengthRecoveryMessages(this.agent.state.messages, omitted);
				this._rebuildToolResultUiCanonicalIndex();
			}
			if (willRetry) {
				const messages = this.agent.state.messages;
				const lastMsg = messages[messages.length - 1];
				// The overflow response was persisted on message_end before _checkCompaction() removed it
				// from agent state. Rebuilding state from the new compaction can restore that kept entry,
				// leaving an assistant as the final message. agent.continue() rejects that state, so remove
				// the retriable error or truncated-length response again before continuing the interrupted turn.
				if (lastMsg?.role === "assistant" && (lastMsg.stopReason === "error" || lastMsg.stopReason === "length")) {
					this.agent.state.messages = messages.slice(0, -1);
					this._rebuildToolResultUiCanonicalIndex();
				}
				return { committed: true, continue: true };
			}

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return { committed: true, continue: this.agent.hasQueuedMessages() };
		} catch (error) {
			if (reason === "overflow" && lengthRecoveryCheckpointId &&
				this._pendingLengthRecovery?.compactionId === lengthRecoveryCheckpointId) {
				// An initial recovery which never reaches retry admission cannot commit omission.
				this._settleLengthRecovery(false);
			}
			if (started) {
				const aborted =
					this._autoCompactionAbortController?.signal.aborted === true ||
					(error instanceof Error && error.name === "AbortError");
				const prefix =
					reason === "overflow"
						? stage === "authentication"
							? "Context overflow recovery authentication failed"
							: "Context overflow recovery failed"
						: stage === "authentication"
							? "Auto-compaction authentication failed"
							: "Auto-compaction failed";
				const errorMessage = aborted ? undefined : boundedAutoCompactionError(prefix, error);
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage,
					aborted,
					willRetry: false,
					fromExtension,
				});
			}
			return { committed: false, continue: false, errorMessage: boundedAutoCompactionError("Auto-compaction failed", error) };
		} finally {
			this._autoCompactionAbortController = undefined;
		}
	}

	private _blockUncommittedAutoCompaction(outcome: AutoCompactionOutcome): void {
		this._autoCompactionRequestBlock = new Error(`${AUTO_COMPACTION_INCOMPLETE} ${outcome.errorMessage ?? "No checkpoint was committed."} The current run is stopped; completed tool outcomes are preserved and must not be replayed. A new user prompt or manual compaction can retry after the cause is resolved.`);
	}

	/** Internal request admission. Auxiliary compaction construction keeps its own checks. */
	assertAutomaticCompactionReady(): void {
		if (!this.isCompacting && this._autoCompactionRequestBlock) throw this._autoCompactionRequestBlock;
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	/** Explicit user setting; changing it never runs/replays tools or compacts immediately. */
	async setAutoCompactionPercentage(percentage: number): Promise<void> {
		const model = this.model;
		if (!model) throw new Error("Select a model before setting auto-compaction percentage.");
		const error = await this.settingsManager.setAutoCompactionPercentage(model.provider, model.id, percentage);
		if (error) throw error.error;
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._baseSystemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
		this.agent.state.systemPrompt = this._baseSystemPrompt;
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(EXTENSION_LABEL_BRACKET_PATTERN, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(EXTENSION_SOURCE_SUFFIX_PATTERN, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this._selectModel(refreshedModel);
		this._refreshSystemPromptForCurrentModel();
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					this._appendSessionEntry(customType, data);
				},
				captureSubagentUsage: events => {
					const manager = this.sessionManager, id = manager.getSessionId();
					return record => {
						if (this._usageRecordingClosed || manager.getSessionId() !== id) throw new Error("Child usage session closed or replaced");
						const entry = manager.appendSubagentUsage(record);
						if (!this._operationDisposed) {
							this._emit({ type: "entry_appended", entry });
							events.emit("session_usage_appended", undefined);
						}
					};
				},
				appendFileEntry: this._appendNativeFileEntry,
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getToolCatalog: () => this.getToolCatalog(),
				buildProviderRequestPayload: (input) => this.buildProviderRequestPayload(input),
				withSupplementalSummary: (signal, run) => this.withSupplementalSummary(signal, run),
				compactProviderRequestPayload: (input) => this.compactProviderRequestPayload(input),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				transitionExecution: (publish) => this._resourceLoader.getExtensions().runtime.executionBoundary.transition(publish),
				waitForExecutionIdle: async () => {
					const boundary = this._resourceLoader.getExtensions().runtime.executionBoundary;
					do { await boundary.waitForPreparations(); await this.waitForIdle(); }
					while (boundary.preparationCount > 0 || !this.isIdle);
				},
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				// Extension idle means admission readiness (Goal/Plan settled handlers),
				// while public isIdle/waitForIdle retain ownership through all cleanup.
				isIdle: () => !this.isStreaming,
				isProjectTrusted: (revalidateIdentity) => this.settingsManager.isProjectTrusted(revalidateIdentity),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				getMcpResultInputConfigured: () => this._toolResultPresentation?.mcpInputConfigured ?? false,
				admitMcpResultInput: (content, _toolCallId) => {
					if (!this._toolResultPresentation?.mcpInputConfigured) throw new Error("MCP recovery requires configured tool-result presentation and token budget.");
					// Compatibility seam is preflight only. Both mutable hooks must finish
					// before create() owns, hashes or freezes the final public generation.
					prepareMcpHookContent(content as import("./tool-result-presentation.ts").ToolResultPresentationContent[], true);
				},
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._baseSystemPromptOptions,
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _clearEvidenceBranch(): void {
		this.requestImages.clear(); this._imagePreparationSignal = undefined;
		this._codemode.clearReadEvidence();
		this._evidenceLedger?.changeBranch();
		this._evidenceCompletedReads?.clear();
		this._evidenceCompletedBytes = 0;
	}
	private _invalidateEvidenceWorkspace(): void {
		this._evidenceLedger?.mutate();
		this._evidenceCompletedReads?.clear();
		this._evidenceCompletedBytes = 0;
	}

	private _evidenceMutableHooks(): boolean {
		const runner = this._extensionRunner;
		return runner.hasHandlers("tool_result") || runner.hasHandlers("message_end") ||
			runner.hasHandlers("context") || runner.hasHandlers("before_provider_request") ||
			runner.hasHandlers("tool_execution_end") || runner.hasHandlers("message_start");
	}

	private _captureReadEvidenceIdentity(): boolean {
		return process.platform !== "win32" && this._evidenceCompletedReads !== undefined && this.settingsManager.getEvidenceLedgerEnabled() &&
			this._toolResultPresentation?.evidenceSessionMatches(this.sessionManager.getSessionId()) === true && !this._evidenceMutableHooks();
	}

	private _checkEvidenceBranch(): void {
		const leaf = this.sessionManager.getLeafId();
		let descendant = leaf === this._evidenceLeaf;
		if (!descendant && this._evidenceLeaf !== null) {
			let entry = this.sessionManager.getLeafEntry();
			for (let i = 0; entry && i < 4096; i++) {
				if (entry.id === this._evidenceLeaf) { descendant = true; break; }
				entry = entry.parentId ? this.sessionManager.getEntry(entry.parentId) : undefined;
			}
		}
		if ((!descendant && this._evidenceLeaf !== null) || this._evidenceSessionId !== this.sessionManager.getSessionId() ||
			this.sessionManager.getCwd() !== this._cwd) this._clearEvidenceBranch();
		this._evidenceSessionId = this.sessionManager.getSessionId();
		this._evidenceLeaf = leaf;
	}

	private async _executeEvidenceTool(
		execute: AgentTool["execute"], trustedRead: boolean, callId: string, args: any,
		signal: AbortSignal | undefined, onUpdate: Parameters<AgentTool["execute"]>[3],
	): ReturnType<AgentTool["execute"]> {
		const ledger = this._evidenceLedger;
		if (!ledger) return execute(callId, args, signal, onUpdate);
		if (!this.settingsManager.getEvidenceLedgerEnabled()) {
			if (ledger.counters.entries || this._evidenceCompletedReads?.size) this._clearEvidenceBranch();
			return execute(callId, args, signal, onUpdate);
		}
		this._checkEvidenceBranch();
		if (!trustedRead) {
			this._invalidateEvidenceWorkspace();
			ledger.miss("ineligible-tool");
			return execute(callId, args, signal, onUpdate);
		}
		if (this._evidenceMutableHooks()) { ledger.miss("mutable-hook"); return execute(callId, args, signal, onUpdate); }
		const owner = this._toolResultPresentation;
		if (!owner?.evidenceSessionMatches(this.sessionManager.getSessionId())) { ledger.miss("artifact-unavailable"); return execute(callId, args, signal, onUpdate); }
		if (process.platform === "win32") {
			ledger.miss("uncertain-identity");
			ledger.counters.realReadExecutions++;
			return execute(callId, args, signal, onUpdate);
		}
		if (!args || args.preview || this._swarm?.host.isVerification(callId) || typeof args.path !== "string" || args.path.length > 4096 ||
			(args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 1)) ||
			(args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1)) ||
			(args.cursor !== undefined && (typeof args.cursor !== "string" || args.cursor.length > 8192)) ||
			callId.length > 256 || this._cwd.length > 4096 || this._evidenceSessionId.length > 256) {
			ledger.miss("uncertain-identity"); return execute(callId, args, signal, onUpdate);
		}
		const workspace = ledger.workspaceGeneration;
		const branch = ledger.branchGeneration;
		const sessionId = this._evidenceSessionId;
		const readPath = args.path;
		const readOffset = args.offset;
		const readLimit = args.limit;
		const readCursor = args.cursor;
		const empty = ledger.counters.entries === 0;
		const approved = empty ? undefined : peekToolPathBinding(args, "read", callId);
		let servingHit = false;
		let canonical = "";
		let canonicalCwd = "";
		let key: string | undefined;
		let relativePath = "";
		if (empty) {
			ledger.lookup("");
			ledger.miss("no-record");
		} else try {
			const selected = approved?.canonical ?? await resolveReadPathAsync(readPath, this._cwd, signal, true);
			const addressed = typeof selected === "string" ? selected : selected.path;
			const spelling = typeof selected === "string" ? approved?.spelling : selected.spelling;
			canonicalCwd = await evidenceRealpath(this._cwd);
			canonical = await evidenceRealpath(addressed);
			relativePath = relative(resolveEvidencePath(this._cwd), addressed).replaceAll(sep, "/").normalize("NFC");
			if (isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith("../") || relativePath.length > 1024 || canonical.length > 4096) {
				ledger.miss("uncertain-identity"); return execute(callId, args, signal, onUpdate);
			}
			const normalized = canonical.normalize("NFC");
			// Fixed current read schema, not a recursive serializer. null preserves
			// omitted limit semantics (including the legacy continuation notice).
			key = ledger.hashArguments(JSON.stringify(["builtin-read-v1", canonicalCwd, relativePath, normalized, readOffset ?? 1, readLimit ?? null, readCursor ?? null]));
			if (!key) { ledger.miss("uncertain-identity"); return execute(callId, args, signal, onUpdate); }
			const record = ledger.lookup(key);
			if (record) {
				const referenceTokens = record.referenceTokens;
				const budgetTokens = callId === record.sourceToolCallId ? undefined : owner.getEvidenceBudgetTokens();
				let miss: import("./evidence-ledger.ts").EvidenceMissReason | undefined;
				if (callId === record.sourceToolCallId) miss = "source-call-id-reused";
				else if (record.sessionId !== sessionId || record.cwd !== canonicalCwd || record.branchGeneration !== branch) miss = "branch/session/cwd";
				else if (record.workspaceGeneration !== workspace) miss = "workspace-generation";
				else if (record.relativePath !== relativePath) miss = "args-mismatch";
				else if (record.fileRevision && !this._resourceLoader.getExtensions().runtime.nativeFiles?.hasRevision(record.fileRevision, canonical, sessionId)) miss = "file-generation";
				else if (referenceTokens === undefined || !Number.isSafeInteger(referenceTokens) || referenceTokens < 1 || !Number.isSafeInteger(record.modelTokens) ||
					referenceTokens >= record.modelTokens || budgetTokens === undefined || referenceTokens > budgetTokens) miss = "not-beneficial";
				else {
					// Access policy is never cached. File mismatch precedes G2 hashing.
					await evidenceAccess(addressed, evidenceFsConstants.R_OK);
					const info = await evidenceStat(canonical, ledger.statOptions);
					const sameTarget = await evidenceRealpath(addressed) === canonical;
					this._checkEvidenceBranch();
					if (!hasPreciseReadIdentity(info)) miss = "uncertain-identity";
					else if (!sameTarget || record.canonicalPath !== canonical || record.fileGeneration !== readFileGeneration(info)) {
						miss = "file-generation";
						ledger.counters.hashSkippedFileGenerationMisses++;
					} else if (!owner.hasResidentEvidenceArtifact(record.sourceToolCallId, record.resultHandle)) {
						miss = "artifact-unavailable";
						ledger.counters.hashSkippedNonresidentArtifactMisses++;
					} else if (!signal?.aborted && ledger.workspaceGeneration === workspace && ledger.branchGeneration === branch && !this._evidenceMutableHooks() &&
						args.path === readPath && args.offset === readOffset && args.limit === readLimit && args.cursor === readCursor) {
						const reference = formatEvidenceReference(record);
						const content: TextContent[] = [{ type: "text", text: spelling === undefined ? reference : reference + "\n" + formatReadPathNotice(spelling) }];
						const cost = estimateToolOutputTokens(content).estimatedTokens;
						if ((spelling === undefined && cost !== referenceTokens) || cost >= record.modelTokens || cost > budgetTokens) miss = "not-beneficial";
						else {
							const scans = owner.counters.artifactIntegrityScans;
							const valid = owner.validateEvidenceArtifact(record.sourceToolCallId, record.resultHandle, this.agent.state.messages, record.blocks, record.chars, record.sourceGeneration);
							const added = owner.counters.artifactIntegrityScans - scans;
							ledger.counters.g2ArtifactIntegrityScans += added;
							ledger.counters.g2ArtifactIntegrityBytes += added * record.artifactBytes;
							if (valid) {
								// Snapshot only the generated block/text identities, not a source or owner.
								Object.defineProperty(content[0], LIVE_READ_EVIDENCE, { value: content[0].text });
								Object.defineProperty(content, LIVE_READ_EVIDENCE, { value: content[0] });
								servingHit = true;
								if (consumeToolPathBinding(args, "read", callId) !== approved) throw new Error("[POLICY_BLOCKED] Authorized tool path changed");
								ledger.hit(record.modelTokens - cost);
								return { content, details: undefined };
							}
							miss = added ? "source-not-active" : "artifact-unavailable";
						}
					} else miss = "workspace-generation";
				}
				ledger.invalidate(key);
				ledger.miss(miss);
			} else ledger.miss("no-record");
		} catch (error) {
			// A rejected grant must never fall through to an unbound disk read.
			if (servingHit) throw error;
			if (key) ledger.invalidate(key); else ledger.clear();
			ledger.miss("uncertain-identity");
			return execute(callId, args, signal, onUpdate);
		}
		ledger.counters.realReadExecutions++;
		if (args.path !== readPath || args.offset !== readOffset || args.limit !== readLimit || args.cursor !== readCursor) return execute(callId, args, signal, onUpdate);
		const result = await execute(callId, args, signal, onUpdate);
		this._checkEvidenceBranch();
		const identity = (result as typeof result & { [READ_EVIDENCE_IDENTITY]?: ValidatedReadIdentity })[READ_EVIDENCE_IDENTITY];
		const fileRevision = (result as typeof result & { [NATIVE_FILE_REVISION]?: string })[NATIVE_FILE_REVISION];
		if (empty && identity?.precise) {
			canonical = identity.canonicalPath;
			canonicalCwd = identity.canonicalWorkspace;
			relativePath = relative(resolveEvidencePath(this._cwd), identity.addressedPath).replaceAll(sep, "/").normalize("NFC");
			if (isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith("../") || relativePath.length > 1024 ||
				canonical.length > 4096 || canonicalCwd.length > 4096 || canonicalCwd.length === 0) return result;
			key = ledger.hashArguments(JSON.stringify(["builtin-read-v1", canonicalCwd, relativePath, canonical.normalize("NFC"), readOffset ?? 1, readLimit ?? null, readCursor ?? null]));
		}
		if (key && identity?.precise && !signal?.aborted && !this._evidenceMutableHooks() &&
			ledger.workspaceGeneration === workspace && ledger.branchGeneration === branch &&
			identity.canonicalPath === canonical && this._evidenceCompletedReads && this._evidenceCompletedReads.size < 128) {
			const scope = ledger.hashScope(JSON.stringify([sessionId, canonicalCwd, canonical, identity.fileGeneration, workspace, branch, "read-policy-v1"]));
			const bytes = 2048 + 2 * (canonical.length + identity.fileGeneration.length + identity.location.length + relativePath.length + canonicalCwd.length + sessionId.length);
			const duplicate = this._evidenceCompletedReads.get(callId);
			if (duplicate) {
				this._evidenceCompletedReads.delete(callId);
				this._evidenceCompletedBytes -= duplicate.artifactBytes;
				return result;
			}
			if (scope && identity.location.length <= 8192 && this._evidenceCompletedBytes + bytes <= 64 * 1024) {
				const receipt: EvidenceRecordV1 = { version: 1, evidenceId: ledger.nextEvidenceId(), toolKind: "builtin-read", canonicalArgsHash: key,
					sourceGeneration: 0,
					scopeFingerprint: scope, resultHandle: "", sourceToolCallId: callId, relativePath, location: identity.location,
					createdTurn: this.agent.state.messages.length, workspaceGeneration: workspace, branchGeneration: branch,
					canonicalPath: canonical, fileGeneration: identity.fileGeneration, fileRevision, sessionId, cwd: canonicalCwd,
					blocks: 0, chars: 0, artifactBytes: bytes, modelTokens: 0 };
				this._evidenceCompletedReads.set(callId, receipt);
				this._evidenceCompletedBytes += bytes;
			}
		}
		return result;
	}

	private _admitCompletedReadEvidence(message: Extract<AgentMessage, { role: "toolResult" }>, expectedGeneration?: number): void {
		const receipt = this._evidenceCompletedReads?.get(message.toolCallId);
		if (!receipt) return;
		this._evidenceCompletedReads!.delete(message.toolCallId);
		this._evidenceCompletedBytes -= receipt.artifactBytes;
		const ledger = this._evidenceLedger;
		const owner = this._toolResultPresentation;
		if (expectedGeneration === undefined || owner?.getResidentEvidenceGeneration(message.toolCallId) !== expectedGeneration) return;
		if (!ledger || !owner?.evidenceSessionMatches(this.sessionManager.getSessionId()) || receipt.sessionId !== this.sessionManager.getSessionId() || message.isError || this._evidenceMutableHooks() ||
			!this.settingsManager.getEvidenceLedgerEnabled()) return;
		const blocks = receipt.fileRevision ? 2 : 1;
		if (message.content.length !== blocks || (receipt.fileRevision && !this._resourceLoader.getExtensions().runtime.nativeFiles?.hasRevision(receipt.fileRevision, receipt.canonicalPath, receipt.sessionId))) return;
		let chars = 0;
		for (let index = 0; index < blocks; index++) {
			const block = message.content[index];
			if (block?.type !== "text" || block.text.length < 1) return;
			chars += block.text.length;
		}
		if (chars > 64 * 1024) return;
		const descriptor = owner.issueEvidenceArtifact(message.toolCallId, this.agent.state.messages, blocks, chars);
		if (!descriptor) return;
		const budgetTokens = owner.getEvidenceBudgetTokens();
		if (budgetTokens === undefined) return;
		ledger.admit({ ...receipt, resultHandle: descriptor.id, sourceGeneration: owner.getResidentEvidenceGeneration(message.toolCallId)!, blocks, chars,
			artifactBytes: descriptor.bytes, modelTokens: owner.getResidentEvidenceModelTokens(message.toolCallId) ?? 0 }, budgetTokens);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		if (this._operationDisposed) return;
		const preservePlanSelection = options?.activeToolNames === undefined &&
			this._resourceLoader.getExtensions().runtime.executionBoundary.getToolSelectionMode() === "plan";
		this._clearEvidenceBranch();
		if (this.settingsManager.getEvidenceLedgerEnabled() && !this._evidenceLedger) {
			this._evidenceLedger = new EvidenceLedger();
			this._evidenceCompletedReads = new Map();
			this._evidenceSessionId = this.sessionManager.getSessionId();
		this._evidenceLeaf = this.sessionManager.getLeafId();
		}
		const previousToolRegistry = this._toolRegistry;
		const previousActiveToolNames = this._swarm?.selection ?? this.getActiveToolNames();
		const allowedToolNames = this._allowedToolNames;
		const excludedToolNames = this._excludedToolNames;
		const selection = this._toolSelection;
		const isAllowedTool = (name: string): boolean =>
			(name !== "read_media" || !excludedToolNames?.has("read") && !selection?.excludes("read")) &&
			(name === CODEMODE_NAME ? !allowedToolNames || allowedToolNames.size > 0 : !allowedToolNames || allowedToolNames.has(name)) && !excludedToolNames?.has(name) && (!selection || selection.allows(name));

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const nativePolicy = this._resourceLoader.getExtensions().runtime.nativePermissions;
		const allCustomTools: RegisteredTool[] = [];
		const control = this._swarm?.host.definition;
		if (control && isAllowedTool(control.name)) allCustomTools.push({ definition: control,
			sourceInfo: createSyntheticSourceInfo("<builtin:swarm>", { source: "builtin" }) });
		for (const tool of registeredTools) {
			if (nativePolicy && !nativePolicy.supports(tool.definition)) continue;
			if (tool.definition.name === CODEMODE_NAME) throw new Error("codemode is a reserved built-in orchestration tool");
			if (!this._mcpEnabled && tool.definition.requiresMcp) continue;
			if (isAllowedTool(tool.definition.name)) allCustomTools.push(tool);
		}
		for (const definition of this._customTools) {
			if (nativePolicy && !nativePolicy.supports(definition)) continue;
			if (definition.name === CODEMODE_NAME) throw new Error("codemode is a reserved built-in orchestration tool");
			if (!this._mcpEnabled && definition.requiresMcp) continue;
			if (!isAllowedTool(definition.name)) continue;
			allCustomTools.push({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			});
		}
		const definitionRegistry = new Map<string, RegisteredTool>();
		for (const [name, definition] of this._baseToolDefinitions) {
			if (nativePolicy && !nativePolicy.supports(definition)) continue;
			if (!isAllowedTool(name)) continue;
			definitionRegistry.set(name, {
				definition,
				sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
			});
		}
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, tool);
		}
		this._toolDefinitions = definitionRegistry;
		if (this._operationOptions) {
			const definition = this._baseToolDefinitions.get("write");
			if (definition) {
				const gate = this._operationGate ?? this._executeOperationWrite.bind(this);
				if (bindOperationWrite(definition, gate)) this._operationGate = gate;
			}
		}
		const toolPromptSnippets = new Map<string, string>();
		const toolPromptGuidelines = new Map<string, string[]>();
		for (const { definition } of definitionRegistry.values()) {
			const snippet = this._normalizePromptSnippet(definition.promptSnippet);
			if (snippet) toolPromptSnippets.set(definition.name, snippet);
			const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
			if (guidelines.length > 0) toolPromptGuidelines.set(definition.name, guidelines);
		}
		this._toolPromptSnippets = toolPromptSnippets;
		this._toolPromptGuidelines = toolPromptGuidelines;
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const registeredBuiltInTools: RegisteredTool[] = [];
		for (const definition of this._baseToolDefinitions.values()) {
			if (nativePolicy && !nativePolicy.supports(definition)) continue;
			if (!isAllowedTool(definition.name)) continue;
			registeredBuiltInTools.push({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<builtin:${definition.name}>`, { source: "builtin" }),
			});
		}
		const wrappedBuiltInTools = wrapRegisteredTools(registeredBuiltInTools, runner);
		if (this._operationOptions) this._operationToolExecute = wrappedBuiltInTools.find(tool => tool.name === "write")?.execute;
		for (const tool of wrappedBuiltInTools) {
			const executionPath = this._resourceLoader.getExtensions().runtime.parentExecution ? undefined : getBuiltinExecutionPath(tool.name, this._cwd);
			if (executionPath) tool.executionPath = executionPath;
		}

		const toolRegistry = new Map<string, AgentTool>();
		for (const tool of wrappedBuiltInTools) toolRegistry.set(tool.name, tool);
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		// Ordinary tools are reachable only through the Codemode gateway; if it is excluded they stay direct.
		const gateway = toolRegistry.has(CODEMODE_NAME);
		for (const tool of toolRegistry.values()) {
			if (DIRECT_CONTROL_NAMES.has(tool.name)) tool.modelOnly = true;
			tool.modelExposure = gateway && nestedAllowed(tool) ? "nested" : undefined;
		}
		if (this._evidenceLedger) {
			for (const tool of toolRegistry.values()) {
				const definition = this._baseToolDefinitions.get(tool.name);
				// Only a locally constructed built-in definition and its exact final
				// registry object qualify. Overrides and custom name shadowing fail.
				const trustedRead = !this._baseToolsOverride && tool.name === "read" &&
					definitionRegistry.get(tool.name)?.definition === definition && wrappedBuiltInTools.includes(tool);
				if (trustedRead && definition) (definition as typeof definition & { [READ_EVIDENCE_CAPTURE]?: () => boolean })[READ_EVIDENCE_CAPTURE] = this._captureReadEvidenceIdentity.bind(this);
				const execute = tool.execute;
				// Lifecycle-created adapter, never a closure created by lookup.
				tool.execute = (callId, args, signal, onUpdate, executionContext) => executionContext
					? execute(callId, args, signal, onUpdate, executionContext)
					: this._executeEvidenceTool(execute, trustedRead, callId, args, signal, onUpdate);
			}
		}
		if (control) for (const tool of wrappedBuiltInTools) this._wrapSwarmWorkspace(tool);
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames: string[] = [];
		const requestedActiveToolNames = options?.activeToolNames ?? previousActiveToolNames;
		for (const name of requestedActiveToolNames) {
			if (isAllowedTool(name)) nextActiveToolNames.push(name);
		}

		if (!preservePlanSelection && selection) {
			for (const toolName of this._toolRegistry.keys()) {
				if (toolName === "powershell" && !this.isPowerShellAvailable()) continue;
				if (selection.adds(toolName)) nextActiveToolNames.push(toolName);
			}
		}
		if (preservePlanSelection) {
			// Registration updates definitions, but must not broaden Plan's published
			// selection. Still replace active wrappers and rebuild their descriptions below.
		} else if (allowedToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (selection && toolName === "powershell" && !this.isPowerShellAvailable()) continue;
				if (allowedToolNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousToolRegistry.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		const uniqueActiveToolNames: string[] = [];
		const seenActiveToolNames = STRING_SET_POOL.acquire();
		try {
			for (const name of nextActiveToolNames) {
				if (seenActiveToolNames.has(name)) continue;
				seenActiveToolNames.add(name);
				uniqueActiveToolNames.push(name);
			}
		} finally {
			STRING_SET_POOL.release(seenActiveToolNames);
		}
		this.setActiveToolsByName(uniqueActiveToolNames);
	}

	private _wrapSwarmWorkspace(tool: AgentTool): void {
		const execute = tool.execute;
		const localShell = !this._workspaceSandbox && (tool.name === "bash" || tool.name === "powershell");
		tool.execute = async (id, input, signal, onUpdate, context) => {
			const host = this._swarm?.host;
			const exclusive = tool.name === "bash" && !!this.settingsManager.getShellCommandPrefix();
			if (host && localShell && (input as { background?: boolean })?.background === true) {
				// The tool call returns a receipt. The task owns its queue ticket, process and lease.
				bindShellFamily(input).workspace = {
					signal: host.signal, swarm: this._swarm?.interactive,
					acquire: taskSignal => host.acquireTool(id, tool.name, input, exclusive, taskSignal),
					assertCurrent: () => host.assertActive(),
					cleanupFailed: () => { this._unconfirmedSwarmShell = true; host.revoke(); },
				};
				return execute(id, input, signal, onUpdate, context);
			}
			const access = host?.acquireTool(id, tool.name, input, exclusive, signal);
			const waited = access instanceof Promise;
			const release = waited ? await access : access;
			let family: ShellFamilyOwner | undefined;
			try {
				if (waited) {
					signal?.throwIfAborted();
					host!.assertActive();
				}
				if (host && localShell) {
					family = bindShellFamily(input);
					signal = host.memberCommandSignal(id, signal, exclusive);
				}
				const result = await execute(id, input, signal, onUpdate, context);
				if (family?.unconfirmed) throw Error("[SHELL_CLEANUP_UNCONFIRMED] Swarm shell cleanup failed. Inspect prior effects.");
				host?.workspaceResult(id, tool.name, result.details);
				return result;
			} finally {
				if (family?.unconfirmed) this._unconfirmedSwarmShell = true;
				if (this._unconfirmedSwarmShell || this._workspaceSandbox?.cleanupUnconfirmed) host?.revoke();
				release?.();
			}
		};
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		this._restoreCodemodeStore();
		const previousProtectedDefinition = this._operationOptions && this._baseToolDefinitions.get("write");
		if (previousProtectedDefinition) retireOperationWrite(previousProtectedDefinition);
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const powershellPath = this.settingsManager.getPowerShellPath();
		let baseToolDefinitions: Record<string, ToolDefinition>;
		const parentExecution = this._resourceLoader.getExtensions().runtime.parentExecution;
		if (parentExecution) {
			baseToolDefinitions = parentExecution.definitions();
		} else if (this._baseToolsOverride) {
			baseToolDefinitions = {};
			const overrideNames = Object.keys(this._baseToolsOverride);
			for (let index = 0; index < overrideNames.length; index++) {
				const name = overrideNames[index]!;
				setOwnProperty(
					baseToolDefinitions,
					name,
					createToolDefinitionFromAgentTool(this._baseToolsOverride[name]!),
				);
			}
		} else {
			baseToolDefinitions = createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages, isVerification: id => this._swarm?.host.isVerification(id) === true },
					mediaUsage: this._mediaUsage,
					bash: { commandPrefix: shellCommandPrefix, shellPath },
					powershell: {
						powershellPath,
					state: this._powerShellToolState,
					onConfirmed: async (config) => {
						await persistPowerShellConfirmed(this.settingsManager, config);
					},
					onUnavailable: async (_error, config) => {
						await persistPowerShellUnavailable(this.settingsManager, config);
							const active = this.getActiveToolNames();
							if (active.includes("powershell")) {
								const remaining: string[] = [];
								for (const name of active) {
									if (name !== "powershell") remaining.push(name);
								}
								this.setActiveToolsByName(remaining);
							}
						},
					},
				});
		}

		if (!parentExecution && !this._baseToolsOverride && !this._workspaceSandbox) this._resourceLoader.getExtensions().runtime.nativeFiles?.install(baseToolDefinitions,
			!this._allowedToolNames || this._allowedToolNames.has("edit") || this._allowedToolNames.has("write") || this._allowedToolNames.has("file_batch"), this._operationOptions !== undefined);
		if (this._workspaceSandbox) baseToolDefinitions = this._workspaceSandbox.install(baseToolDefinitions);
		if (this._workspaceSandbox && !this._baseToolsOverride) this._resourceLoader.getExtensions().runtime.nativeFiles?.installResultTool(baseToolDefinitions);
		if (parentExecution && !Object.hasOwn(baseToolDefinitions, "file_result")) this._resourceLoader.getExtensions().runtime.nativeFiles?.installResultTool(baseToolDefinitions);
		if (Object.hasOwn(baseToolDefinitions, CODEMODE_NAME)) throw new Error("codemode is a reserved built-in orchestration tool");
		baseToolDefinitions[CODEMODE_NAME] = this._codemode.definition;
		const nativeTasks = this._resourceLoader.getExtensions().runtime.nativeTasks;
		if (nativeTasks && !Object.hasOwn(baseToolDefinitions, "tasks")) baseToolDefinitions.tasks = nativeTasks.definition;
		const baseToolDefinitionMap = new Map<string, ToolDefinition>();
		const baseToolNames = Object.keys(baseToolDefinitions);
		for (let index = 0; index < baseToolNames.length; index++) {
			const name = baseToolNames[index]!;
			baseToolDefinitionMap.set(name, baseToolDefinitions[name]!);
			this._resourceLoader.getExtensions().runtime.nativePermissions?.registerDefinition(baseToolDefinitions[name]!);
		}
		this._baseToolDefinitions = baseToolDefinitionMap;

		const extensionsResult = this._resourceLoader.getExtensions();
		extensionsResult.runtime.openSubagentExecution = this._openSubagentExecution;
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
			this._extensionRunnerOptions,
		);
		const boundary = extensionsResult.runtime.executionBoundary, runner = this._extensionRunner;
		this.agent.runControl = boundary;
		boundary.register("agent-session", {
			revoke: () => {
				if (boundary.requiresUserInput) this._interactionPaused = true;
				if (this._isAgentRunActive) this._agentRunAbortRequested = true;
				this.abortRetry();
				this.agent.abort();
				this._autoCompactionAbortController?.abort(boundary.signal.reason);
				this._compactionAbortController?.abort(boundary.signal.reason);
				this._branchSummaryAbortController?.abort(boundary.signal.reason);
				for (const controller of this._bashAbortControllers) controller.abort(boundary.signal.reason);
			},
			drain: async () => {
				await boundary.waitForPreparations();
				await this.waitForIdle();
				await runner.drainExecution();
				if (boundary.isDisposed) await this._workspaceSandbox?.close();
				else await this._workspaceSandbox?.drain();
				if (this._unconfirmedBashOwners.size || this._unconfirmedSwarmShell) throw new Error("[SHELL_CLEANUP_UNCONFIRMED] A command backend did not confirm process-family cleanup; execution remains closed.");
				if (this.isCompacting || this.isBashRunning) throw new Error("Independent session work has not stopped; execution remains closed.");
			},
		});
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: [...getDefaultToolNames(), ...(nativeTasks ? ["tasks"] : []), ...(extensionsResult.runtime.nativeFiles ? ["copy", "delete", "move", "file_batch", "file_result"] : [])];
		const requestedActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		const powerShellAvailable = this.isPowerShellAvailable();
		const baseActiveToolNames: string[] = [];
		for (const name of requestedActiveToolNames) {
			if (name !== "powershell" || powerShellAvailable) baseActiveToolNames.push(name);
		}
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		const requiresUserInput = this.requiresUserInput;
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		await this.settingsManager.reload();
		if ((this.settingsManager.getExecutionEnvironment() === "sandbox") !== Boolean(this._workspaceSandbox))
			throw new Error("Execution environment changes require a new session runtime");
		await initializePowerShellPersistence(this.settingsManager);
		hydratePowerShellToolState(this.settingsManager, this._powerShellToolState);
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		this._workspaceSandbox = this._createWorkspaceSandbox?.();
		this._buildRuntime({
			activeToolNames: this.getActiveToolNames(),
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});
		if (requiresUserInput) await this._resourceLoader.getExtensions().runtime.executionBoundary.pauseForUser();

		const hasBindings =
			this._extensionUIContext ||
			this._extensionCommandContextActions ||
			this._extensionShutdownHandler ||
			this._extensionErrorListener;
		if (hasBindings) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload", mcpEnabled: this._mcpEnabled });
			await this.extendResourcesFromExtensions("reload");
		}
	}

	private _restoreCodemodeStore(): void {
		const branch = this.sessionManager.getBranch();
		let value: unknown;
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index]!;
			if (entry.type === "custom" && entry.customType === CODEMODE_STORE_ENTRY) {
				const data = entry.data as { version?: unknown; values?: unknown } | undefined;
				if (data?.version === 1) value = data.values;
				break;
			}
		}
		try { this._codemode.restoreStore(value); }
		catch (error) { this._codemode.failStoreRestore(error); }
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		if (message.errorMessage?.includes("Image submission blocked:")) return false;
		if (isRequestBudgetBlock(message.errorMessage) || isAutoCompactionBlock(message.errorMessage)) return false;
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, this.model?.contextWindow ?? 0)) return false;
		return isAnthropicSchemaRetry(message) || isRetryableAssistantError(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		if (isAnthropicSchemaRetry(message)) this._anthropicSchemaRetryModel = message.model;
		const delayMs = retryDelayMs(settings.baseDelayMs, this._retryAttempt);

		// Listeners can cancel synchronously from auto_retry_start.
		this._retryAbortController = new AbortController();
		try {
			this._emit({
				type: "auto_retry_start",
				attempt: this._retryAttempt,
				maxAttempts: settings.maxRetries,
				delayMs,
				errorMessage: message.errorMessage || "Unknown error",
			});

			// Remove error message from agent state (keep in session for history)
			const messages = this.agent.state.messages;
			if (messages.length > 0 && messages[messages.length - 1].role === "assistant") {
				this.agent.state.messages = messages.slice(0, -1);
				this._rebuildToolResultUiCanonicalIndex();
			}

			await sleep(delayMs, this._retryAbortController.signal);
		} catch (error) {
			if (!this._retryAbortController.signal.aborted) throw error;
			// Aborted during sleep - emit end event so UI can clean up
			const attempt = this._retryAttempt;
			this._resetRetry();
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt,
				finalError: "Retry cancelled",
				cancelled: true,
			});
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		if (this._isAgentRunActive && this._retryAbortController) this._agentRunAbortRequested = true;
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		if (this._workspaceSandbox) throw new Error("[SANDBOX_UNSUPPORTED] Bash is unavailable in Windows sandbox mode; use the PowerShell 7 tool or the interactive command entry.");
		const policy = this._resourceLoader.getExtensions().runtime.nativePermissions;
		if (policy) {
			const input = { command, cwd: this._cwd };
			const id = options?.id ?? "direct-user-command";
			const permission = await policy.authorize({ type: "tool_call", toolName: "bash", toolCallId: id, input },
				this._extensionRunner.createContext(), this._baseToolDefinitions.get("bash"), true);
			try { permission.consume(input, id, "bash"); } finally { permission.release(); }
		}
		const boundary = this._resourceLoader.getExtensions().runtime.executionBoundary;
		boundary.assertCurrent();
		if (this._bashAbortControllers.size + this._unconfirmedBashOwners.size >= 8) throw new Error("Too many owned independent commands; cleanup is required.");
		const operations = options?.operations ?? createLocalBashOperations({ shellPath: this.settingsManager.getShellPath() });
		boundary.beginPreparation();
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);
		const swarm = this._swarm?.host;
		let release: (() => void) | undefined;
		let dispatched = false;
		try {
			const prefix = this.settingsManager.getShellCommandPrefix();
			release = swarm?.enterParent("bash", { command }, !!prefix || !!options?.operations);
			if (this._evidenceLedger) this._invalidateEvidenceWorkspace();
			const resolvedCommand = prefix ? `${prefix}\n${command}` : command;
			dispatched = true;
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				operations,
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
					managedProcessFamily: true,
				},
			);

			if (result.processCleanup !== "complete") this._unconfirmedBashOwners.set(abortController, operations);
			this.recordBashResult(command, result, options);
			return result;
		} catch (error) {
			if (dispatched && shellProcessResultFromError(error)?.processCleanup !== "complete")
				this._unconfirmedBashOwners.set(abortController, operations);
			throw error;
		} finally {
			if (this._unconfirmedBashOwners.has(abortController)) swarm?.revoke();
			release?.();
			this._bashAbortControllers.delete(abortController);
			boundary.endPreparation();
		}
	}

	/** Interactive ! entry uses the current environment's shell; explicit Bash APIs retain Bash semantics. */
	executeShellCommand(command: string, onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations }): Promise<BashResult> {
		return this._workspaceSandbox ? this.executeWorkspacePowerShell(command, onChunk, options) : this.executeBash(command, onChunk, options);
	}
	private async executeWorkspacePowerShell(command: string, onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations }): Promise<BashResult> {
		if (options?.operations) throw new Error("[SANDBOX_UNSUPPORTED] Custom host command operations cannot enter a workspace sandbox");
		const runtime = this._resourceLoader.getExtensions().runtime, boundary = runtime.executionBoundary;
		const definition = this._workspaceSandbox!.definition("powershell")!, input = { command }, id = options?.id ?? "direct-user-command";
		const ctx = this._extensionRunner.createContext(), controller = new AbortController();
		boundary.assertCurrent(); boundary.beginPreparation(); this._bashAbortControllers.add(controller);
		let release: (() => void) | undefined;
		try {
			const permission = await runtime.nativePermissions!.authorize({ type: "tool_call", toolName: "powershell", toolCallId: id, input }, ctx, definition, true);
			try {
				permission.consume(input, id, "powershell", controller.signal);
				release = this._swarm?.host.enterParent("powershell", input);
				const toolResult = await definition.execute(id, input, controller.signal, undefined, ctx);
				const facts = readShellExecution(toolResult.details); let output = "";
				for (const block of toolResult.content) if (block.type === "text") output += block.text;
				output = sanitizeBinaryOutput(stripAnsi(output));
				if (toolResult.isError && (!facts || facts.observationError || facts.exitCode === 0)) throw new Error(output);
				const result: BashResult = { output, exitCode: facts?.observationError ? undefined : facts?.exitCode ?? undefined, cancelled: controller.signal.aborted || facts?.termination === "timeout",
					truncated: facts?.output.tailTruncated ?? false, processCleanup: "complete" };
				onChunk?.(output); this._emit({ type: "bash_execution_update", id: options?.id, delta: output });
				this.recordBashResult(command, result, options); return result;
			} finally { permission.release(); }
		} finally {
			// The sandbox retains its failed process owner. Retire before any queued worker can take this lease.
			if (this._workspaceSandbox?.cleanupUnconfirmed) this._swarm?.host.revoke();
			release?.();
			this._bashAbortControllers.delete(controller);
			boundary.endPreparation();
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			// Add to agent state immediately
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		const reason = new DOMException("This operation was aborted", "AbortError"); reason.stack = "AbortError: This operation was aborted";
		for (const abortController of this._bashAbortControllers) {
			abortController.abort(reason);
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			// Add to agent state
			this.agent.state.messages.push(bashMessage);

			// Save to session
			this.sessionManager.appendMessage(bashMessage);
		}

		this._pendingBashMessages = [];
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		const boundary = this._resourceLoader.getExtensions().runtime.executionBoundary;
		const codexOwner = this._resourceLoader.getExtensions().runtime.codexDispatch.owner;
		const originalModel = this.model, originalSessionId = this.sessionManager.getSessionId(), originalRunner = this._extensionRunner;
		const codexGeneration = codexOwner.generation;
		boundary.assertCurrent();
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}

		const oldLeafId = this.sessionManager.getLeafId();

		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) throw new Error(`Entry ${targetId} not found`);
		const newLeafId = treeNavigationLeafId(targetEntry);
		if (targetId === oldLeafId && newLeafId === targetId) return { cancelled: false };
		if (options.summarize && !this.model) throw new Error("No model available for summarization");

		// Collect entries to summarize (from old leaf to common ancestor)
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			newLeafId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		if (this.isCompacting) throw new Error("Another session summary is still running.");
		const generation = boundary.beginPreparation();
		this._branchSummaryAbortController = new AbortController();

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: this._branchSummaryAbortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			boundary.assertCurrent(generation);
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const model = this.model!;
				const assertCurrent = this._createSummarizationGuard(model, this._branchSummaryAbortController.signal);
				const { model: requestModel, apiKey, headers, env } = await this._getSummarizationRequestAuth(model);
				assertCurrent();
				const auth = Object.freeze({ model: requestModel, apiKey,
					headers: headers ? Object.freeze({ ...headers }) : undefined,
					env: env ? Object.freeze({ ...env }) : undefined });
				boundary.assertCurrent(generation);
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					model: requestModel,
					thinkingLevel: this.thinkingLevel,
					apiKey,
					headers,
					env,
					signal: this._branchSummaryAbortController.signal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					maxTokens: branchSummarySettings.maxTokens,
					streamFn: this._createSummarizationStream?.(auth, assertCurrent) ?? this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Determine the new leaf position based on target type
			boundary.assertCurrent(generation);
			if (this.model !== originalModel || this.sessionManager.getSessionId() !== originalSessionId || this._extensionRunner !== originalRunner || codexOwner.generation !== codexGeneration) {
				throw new Error("Tree navigation belongs to a stale model or transport generation");
			}
			codexOwner.revoke();
			const drainedGeneration = codexOwner.generation;
			await codexOwner.drain();
			boundary.assertCurrent(generation);
			if (this.model !== originalModel || this.sessionManager.getSessionId() !== originalSessionId || this._extensionRunner !== originalRunner || codexOwner.generation !== drainedGeneration) {
				throw new Error("Tree navigation changed while transport cleanup was pending");
			}
			this._branchSummaryAbortController.signal.throwIfAborted();
			let editorText: string | undefined;
			if (targetEntry.type === "message" && targetEntry.message.role === "user") {
				editorText = contentText(targetEntry.message.content, "");
			} else if (targetEntry.type === "custom_message") {
				editorText = contentText(targetEntry.content, "");
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update agent state
			const sessionContext = this.sessionManager.buildSessionContext();
			this._clearEvidenceBranch();
			this._toolResultPresentation?.clearProjectionRecords();
			this.agent.state.messages = sessionContext.messages;
			this._rebuildToolResultUiCanonicalIndex();

			// Emit session_tree event
			this._restoreCodemodeStore();
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			this._branchSummaryAbortController = undefined;
			boundary.endPreparation();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();
		const entries = this.sessionManager.getEntries();
		for (const usage of getUnboundCompactionLedgerUsages(entries)) addUsageToTotals(usageTotals, usage);

		for (const entry of entries) {
			if ((entry.type === "branch_summary" || entry.type === "compaction" || entry.type === "usage") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				...(usageTotals.cacheUnreportedInput ? { cacheUnreportedInput: usageTotals.cacheUnreportedInput } : {}),
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		const estimate = estimateCompactionAwareContextTokens(this._compactionHistory(), this.messages, model);
		const percent = (estimate.tokens / contextWindow) * 100;
		const autoCompactionPercentage = this.settingsManager.getAutoCompactionPercentage(model.provider, model.id);

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
			autoCompactionPercentage,
			autoCompactionThreshold: getAutoCompactionThreshold(contextWindow, autoCompactionPercentage),
			autoCompactionEnabled: this.autoCompactionEnabled,
			source: estimate.source,
			epochVerified: estimate.epochVerified,
			automaticCompactionBlocked: estimate.paidBoundaryPending ? "paid-boundary-uncommitted" : undefined,
		};
	}

	/** Request setup after extension transforms: only the exact current-epoch response
	 * can supply usage. Foreign/copied history is estimated, never trusted by timestamp.
	 * No checkpoint returns undefined; unavailable/foreign usage returns null.
	 * No array, payload or callback is materialized or cached.
	 */
	getRequestUsageEpoch(messages: AgentMessage[], selectedSuffix = false): AssistantMessage | null | undefined {
		const model = this.model;
		let checkpoint = false, current: AssistantMessage | undefined;
		let entry = this.sessionManager.getLeafEntry();
		while (entry) {
			if (entry.type === "compaction") { checkpoint = true; break; }
			if (!current && entry.type === "message" && entry.message.role === "assistant" && entry.message.usage) {
				const message = entry.message;
				const tokens = calculateContextTokens(message.usage, message.api);
				if (model && message.provider === model.provider && message.model === model.id && message.api === model.api && message.stopReason !== "error" && message.stopReason !== "aborted" && Number.isFinite(tokens) && tokens > 0) current = message;
			}
			entry = entry.parentId ? this.sessionManager.getEntry(entry.parentId) : undefined;
		}
		if (!checkpoint) return undefined;
		if (!current) return null;
		const currentIndex = messages.indexOf(current);
		const canonical = this.agent.state.messages;
		const offset = selectedSuffix ? canonical.indexOf(current) - currentIndex : 0;
		if (currentIndex < 0 || offset < 0 || canonical.indexOf(current) !== currentIndex + offset) return null;
		for (let index = 0; index < currentIndex; index++) if (messages[index] !== canonical[index + offset]) return null;
		return current;
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string): Promise<string> {
		const configuredThemeName = this.settingsManager.getTheme();
		const themeName = configuredThemeName && getThemeByName(configuredThemeName) ? configuredThemeName : undefined;

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) => this.getToolRenderers(name),
			getToolDefinition: (name) => this.getToolDefinition(name),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		const filePath = resolvePath(
			outputPath ?? `session-${new Date().toISOString().replace(SESSION_EXPORT_TIMESTAMP_PATTERN, "-")}.jsonl`,
			process.cwd(),
		);
		const dir = dirname(filePath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionManager.getSessionId(),
			timestamp: new Date().toISOString(),
			cwd: this.sessionManager.getCwd(),
		};

		const branchEntries = this.sessionManager.getBranch();
		const lines = [JSON.stringify(header)];

		// Re-chain parentIds to form a linear sequence
		let prevId: string | null = null;
		for (const entry of branchEntries) {
			const linear = { ...entry, parentId: prevId };
			lines.push(JSON.stringify(linear));
			prevId = entry.id;
		}

		writeFileSync(filePath, `${lines.join("\n")}\n`);
		return filePath;
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of last assistant message.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip aborted messages with no content
				if (msg.stopReason === "aborted" && msg.content.length === 0) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
