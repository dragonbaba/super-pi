/**
 * Custom OpenAI Responses streaming implementation.
 *
 * Bridges Pi's stream API to OpenAI's Responses WebSocket transport, while also
 * handling HTTP fallback, incremental continuation, and remote-compaction-aware
 * input replay.
 */
import { createHash } from "node:crypto";
import { addAbortListener, setMaxListeners } from "node:events";
import {
  assertResponsesAudio,
  audioErrorMessage,
  hasAudioHistory,
  projectAudioHistory,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type Usage,
  type StreamFunction,
} from "@super-pi/ai";
import { loadOpenAIResponsesProtocol, streamSimpleOpenAIResponses } from "@super-pi/ai/compat";
import { loadConfig } from "./config.ts";
import { unknownText } from "./text.ts";
import { requestScope } from "./request-scope.ts";
import {
  isDirectOpenAIResponsesModel,
  modelKey,
} from "./openai.ts";
import {
  type ResponsesToolDefinition,
  isResponseObject,
  OpenAIWebSocketManager,
  type OpenAIWebSocketEvent,
  type OpenAIWebSocketManagerOptions,
  type ResponseObject,
} from "./openai-ws-connection.ts";
import {
  buildAssistantMessageWithZeroUsage,
  buildStreamErrorAssistantMessage,
} from "./stream-message-shared.ts";
import {
  buildCodexWebSocketHeaders,
} from "./remote-compaction.ts";
import { CompactionState } from "./state.ts";

type WsSession = {
  requestScope?: string;
  manager: OpenAIWebSocketManager;
  modelKey: string;
  lastContextLength: number;
  lastRequestKey?: string;
  lastSuccessfulResponseId?: string;
  lastSuccessfulServiceTier?: WsOptions["serviceTier"];
  warmUpAttempted: boolean;
  broken: boolean;
};

const WARM_UP_TIMEOUT_MS = 8000;

type AssistantMessageEventStreamLike = {
  push(event: AssistantMessageEvent): void;
  end(result?: AssistantMessage): void;
  result(): Promise<AssistantMessage>;
  [Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent>;
};

type WsTransport = "sse" | "websocket" | "auto";
type ResponsesModel = Model<"openai-responses">;
type ModelDescriptor = { api: string; provider: string; id: string };
type WsOptions = SimpleStreamOptions & {
  openaiWsWarmup?: unknown;
  topP?: number;
  toolChoice?: unknown;
  serviceTier?: "auto" | "default" | "flex" | "priority" | "fast";
  reasoningSummary?: "auto" | "concise" | "detailed" | null;
  text?: Record<string, unknown>;
};

function applyServiceTierPricing(
  usage: Usage,
  modelInfo: ModelDescriptor,
  serviceTier: "auto" | "default" | "flex" | "priority" | "fast" | undefined,
): void {
  const priorityMultiplier = modelInfo.id === "gpt-5.5" ? 2.5 : 2;
  const multiplier = serviceTier === "flex" ? 0.5 : serviceTier === "priority" || serviceTier === "fast" ? priorityMultiplier : 1;
  if (multiplier === 1) return;
  usage.cost.input *= multiplier;
  usage.cost.output *= multiplier;
  usage.cost.cacheRead *= multiplier;
  usage.cost.cacheWrite *= multiplier;
  usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}

type BuiltRequest = ReturnType<ResponsesProtocol["buildOpenAIResponsesRequestBody"]>;

class LocalAssistantMessageEventStream implements AssistantMessageEventStreamLike {
  private readonly queue: AssistantMessageEvent[] = [];
  private readonly waiting: Array<(value: IteratorResult<AssistantMessageEvent>) => void> = [];
  private done = false;
  private readonly finalResultPromise: Promise<AssistantMessage>;
  private resolveFinalResult!: (result: AssistantMessage) => void;

  constructor() {
    this.finalResultPromise = new Promise((resolve) => {
      this.resolveFinalResult = resolve;
    });
  }

  push(event: AssistantMessageEvent): void {
    if (this.done) return;
    if (event.type === "done") {
      this.done = true;
      this.resolveFinalResult(event.message);
    } else if (event.type === "error") {
      this.done = true;
      this.resolveFinalResult(event.error);
    }
    const waiter = this.waiting.shift();
    if (waiter) {
      waiter({ value: event, done: false });
      return;
    }
    this.queue.push(event);
  }

  end(result?: AssistantMessage): void {
    this.done = true;
    if (result) this.resolveFinalResult(result);
    while (this.waiting.length > 0) {
      const waiter = this.waiting.shift();
      waiter?.({ value: undefined as unknown as AssistantMessageEvent, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
        continue;
      }
      if (this.done) return;
      const result = await new Promise<IteratorResult<AssistantMessageEvent>>((resolve) => {
        this.waiting.push(resolve);
      });
      if (result.done) return;
      yield result.value;
    }
  }

  result(): Promise<AssistantMessage> {
    return this.finalResultPromise;
  }
}

function createEventStream(): AssistantMessageEventStream {
  return typeof createAssistantMessageEventStream === "function"
    ? createAssistantMessageEventStream()
    : (new LocalAssistantMessageEventStream() as unknown as AssistantMessageEventStream);
}

function asResponsesModel(model: Model<any>): ResponsesModel {
  return model as ResponsesModel;
}

function getModelDescriptor(model: { api: string; provider: string; id: string }): ModelDescriptor {
  return { api: model.api, provider: model.provider, id: model.id };
}

function responseFromEvent(event: OpenAIWebSocketEvent): ResponseObject | undefined {
  const response = (event as { response?: unknown }).response;
  return isResponseObject(response) ? response : undefined;
}

function eventString(event: OpenAIWebSocketEvent, key: string): string | undefined {
  const value = (event as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

type InputProof = { items: number; hash: string };
type ResponsesProtocol = Awaited<ReturnType<typeof loadOpenAIResponsesProtocol>>;
type ResponsesEventSource = Extract<Parameters<ResponsesProtocol["processResponsesStream"]>[0], Function>;
type WireEvent = Parameters<Parameters<ResponsesEventSource>[0]["processEvent"]>[0];

// Hash only the canonical input sequence. No response bodies or tool outputs
// are kept alive by continuation metadata.
function inputProof(input: unknown[], count: number, reply?: unknown[]): InputProof {
  const hash = createHash("sha256");
  for (let i = 0; i < count; i++) hash.update(JSON.stringify(input[i])).update("\n");
  if (reply) for (const item of reply) hash.update(JSON.stringify(item)).update("\n");
  return { items: count + (reply?.length ?? 0), hash: hash.digest("hex") };
}

type ReplayCursor = NonNullable<Parameters<ResponsesProtocol["streamSimple"]>[3]>;

function completedPrefix(protocol: ResponsesProtocol, model: ResponsesModel, context: Context,
  input: unknown[], reply: AssistantMessage, replay: ReplayCursor): InputProof | undefined {
  if (context.responsesHistory || hasAudioHistory(context)) return undefined;
  const response = protocol.convertAssistantResponseItems(model, reply, replay.grammarToolInputProperties, replay.messageOffset);
  return response.length ? inputProof(input, input.length, response) : undefined;
}

function continuePayload(payload: Record<string, unknown>, previousId: string | undefined, prefix?: InputProof): Record<string, unknown> {
  if (payload.previous_response_id !== undefined) throw new Error("Unowned Responses previous_response_id");
  const input = payload.input;
  if (!previousId || !prefix || !Array.isArray(input) || input.length <= prefix.items ||
    inputProof(input, prefix.items).hash !== prefix.hash) return payload;
  return { ...payload, previous_response_id: previousId, input: input.slice(prefix.items) };
}

function resolveWsTransport(options: SimpleStreamOptions | undefined): WsTransport {
  const transport = (options as { transport?: unknown } | undefined)?.transport;
  return transport === "sse" || transport === "websocket" || transport === "auto"
    ? transport
    : "auto";
}

function resolveWsWarmup(options: SimpleStreamOptions | undefined): boolean {
  const warmup = (options as WsOptions | undefined)?.openaiWsWarmup;
  return warmup === true;
}

function buildWsRequestKey(params: {
  model: Model<any>;
  context: Context;
  tools: ResponsesToolDefinition[];
  reasoning: BuiltRequest["reasoning"];
  include: BuiltRequest["include"];
  options: WsOptions | undefined;
}): string {
  return JSON.stringify({
    model: params.model.id,
    instructions: params.context.systemPrompt ?? undefined,
    tools: params.tools.length > 0 ? params.tools : undefined,
    temperature: params.options?.temperature,
    max_output_tokens: params.options?.maxTokens,
    top_p: params.options?.topP,
    tool_choice: params.options?.toolChoice,
    service_tier: params.options?.serviceTier,
    reasoning: params.reasoning,
    include: params.include,
    text: params.options?.text,
    metadata: params.options?.metadata,
  });
}

function assertWsContinuationTier(session: WsSession, previousResponseId: unknown, serviceTier: WsOptions["serviceTier"]): void {
  if (previousResponseId === undefined || previousResponseId === null) return;
  if (session.lastSuccessfulResponseId === undefined || previousResponseId !== session.lastSuccessfulResponseId ||
    serviceTier !== session.lastSuccessfulServiceTier) {
    throw new Error("OpenAI WebSocket continuation tier has no matching successful request; start a new request without the previous response ID.");
  }
}

function buildResponseCreatePayload(params: {
  model: Model<any>;
  context: Context;
  inputItems: unknown[];
  tools: ResponsesToolDefinition[];
  reasoning: BuiltRequest["reasoning"];
  include: BuiltRequest["include"];
  options: WsOptions | undefined;
}): Record<string, unknown> {
  const reasoning = params.reasoning;
  return {
    type: "response.create",
    model: params.model.id,
    store: false,
    input: params.inputItems,
    instructions: params.context.systemPrompt ?? undefined,
    tools: params.tools.length > 0 ? params.tools : undefined,
    ...(params.options?.temperature !== undefined ? { temperature: params.options.temperature } : {}),
    ...(params.options?.maxTokens !== undefined ? { max_output_tokens: params.options.maxTokens } : {}),
    ...(params.options?.topP !== undefined ? { top_p: params.options.topP } : {}),
    ...(params.options?.toolChoice !== undefined ? { tool_choice: params.options.toolChoice } : {}),
    ...(params.options?.serviceTier !== undefined ? { service_tier: params.options.serviceTier } : {}),
    ...(reasoning ? { reasoning } : {}),
    // The initial effort can differ from the active one after configuration_update.
    ...(params.include ? { include: params.include } : {}),
    ...(params.options?.text ? { text: params.options.text } : {}),
    ...(params.options?.metadata ? { metadata: params.options.metadata as Record<string, string> } : {}),
  };
}

export function isTerminalResponseEvent(event: OpenAIWebSocketEvent): boolean {
  return event.type === "response.completed" || event.type === "response.incomplete";
}

export async function runWarmUp(params: {
  manager: OpenAIWebSocketManager;
  modelId: string;
  tools: ResponsesToolDefinition[];
  instructions?: string;
  signal?: AbortSignal;
}): Promise<void> {
  if (params.signal?.aborted) throw new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`warm-up timed out after ${WARM_UP_TIMEOUT_MS}ms`));
    }, WARM_UP_TIMEOUT_MS);

    const abortHandler = () => {
      cleanup();
      reject(new Error("aborted"));
    };
    const closeHandler = (code: number, reason: string) => {
      cleanup();
      reject(new Error(`warm-up closed (code=${code}, reason=${reason || "unknown"})`));
    };
    const unsubscribe = params.manager.onMessage((event) => {
      if (isTerminalResponseEvent(event)) {
        cleanup();
        resolve();
      } else if (event.type === "response.failed") {
        cleanup();
        reject(new Error(`warm-up failed: ${responseFromEvent(event)?.error?.message ?? "Response failed"}`));
      } else if (event.type === "error") {
        cleanup();
        reject(
          new Error(
            `warm-up error: ${eventString(event, "message") ?? "Unknown error"} ` +
              `(code=${eventString(event, "code") ?? "unknown"})`,
          ),
        );
      }
    });

    const cleanup = () => {
      clearTimeout(timeout);
      params.signal?.removeEventListener("abort", abortHandler);
      params.manager.off("close", closeHandler);
      unsubscribe();
    };

    params.signal?.addEventListener("abort", abortHandler, { once: true });
    params.manager.on("close", closeHandler);
    params.manager.warmUp({
      model: params.modelId,
      tools: params.tools.length > 0 ? params.tools : undefined,
      instructions: params.instructions,
    });
  });
}

export async function prepareHttpFallbackPayload(params: {
  payload: unknown;
  captureInput?: (input: unknown[]) => void;
  payloadModel: Model<any>;
  model: Model<any>;
  context: Context;
  originalOnPayload?: SimpleStreamOptions["onPayload"];
  requestAuth?: Parameters<NonNullable<SimpleStreamOptions["onPayload"]>>[2];
  remoteCompactionState: ReturnType<CompactionState["getRemoteCompactionState"]>;
  continuationState: ReturnType<CompactionState["getContinuationState"]>;
}): Promise<unknown> {
  const patched = (await params.originalOnPayload?.(params.payload, params.payloadModel, params.requestAuth)) ?? params.payload;
  if (!patched || typeof patched !== "object") return patched;
  const { previous_response_id, ...body } = patched as Record<string, unknown>;
  if (hasAudioHistory(params.context)) return body;
  if (previous_response_id !== undefined) throw new Error("Unowned Responses previous_response_id");
  if (params.context.responsesHistory || params.remoteCompactionState) return body;
  if (Array.isArray(body.input)) params.captureInput?.(body.input);
  const previous = params.continuationState;
  if (!previous || previous.modelKey !== modelKey(params.model)) return body;
  return continuePayload(body, previous.responseId, previous.prefix);
}

async function fallbackToHttp(
  state: CompactionState,
  model: ResponsesModel,
  context: Context,
  options: SimpleStreamOptions | undefined,
  eventStream: AssistantMessageEventStreamLike,
  allowContinuation: boolean,
): Promise<void> {
  const sessionId = options?.sessionId;
  const scope = requestScope(model, options?.apiKey, options?.headers);
  const remote = sessionId ? state.getRemoteCompactionState(sessionId) : undefined;
  const continuation = sessionId ? state.getContinuationState(sessionId) : undefined;
  const remoteCompactionState = scope !== undefined && remote?.requestScope === scope ? remote : undefined;
  const continuationState = scope !== undefined && continuation?.requestScope === scope ? continuation : undefined;
  const originalOnPayload = options?.onPayload;
  if (sessionId) {
    state.setTransportContextState(sessionId, {
      modelKey: modelKey(model),
      contextLength: context.messages.length + 1,
      requestScope: scope,
    });
  }
  const protocol = await loadOpenAIResponsesProtocol();
  options?.signal?.throwIfAborted();
  const replay: ReplayCursor = { messageOffset: 0 };
  let fullInput: unknown[] | undefined;
  let usedPreviousResponseId = false;
  const mergedOptions = {
    ...options,
    onPayload: async (payload: unknown, payloadModel: Model<any>) => {
      const prepared = await prepareHttpFallbackPayload({
        payload,
        payloadModel,
        model,
        context,
        originalOnPayload,
        captureInput: input => { fullInput = input; },
        requestAuth: options,
        remoteCompactionState,
        continuationState: allowContinuation ? continuationState : undefined,
      });
      usedPreviousResponseId = !!(prepared as { previous_response_id?: string } | undefined)?.previous_response_id;
      return prepared;
    },
  } satisfies SimpleStreamOptions;
  const httpStream = protocol.streamSimple(model, context, mergedOptions, replay);
  for await (const event of httpStream) {
    if (event.type === "done" && event.message.responseId && sessionId && fullInput && scope) {
      state.setContinuationState(sessionId, {
        responseId: event.message.responseId, modelKey: modelKey(model), updatedAt: Date.now(),
        requestScope: scope, contextLength: context.messages.length + 1,
        usedPreviousResponseId, prefix: completedPrefix(protocol, model, context, fullInput, event.message, replay),
      });
    }
    eventStream.push(event);
  }
}

export interface OpenAIResponsesTransportOwner {
  readonly state: CompactionState;
  readonly streamSimple: StreamFunction<Api, SimpleStreamOptions>;
  readonly pendingRequests: number;
  readonly queuedSessions: number;
  readonly connections: number;
  resume(): void;
  resetForModelChange(): void;
  revoke(): void;
  drain(): Promise<void>;
  dispose(): Promise<void>;
  releaseSession(sessionId: string | undefined): void;
}

function ignorePreviousFailure(): void {}

export function createOpenAIWebSocketStreamOwner(
  state: CompactionState,
  managerOptions: OpenAIWebSocketManagerOptions = {},
): OpenAIResponsesTransportOwner {
  const wsRegistry = new Map<string, WsSession>();
  const wsRequestTails = new Map<string, Promise<void>>();
  const pending = new Set<Promise<void>>();
  let cancellation = new AbortController();
  setMaxListeners(128, cancellation.signal);
  let accepting = true, disposed = false;
  let cleanupFailed = false;
  let cleanupFailure: unknown;
  let clearRequestShapes = false;
  let draining: Promise<void> | undefined, disposal: Promise<void> | undefined;
  function releaseWsSession(sessionId: string | undefined): void {
    if (!sessionId) return;
    const session = wsRegistry.get(sessionId);
    if (!session) return;
    try { session.manager.close(); wsRegistry.delete(sessionId); }
    catch (error) { cleanupFailed = true; cleanupFailure = error; }
  }
  function revoke(): void {
    accepting = false;
    if (!cancellation.signal.aborted) cancellation.abort(new Error("Responses owner revoked"));
    for (const sessionId of wsRegistry.keys()) releaseWsSession(sessionId);
    if (cleanupFailed) throw cleanupFailure;
  }
  async function waitForPending(): Promise<void> {
    // Admission is closed before this snapshot; tails remain until requests really settle.
    const settled = await Promise.allSettled(pending);
    state.clearLiveContinuations();
    if (clearRequestShapes) { state.clearRequestShapes(); clearRequestShapes = false; }
    for (const result of settled) if (result.status === "rejected") throw result.reason;
    if (cleanupFailed) throw cleanupFailure;
  }
  function drain(): Promise<void> {
    if (accepting) return Promise.reject(new Error("Revoke Responses owner before draining"));
    return draining ??= waitForPending().catch(error => {
      cleanupFailed = true; cleanupFailure = error; throw error;
    }).finally(() => { draining = undefined; });
  }
  const streamSimple: StreamFunction<Api, SimpleStreamOptions> = (model, context, callerOptions) => {
    if (!accepting || disposed) throw new Error("Responses owner is revoked or disposed");
    if (pending.size >= 128) throw new Error("Responses owner request queue exceeds capacity");
    const ownerSignal = cancellation.signal;
    const callerSignal = callerOptions?.signal;
    const requestCancellation = callerSignal ? new AbortController() : undefined;
    const forwardAbort = () => requestCancellation!.abort(callerSignal!.aborted ? callerSignal!.reason : ownerSignal.reason);
    const callerAbort = callerSignal ? addAbortListener(callerSignal, forwardAbort) : undefined;
    const ownerAbort = callerSignal ? addAbortListener(ownerSignal, forwardAbort) : undefined;
    const signal = requestCancellation?.signal ?? ownerSignal;
    if (callerSignal?.aborted) forwardAbort();
    const options = { ...callerOptions, signal };
    const eventStream = createEventStream();

      const run = async () => {
        signal.throwIfAborted();
        const sessionId = options?.sessionId;
        // Stream functions do not receive ExtensionContext. Session startup
        // snapshots trusted ctx.cwd config; calls without a session safely use
        // global/env config only rather than process.cwd project config.
        const cfg = sessionId ? state.getSessionConfig(sessionId) ?? loadConfig() : loadConfig();
        const modelInfo = getModelDescriptor(model);
        if (!cfg.enabled || !isDirectOpenAIResponsesModel(model)) {
          const native = streamSimpleOpenAIResponses(asResponsesModel(model), context, options);
          for await (const event of native) eventStream.push(event);
          return;
        }
        if (!cfg.usePreviousResponseId) {
          return await fallbackToHttp(state, asResponsesModel(model), context, options, eventStream, cfg.usePreviousResponseId);
        }

        const apiKey = options?.apiKey;
        const transport = resolveWsTransport(options);
        if (transport === "sse" || !sessionId || !apiKey) {
          return await fallbackToHttp(state, asResponsesModel(model), context, options, eventStream, cfg.usePreviousResponseId);
        }

        let session = wsRegistry.get(sessionId);
        const currentModelKey = modelKey(model);
        const scope = requestScope(model, apiKey, options?.headers);
        if (session && (session.modelKey !== currentModelKey || session.requestScope !== scope)) {
          releaseWsSession(sessionId);
          session = undefined;
        }
        if (!session) {
          const effectiveHeaders = new Headers(model.headers);
          for (const [name, value] of Object.entries(options?.headers ?? {})) {
            if (value === null) effectiveHeaders.delete(name);
            else effectiveHeaders.set(name, value);
          }
          for (const [name, value] of Object.entries(managerOptions.headers ?? {})) effectiveHeaders.set(name, value);
          const headers = { ...Object.fromEntries(effectiveHeaders), ...buildCodexWebSocketHeaders(sessionId) };
          const endpoint = new URL(`${(model.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "")}/responses`);
          endpoint.protocol = endpoint.protocol === "http:" ? "ws:" : "wss:";
          session = {
            manager: new OpenAIWebSocketManager({ ...managerOptions, url: managerOptions.url ?? endpoint.href, headers }),
            modelKey: currentModelKey,
            requestScope: scope,
            lastContextLength: 0,
            lastRequestKey: undefined,
            lastSuccessfulResponseId: undefined,
            lastSuccessfulServiceTier: undefined,
            warmUpAttempted: false,
            broken: false,
          };
          wsRegistry.set(sessionId, session);
        }

        if (!session.manager.isConnected() && !session.broken) {
          try {
            await session.manager.connect(apiKey);
          } catch (error) {
            try {
              session.manager.close();
            } catch {
              // ignore
            }
            session.broken = true;
            wsRegistry.delete(sessionId);
            signal.throwIfAborted();
            if (transport === "websocket") throw error;
            return await fallbackToHttp(state, asResponsesModel(model), context, options, eventStream, cfg.usePreviousResponseId);
          }
        }
        signal.throwIfAborted();

        if (session.broken || !session.manager.isConnected()) {
          if (transport === "websocket") {
            throw new Error("WebSocket session disconnected");
          }
          releaseWsSession(sessionId);
          return await fallbackToHttp(state, asResponsesModel(model), context, options, eventStream, cfg.usePreviousResponseId);
        }

        const typedOptions = options as WsOptions | undefined;
        const target = asResponsesModel(model);
        const protocol = await loadOpenAIResponsesProtocol();
        const { createGrammarToolInputProperties, buildOpenAIResponsesRequestBody, processResponsesStream } = protocol;
        signal.throwIfAborted();
        const grammar = createGrammarToolInputProperties(context.tools, target.compat?.supportsOpenAIGrammarTools ?? false);
        // WS carries its instructions separately. Use the same native tool placement
        // and history projection as HTTP, including custom tools and tool search.
        const assistantMsg = buildAssistantMessageWithZeroUsage({ model: modelInfo, content: [], stopReason: "stop" });
        const replay: ReplayCursor = { messageOffset: 0 };
        const built = buildOpenAIResponsesRequestBody(target, { ...context, systemPrompt: undefined }, {
          reasoningEffort: typedOptions?.reasoning, reasoningSummary: typedOptions?.reasoningSummary,
        }, undefined, grammar, assistantMsg, replay);
        const functionTools = built.tools ?? [];
        if (resolveWsWarmup(options) && !session.warmUpAttempted) {
          session.warmUpAttempted = true;
          try {
            await runWarmUp({
              manager: session.manager,
              modelId: model.id,
              tools: functionTools,
              instructions: context.systemPrompt ?? undefined,
              signal,
            });
          } catch {
            // best effort only
          }
        }
        signal.throwIfAborted();

        const remote = state.getRemoteCompactionState(sessionId);
        let continuation = state.getContinuationState(sessionId);
        // A cold connection/HTTP continuation has no final-tier proof in this WS owner.
        // Discard only ephemeral continuation before hooks; durable/opaque history stays intact.
        if (continuation && (session.lastSuccessfulResponseId === undefined ||
          continuation.responseId !== session.lastSuccessfulResponseId ||
          continuation.modelKey !== currentModelKey || continuation.requestScope !== scope)) {
          state.clearContinuationState(sessionId);
          continuation = undefined;
          session.lastRequestKey = undefined;
          session.lastSuccessfulResponseId = undefined;
          session.lastSuccessfulServiceTier = undefined;
          session.lastContextLength = 0;
        }
        const remoteCompactionState = scope !== undefined && remote?.requestScope === scope ? remote : undefined;
        const continuationState = scope !== undefined && continuation?.requestScope === scope ? continuation : undefined;
        const requestKey = buildWsRequestKey({
          model,
          context,
          tools: functionTools,
          reasoning: built.reasoning,
          include: built.include,
          options: typedOptions,
        });
        const incrementalAllowed = session.lastRequestKey === undefined || session.lastRequestKey === requestKey;
        // Audio projection and private checkpoint replay deliberately stay self-contained.
        const audioHistory = hasAudioHistory(context);
        const prevResponseId =
          audioHistory || context.responsesHistory || (remoteCompactionState && remoteCompactionState.modelKey === currentModelKey)
            ? undefined
            : incrementalAllowed
              ? session.lastSuccessfulResponseId
              : undefined;
        const inputItems = Array.isArray(built.input) ? built.input : [];
        const payload = buildResponseCreatePayload({
          model,
          context,
          inputItems,
          tools: functionTools,
          reasoning: built.reasoning,
          include: built.include,
          options: typedOptions,
        });

        const full = ((await options?.onPayload?.(payload, model, options)) ?? payload) as Record<string, unknown>;
        if (!Array.isArray(full.input)) throw new Error("Invalid WebSocket response input");
        const nextPayload = continuePayload(full, prevResponseId, continuationState?.prefix);
        if (assistantMsg.providerThinkingLevel !== undefined) {
          const base = nextPayload.previous_response_id ? assistantMsg.providerThinkingLevel
            : (nextPayload.reasoning as BuiltRequest["reasoning"])?.effort;
          assistantMsg.providerThinkingLevel = protocol.effectiveResponsesEffort(nextPayload.input, base);
        }
        assertResponsesAudio(model, audioHistory ? projectAudioHistory(context, model) : context, nextPayload);
        const requestServiceTier = (nextPayload as { service_tier?: WsOptions["serviceTier"] }).service_tier;
        signal?.throwIfAborted();
        assertWsContinuationTier(session, (nextPayload as { previous_response_id?: unknown }).previous_response_id, requestServiceTier);
        try {
          session.manager.send(nextPayload as Parameters<OpenAIWebSocketManager["send"]>[0]);
        } catch (error) {
          releaseWsSession(sessionId);
          signal.throwIfAborted();
          if (transport === "websocket") throw error;
          return await fallbackToHttp(state, asResponsesModel(model), context, options, eventStream, cfg.usePreviousResponseId);
        }

        eventStream.push({ type: "start", partial: assistantMsg });
        let terminal: ResponseObject | undefined;
        let completedItems = 0;
        const receive: ResponsesEventSource = parser => new Promise<void>((resolve, reject) => {
          const abortHandler = () => {
            cleanup();
            reject(new Error("aborted"));
          };
          if (signal?.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal?.addEventListener("abort", abortHandler, { once: true });

          const closeHandler = (code: number, reason: string) => {
            cleanup();
            reject(new Error(`WebSocket closed mid-request (code=${code}, reason=${reason || "unknown"})`));
          };
          session.manager.on("close", closeHandler);

          const cleanup = () => {
            signal?.removeEventListener("abort", abortHandler);
            session.manager.off("close", closeHandler);
            unsubscribe();
          };

          const unsubscribe = session.manager.onMessage((event: OpenAIWebSocketEvent) => {
            try {
              if (event.type === "response.failed" || event.type === "error") {
                cleanup();
                const failure = responseFromEvent(event)?.error;
                reject(new Error(audioErrorMessage(failure?.message ?? eventString(event, "message") ?? "WebSocket response failed", failure?.code)));
                return;
              }
              if (!isTerminalResponseEvent(event)) {
                if (event.type === "response.output_item.done") completedItems++;
                parser.processEvent(event as WireEvent);
                return;
              }
              cleanup();
              terminal = responseFromEvent(event);
              if (!terminal || !terminal.id) {
                reject(new Error(terminal?.error?.message ?? "OpenAI WebSocket response has no successful continuation boundary."));
                return;
              }
              // Some WS implementations send only the terminal output array.
              if (!completedItems) {
                for (let index = 0; index < terminal.output.length; index++)
                  parser.processEvent({ type: "response.output_item.done", output_index: index, item: terminal.output[index] } as WireEvent);
              }
              parser.processEvent(event as WireEvent);
              resolve();
            } catch (error) {
              cleanup();
              reject(error);
            }
          });
        });
        await processResponsesStream(receive, assistantMsg, eventStream, model, {
          grammarToolInputProperties: grammar,
          applyServiceTierPricing: usage => applyServiceTierPricing(usage, modelInfo, terminal?.service_tier ?? requestServiceTier),
        });
        signal.throwIfAborted();
        if (!terminal || assistantMsg.stopReason === "error" || (terminal.status !== "completed" && terminal.status !== "incomplete")) {
          assistantMsg.stopReason = "error";
          assistantMsg.errorMessage = terminal?.error?.message ?? assistantMsg.errorMessage ?? "WebSocket response failed";
          eventStream.push({ type: "error", reason: "error", error: assistantMsg });
          return;
        }
        const completedContextLength = context.messages.length + 1;
        session.lastRequestKey = requestKey;
        session.lastSuccessfulResponseId = terminal.id;
        session.lastSuccessfulServiceTier = requestServiceTier;
        session.lastContextLength = completedContextLength;
        state.setContinuationState(sessionId, {
          responseId: terminal.id, modelKey: currentModelKey, updatedAt: Date.now(), requestScope: scope,
          contextLength: completedContextLength, usedPreviousResponseId: !!nextPayload.previous_response_id,
          prefix: completedPrefix(protocol, target, context, full.input, assistantMsg, replay),
        });
        eventStream.push({ type: "done", reason: assistantMsg.stopReason as "stop" | "length" | "toolUse", message: assistantMsg });
      };

      const requestSessionId = options?.sessionId;
      const previous = requestSessionId ? wsRequestTails.get(requestSessionId) : undefined;
      const execution = (previous ?? Promise.resolve()).catch(ignorePreviousFailure).then(run);
      let tracked: Promise<void>;
      tracked = execution.catch((error) => {
        const errorMessage = error instanceof Error ? error.message : unknownText(error);
        const sessionId = options?.sessionId;
        if (sessionId) releaseWsSession(sessionId);
        const failure: AssistantMessage = buildStreamErrorAssistantMessage({ model: getModelDescriptor(model), errorMessage });
        failure.stopReason = signal.aborted ? "aborted" : "error";
        eventStream.push({
          type: "error",
          reason: signal.aborted ? "aborted" : "error",
          error: failure,
        });
        eventStream.end();
      }).finally(() => {
        callerAbort?.[Symbol.dispose]();
        ownerAbort?.[Symbol.dispose]();
        pending.delete(tracked);
        if (requestSessionId && wsRequestTails.get(requestSessionId) === tracked) wsRequestTails.delete(requestSessionId);
      });
      pending.add(tracked);
      if (requestSessionId) wsRequestTails.set(requestSessionId, tracked);

    return eventStream;
  };
  return {
    state, streamSimple, revoke, drain, releaseSession: releaseWsSession,
    get pendingRequests() { return pending.size; },
    get queuedSessions() { return wsRequestTails.size; },
    get connections() { return wsRegistry.size; },
    resetForModelChange() {
      clearRequestShapes = true;
      // A payload hook can await setModel: never wait for that containing request here.
      // The owner retains drain failure for resume/dispose and the host shutdown join.
      try { revoke(); } finally { void drain().catch(ignorePreviousFailure); }
    },
    resume() {
      if (disposed) throw new Error("Responses owner is disposed");
      if (accepting) return;
      if (pending.size || draining) throw new Error("Responses owner is still draining");
      if (cleanupFailed) throw cleanupFailure;
      cancellation = new AbortController();
      setMaxListeners(128, cancellation.signal);
      accepting = true;
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      disposal = Promise.resolve().then(drain).then(() => { state.dispose(); });
      try { revoke(); } catch { /* drain reports cleanup failure after all requests settle */ }
      return disposal;
    },
  };
}
