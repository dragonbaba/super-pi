import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	InputContent,
	Message,
	Model,
	SimpleStreamOptions,
	Tool,
	ToolResultMessage,
	Usage,
} from "@super-pi/ai";
import type { Static, TSchema } from "typebox";

/**
 * Stream function used by the agent loop. `Models.streamSimple` satisfies
 * this shape.
 *
 * Contract:
 * - Must not throw or return a rejected promise for request/model/runtime failures.
 * - Must return an AssistantMessageEventStream.
 * - Failures must be encoded in the returned stream via protocol events and a
 *   final AssistantMessage with stopReason "error" or "aborted" and errorMessage.
 */
export type StreamFn = (
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/**
 * Configuration for how tool calls from a single assistant message are executed.
 *
 * - "sequential": each tool call is prepared, executed, and finalized before the next one starts.
 * - "parallel": tool calls are prepared sequentially, then allowed tools execute concurrently.
 *   `tool_execution_end` is emitted in tool completion order after each tool is finalized,
 *   while tool-result message artifacts are emitted later in assistant source order.
 */
export type ToolExecutionMode = "sequential" | "parallel";

/** Authenticated filesystem scope used to schedule potentially conflicting tools safely. */
export interface ToolExecutionPath {
	access: "read" | "write";
	cwd: string;
	argument: string;
	defaultPath?: string;
}

/**
 * Controls how many queued user messages are injected when the agent loop reaches a queue drain point.
 *
 * - "all": drain and inject every queued message at that point.
 * - "one-at-a-time": drain and inject only the oldest queued message, leaving the rest queued for later drain points.
 */
export type QueueMode = "all" | "one-at-a-time";

/** A single tool call content block emitted by an assistant message. */
export type AgentToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }> & {
	/** Host-side request for risk review; never grants permission or changes tool arguments. */
	review?: boolean;
};

/**
 * Result returned from `beforeToolCall`.
 *
 * Returning `{ block: true }` prevents the tool from executing. The loop emits an error tool result instead.
 * `reason` becomes the text shown in that error result. If omitted, a default blocked message is used.
 */
export interface BeforeToolCallResult {
	/** @internal Invocation-only, deny-monotonic authorization; never a wire field. */
	finalAuthorization?: ToolInvocationAuthorization;
	block?: boolean;
	reason?: string;
	/** Machine-readable refusal metadata; kept out of the model-facing reason text. */
	details?: unknown;
	/**
	 * Hint that the agent should stop after the current tool batch when this call is blocked.
	 * Early termination only happens when every finalized tool result in the batch sets this to true.
	 */
	terminate?: boolean;
}

/** @internal Consumed synchronously immediately before invocation, then released.
 * Checks may only deny; successful consumption returns a bounded primitive view,
 * never the publicly mutable input. The runner requires agreement and creates
 * the private Bash invocation container. No hook, UI or async work is allowed.
 */
export interface ToolInvocationAuthorization {
	/** @internal Exactly one guard may own the terminal authority check. It
	 * consumes and releases itself synchronously after all auxiliary callbacks. */
	readonly finalAuthority?: true;
	consume(args: unknown, toolCallId: string, toolName: string, signal?: AbortSignal): unknown;
	release(): void;
}

/**
 * Partial override returned from `afterToolCall`.
 *
 * Merge semantics are field-by-field:
 * - `content`: if provided, replaces the tool result content array in full
 * - `details`: if provided, replaces the tool result details value in full
 * - `isError`: if provided, replaces the tool result error flag
 * - `usage`: if provided, replaces the tool result usage
 * - `terminate`: if provided, replaces the early-termination hint
 *
 * Omitted fields keep the original executed tool result values.
 * There is no deep merge for `content`, `details`, or `usage`.
 */
export interface AfterToolCallResult {
	/** Trusted host observation provenance; separate from the tool's execution receipt. */
	observationFailure?: NestedObservationFailure;
	content?: InputContent[];
	details?: unknown;
	isError?: boolean;
	/** Usage from the final tool execution itself, if available. Not used for main LLM context accounting. */
	usage?: Usage;
	/**
	 * Hint that the agent should stop after the current tool batch.
	 * Early termination only happens when every finalized tool result in the batch sets this to true.
	 */
	terminate?: boolean;
}

/** Context passed to `beforeToolCall`. */
export interface BeforeToolCallContext {
	/** Host-owned association for a call made by an orchestration tool. */
	parentToolCallId?: string;
	/**
	 * Nested calls only: `performance.now()` when the orchestrator issued the call. Serialized
	 * siblings reach this hook after earlier calls finish; compare with this, not hook order.
	 */
	nestedIssuedAt?: number;
	/** The assistant message that requested the tool call. */
	assistantMessage: AssistantMessage;
	/** The raw tool call block from `assistantMessage.content`. */
	toolCall: AgentToolCall;
	/** Validated tool arguments for the target tool schema. */
	args: unknown;
	/** Current agent context at the time the tool call is prepared. */
	context: AgentContext;
}

/** Context passed to `afterToolCall`. */
export interface AfterToolCallContext {
	/** Nested results are not themselves model-visible transcript messages. */
	parentToolCallId?: string;
	/** The assistant message that requested the tool call. */
	assistantMessage: AssistantMessage;
	/** The raw tool call block from `assistantMessage.content`. */
	toolCall: AgentToolCall;
	/** Validated tool arguments for the target tool schema. */
	args: unknown;
	/** The executed tool result before any `afterToolCall` overrides are applied. */
	result: AgentToolResult<any>;
	/** Whether the executed tool result is currently treated as an error. */
	isError: boolean;
	/** Current agent context at the time the tool call is finalized. */
	context: AgentContext;
}

/** Context passed to `shouldStopAfterTurn`. */
export interface ShouldStopAfterTurnContext {
	/** The assistant message that completed the turn. */
	message: AssistantMessage;
	/** Tool result messages passed to the preceding `turn_end` event. */
	toolResults: ToolResultMessage[];
	/** Current agent context after the turn's assistant message and tool results have been appended. */
	context: AgentContext;
	/** Messages that this loop invocation will return if it exits at this point. Prompt runs include the initial prompt messages; continuation runs do not include pre-existing context messages. */
	newMessages: AgentMessage[];
}

/** Replacement runtime state used by the agent loop before starting another provider request. */
export interface AgentLoopTurnUpdate {
	/** Context for the next provider request. */
	context?: AgentContext;
	/** Model for the next provider request. */
	model?: Model<any>;
	/** Thinking level for the next provider request. */
	thinkingLevel?: ThinkingLevel;
}

export interface PrepareNextTurnContext extends ShouldStopAfterTurnContext {}

/** Optional low-cost counters used by structural hot-path tests and benchmarks. */
export interface AgentEventInstrumentation {
	onAssistantSnapshot?: () => void;
	onPendingToolMetadata?: (pending: number) => void;
	onToolProgressPending?: (toolCallId: string, pending: 0 | 1) => void;
	/** Test hook invoked after a progress drain settles but before its bookkeeping is cleared. */
	onToolProgressDrainSettled?: (toolCallId: string) => void;
}

/** Immutable host metadata describing tool-argument changes represented by one coalesced message snapshot. */
export interface AgentChangedToolUpdate {
	readonly toolCallId: string;
	readonly contentIndex: number;
	readonly phase: "start" | "delta" | "end";
	readonly generation: string | number | undefined;
	readonly finalized: boolean;
}

/** Session-owned stop state; cancellation and explicit resume belong to that lifecycle owner. */
export interface AgentRunControl { readonly requiresUserInput: boolean; }

/** Per-request view before extension context hooks. Never persisted or sent to providers. */
export interface RequestProjection {
	readonly source: AgentMessage[];
	projected: AgentMessage[];
	/** The host will run context hooks once it knows which history this route can use. */
	deferContext?: boolean;
}

export interface AgentLoopConfig extends SimpleStreamOptions {
	/** Request setup only. The returned handle belongs to this dispatch, never to Agent state. */
	prepareModelRequest?: (messages: AgentMessage[], model: Model<Api>, options: SimpleStreamOptions, stream: StreamFn, projection?: RequestProjection) =>
		Promise<{ messages: AgentMessage[]; history?: Context["responsesHistory"]; stream: StreamFn }>;
	runControl?: AgentRunControl;
	model: Model<any>;
	/** Current authorized tools, re-read before a queued nested call executes. */
	getCurrentTools?: () => readonly AgentTool<any>[];
	eventInstrumentation?: AgentEventInstrumentation;

	/**
	 * Converts AgentMessage[] to LLM-compatible Message[] before each LLM call.
	 *
	 * Each AgentMessage must be converted to a UserMessage, AssistantMessage, or ToolResultMessage
	 * that the LLM can understand. AgentMessages that cannot be converted (e.g., UI-only notifications,
	 * status messages) should be filtered out.
	 *
	 * Request preparation may reject when required messages cannot fit safely.
	 * Agent preserves prior tool outcomes and delivers a separate run failure;
	 * low-level loop callers must handle rejection. Never discard required results
	 * or repeat a completed tool as a conversion fallback.
	 *
	 * @example
	 * ```typescript
	 * convertToLlm: (messages) => messages.flatMap(m => {
	 *   if (m.role === "custom") {
	 *     // Convert custom message to user message
	 *     return [{ role: "user", content: m.content, timestamp: m.timestamp }];
	 *   }
	 *   if (m.role === "notification") {
	 *     // Filter out UI-only messages
	 *     return [];
	 *   }
	 *   // Pass through standard LLM messages
	 *   return [m];
	 * })
	 * ```
	 */
	convertToLlm: AgentLlmConverter;

	/**
	 * Optional transform applied to the context before `convertToLlm`.
	 *
	 * Use this for operations that work at the AgentMessage level:
	 * - Context window management (pruning old messages)
	 * - Injecting context from external sources
	 *
	 * Contract: must not throw or reject. Return the original messages or another
	 * safe fallback value instead.
	 *
	 * @example
	 * ```typescript
	 * transformContext: async (messages) => {
	 *   if (estimateTokens(messages) > MAX_TOKENS) {
	 *     return pruneOldMessages(messages);
	 *   }
	 *   return messages;
	 * }
	 * ```
	 */
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal, projection?: RequestProjection) => Promise<AgentMessage[]>;

	/**
	 * Resolves an API key dynamically for each LLM call.
	 *
	 * Useful for short-lived OAuth tokens (e.g., GitHub Copilot) that may expire
	 * during long-running tool execution phases.
	 *
	 * Contract: must not throw or reject. Return undefined when no key is available.
	 */
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;

	/**
	 * Called after each turn fully completes and `turn_end` has been emitted.
	 *
	 * If it returns true, the loop emits `agent_end` and exits before polling steering or follow-up queues,
	 * without starting another LLM call. The current assistant response and any tool executions finish normally.
	 *
	 * Use this to request a graceful stop after the current turn, e.g. before context gets too full.
	 *
	 * Contract: must not throw or reject. Throwing interrupts the low-level agent loop without producing a normal event sequence.
	 */
	shouldStopAfterTurn?: (context: ShouldStopAfterTurnContext) => boolean | Promise<boolean>;

	/**
	 * Called after `turn_end` and before the loop decides whether another provider request should start.
	 * Return replacement context/model/thinking state to affect the next turn in this run.
	 * Return undefined to keep using the current context/config.
	 */
	prepareNextTurn?: (
		context: PrepareNextTurnContext,
	) => AgentLoopTurnUpdate | undefined | Promise<AgentLoopTurnUpdate | undefined>;

	/**
	 * Returns steering messages to inject into the conversation mid-run.
	 *
	 * Called after the current assistant turn finishes executing its tool calls, unless `shouldStopAfterTurn` exits first.
	 * If messages are returned, they are added to the context before the next LLM call.
	 * Tool calls from the current assistant message are not skipped.
	 *
	 * Use this for "steering" the agent while it's working.
	 *
	 * Contract: must not throw or reject. Return [] when no steering messages are available.
	 */
	getSteeringMessages?: () => Promise<AgentMessage[]>;

	/** A queue owner can defer taking a batch until turn_start subscribers have settled. */
	hasQueuedInput?: (queue: "steering" | "followUp") => boolean;

	/** Refresh request-only instructions when a queued user message is admitted, never on tool continuations. */
	queuedUserSystemPrompt?: () => string | undefined;

	/**
	 * Returns follow-up messages to process after the agent would otherwise stop.
	 *
	 * Called when the agent has no more tool calls and no steering messages.
	 * If messages are returned, they're added to the context and the agent
	 * continues with another turn.
	 *
	 * Use this for follow-up messages that should wait until the agent finishes.
	 *
	 * Contract: must not throw or reject. Return [] when no follow-up messages are available.
	 */
	getFollowUpMessages?: () => Promise<AgentMessage[]>;

	/**
	 * Tool execution mode.
	 * - "sequential": execute tool calls one by one
	 * - "parallel": preflight tool calls sequentially, then execute allowed tools concurrently;
	 *   emit `tool_execution_end` in tool completion order after each tool is finalized,
	 *   then emit tool-result message artifacts later in assistant source order
	 *
	 * Default: "parallel"
	 */
	toolExecution?: ToolExecutionMode;

	/**
	 * Called before a tool is executed, after arguments have been validated.
	 *
	 * Return `{ block: true }` to prevent execution. The loop emits an error tool result instead.
	 * A blocked result can also set `terminate: true` to participate in the batch early-termination rule.
	 * The hook receives the agent abort signal and is responsible for honoring it.
	 */
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;

	/**
	 * Called after a tool finishes executing, before `tool_execution_end` and tool-result message events are emitted.
	 *
	 * Return an `AfterToolCallResult` to override parts of the executed tool result:
	 * - `content` replaces the full content array
	 * - `details` replaces the full details payload
	 * - `isError` replaces the error flag
	 * - `usage` replaces the tool result usage
	 * - `terminate` replaces the early-termination hint
	 *
	 * Any omitted fields keep their original values. No deep merge is performed.
	 * The hook receives the agent abort signal and is responsible for honoring it.
	 */
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
}

/** Converts agent messages while optionally receiving the exact request envelope. */
export type AgentLlmConverter = (
	messages: AgentMessage[],
	systemPrompt?: string,
	tools?: AgentTool<any>[],
	model?: Model<Api>,
	/** Effective caller output ceiling, before context clamping. */
	maxTokens?: number,
	history?: Context["responsesHistory"],
) => Message[] | Promise<Message[]>;

/**
 * Thinking/reasoning level for models that support it.
 * Note: "xhigh" and "max" are only supported by selected model families. Use model
 * thinking-level metadata from @super-pi/ai to detect support for a concrete model.
 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

/**
 * Extensible interface for custom app messages.
 * Apps can extend via declaration merging:
 *
 * @example
 * ```typescript
 * declare module "@mariozechner/agent" {
 *   interface CustomAgentMessages {
 *     artifact: ArtifactMessage;
 *     notification: NotificationMessage;
 *   }
 * }
 * ```
 */
export interface CustomAgentMessages {
	// Empty by default - apps extend via declaration merging
}

/**
 * AgentMessage: Union of LLM messages + custom messages.
 * This abstraction allows apps to add custom message types while maintaining
 * type safety and compatibility with the base LLM messages.
 */
export type AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages];

/**
 * Public agent state.
 *
 * `tools` and `messages` use accessor properties so implementations can copy
 * assigned arrays before storing them.
 */
export interface AgentState {
	/** System prompt sent with each model request. */
	systemPrompt: string;
	/** Active model used for future turns. */
	model: Model<any>;
	/** Requested reasoning level for future turns. */
	thinkingLevel: ThinkingLevel;
	/** Available tools. Assigning a new array copies the top-level array. */
	set tools(tools: AgentTool<any>[]);
	get tools(): AgentTool<any>[];
	/** Cached provider declarations, revalidated against `tools` on read; callable tools remain in tools. */
	readonly modelTools?: AgentTool<any>[];
	/** Conversation transcript. Assigning a new array copies the top-level array. */
	set messages(messages: AgentMessage[]);
	get messages(): AgentMessage[];
	/**
	 * True while the agent is processing a prompt or continuation.
	 *
	 * This remains true until awaited `agent_end` listeners settle.
	 */
	readonly isStreaming: boolean;
	/** Partial assistant message for the current streamed response, if any. */
	readonly streamingMessage?: AgentMessage;
	/** Tool call ids currently executing. */
	readonly pendingToolCalls: ReadonlySet<string>;
	/** Error message from the most recent failed or aborted assistant turn, if any. */
	readonly errorMessage?: string;
}

/** Final or partial result produced by a tool. */
export interface AgentToolResult<T> {
  /** Preserve structured outcomes when an operation failed or partially committed. */
  isError?: boolean;
	/** Content returned to the model. */
	content: InputContent[];
	/** Arbitrary structured details for logs or UI rendering. */
	details: T;
	/** Usage from the final tool execution itself, if available. Not used for main LLM context accounting. */
	usage?: Usage;
	/** Names of tools introduced by this result and available from this transcript point onward. */
	addedToolNames?: string[];
	/**
	 * Hint that the agent should stop after the current tool batch.
	 * Early termination only happens when every finalized tool result in the batch sets this to true.
	 */
	terminate?: boolean;
}

/**
 * Callback used by tools to stream partial execution updates.
 *
 * The callback is scoped to the current `execute()` invocation. Calls made after
 * the tool promise settles are ignored.
 *
 * Calling the callback directly publishes on a bounded latest-value lane. Rapid
 * calls may be coalesced before they reach Agent subscribers.
 *
 * Use `await onUpdate.awaited(partialResult)` for lossless, serial delivery with
 * backpressure. A tool must await each call before publishing the next update to
 * receive the lossless guarantee.
 */
export interface AgentToolUpdateCallback<T = any> {
	(partialResult: AgentToolResult<T>): void;
	awaited(partialResult: AgentToolResult<T>): Promise<void>;
}

/** End-event delivery failure for a child that had already finished. Set only by the agent loop. */
export interface NestedObservationFailure {
	/** The tool's own outcome before the failure was folded into `isError`. */
	readonly executionIsError: boolean;
	/** The `[TOOL_OBSERVATION_FAILED]` notice also placed first in `content`. */
	readonly error: string;
}

/** A child result. With `observationFailure`, `isError` is true so callers still report a failure. */
export interface NestedToolResultMessage extends ToolResultMessage {
	observationFailure?: NestedObservationFailure;
	/** Agent-owned evidence that execute was never entered; never copied from tool details/results. */
	executionStatus?: "not_executed";
}

/** Tool definition used by the agent runtime. */
export interface AgentToolExecutionContext {
	readonly parentToolCallId: string;
	/** Executes through the current run's hooks. expectedTool pins a late resolution across queueing. */
	callTool(name: string, args: Record<string, unknown>, options?: { allowFailure?: boolean; review?: boolean; expectedTool?: AgentTool<any> }): Promise<NestedToolResultMessage>;
	/**
	 * Tools of the active turn context (the live tools when there is none). These host objects never
	 * enter the sandbox. Later live changes are not reflected here; authorize a name with findTool().
	 */
	getTools(): readonly AgentTool<any>[];
	/** The tool a nested call to this name would run now, or undefined; never allocates. */
	findTool(name: string): AgentTool<any> | undefined;
	/** Stop admitting children, cancel unawaited work and wait for final facts. Returns whether any unhandled child failed. */
	finish(ordinaryFailuresHandled?: boolean): Promise<boolean>;
}

/** Tool definition used by the agent runtime. */
export interface AgentTool<TParameters extends TSchema = TSchema, TDetails = any> extends Tool<TParameters> {
	/** Host capability: executes the session-managed shell launch protocol. Omission means unsupported. */
	supportsManagedBackground?: boolean;
	/** Host-only bounded instructions for on-demand documentation; never an inline provider description. */
	fullDescription?: string;
	/** Documentation for structured output, separate from the script-visible result wrapper. */
	outputSchema?: Record<string, unknown>;
	/** Human-readable label for UI display. */
	label: string;
	/**
	 * Optional compatibility shim for raw tool-call arguments before schema validation.
	 * Must return an object that matches `TParameters`.
	 */
	prepareArguments?: (args: unknown) => Static<TParameters>;
	/**
	 * Synchronous, side-effect-free input checks after final authorization, before execute.
	 * Arguments have passed schema validation. Throwing retains the normal result hooks.
	 * Must not perform I/O or mutate arguments; use execute for state-dependent checks.
	 */
	validateInput?(args: Static<TParameters>): void;
	/** Execute the tool call. Throw on failure instead of encoding errors in `content`. */
	execute: (
		toolCallId: string,
		params: Static<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails>,
		executionContext?: AgentToolExecutionContext,
	) => Promise<AgentToolResult<TDetails>>;
	/**
	 * Per-tool execution mode override.
	 * - "sequential": this tool must execute one at a time with other tool calls.
	 * - "parallel": this tool can execute concurrently with other tool calls.
	 *
	 * If omitted, the default execution mode applies.
	 */
	/** Requires a user answer before replanning the rest of this response. */
	interactionBoundary?: boolean;
	/** Host capability: this tool may orchestrate bounded, non-recursive child calls. */
	orchestration?: boolean;
	/** Control tools must be called directly by the model, never from a script. */
	modelOnly?: boolean;
	/** Nested-only tools remain callable through an orchestration context. */
	modelExposure?: "nested";
	executionMode?: ToolExecutionMode;
	/** Filesystem path metadata used to serialize overlapping reads and writes. */
	executionPath?: ToolExecutionPath;
}

/** Context snapshot passed into the low-level agent loop. */
export interface AgentContext {
	/** System prompt included with the request. */
	systemPrompt: string;
	/** Transcript visible to the model. */
	messages: AgentMessage[];
	/** Tools available for this run. */
	tools?: AgentTool<any>[];
	/** Optional precomputed model-facing subset; used only while it still matches `tools`. */
	modelTools?: AgentTool<any>[];
}

/**
 * Events emitted by the Agent for UI updates.
 *
 * `agent_end` is the last event emitted for a run, but awaited `Agent.subscribe()`
 * listeners for that event are still part of run settlement. The agent becomes
 * idle only after those listeners finish.
 */
export type AgentEvent =
	// Agent lifecycle
	| { type: "agent_start" }
	| { type: "agent_end"; messages: AgentMessage[]; requiresUserInput?: boolean }
	// Turn lifecycle - a turn is one assistant response + any tool calls/results
	| { type: "turn_start" }
	| { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
	// Message lifecycle - emitted for user, assistant, and toolResult messages
	| { type: "message_start"; message: AgentMessage }
	// Only emitted for assistant messages during streaming
	| {
			type: "message_update";
			message: AgentMessage;
			assistantMessageEvent: AssistantMessageEvent;
			/** Host-only, flush-scoped metadata; records are cloned and frozen before observer delivery. */
			changedToolUpdates?: readonly AgentChangedToolUpdate[];
	  }
	| { type: "message_end"; message: AgentMessage }
	// Tool execution lifecycle
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any; parentToolCallId?: string }
	| { type: "tool_execution_update"; toolCallId: string; toolName: string; args: any; partialResult: any; parentToolCallId?: string }
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; result: any; isError: boolean; durationMs?: number; parentToolCallId?: string };
