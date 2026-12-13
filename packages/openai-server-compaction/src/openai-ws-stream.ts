/**
 * Custom OpenAI Responses streaming implementation.
 *
 * Bridges Pi's stream API to OpenAI's Responses WebSocket transport, while also
 * handling HTTP fallback, incremental continuation, and remote-compaction-aware
 * input replay.
 */
import { randomUUID } from "node:crypto";
import { addAbortListener, setMaxListeners } from "node:events";
import {
  calculateCost,
  assertResponsesAudio,
  audioErrorMessage,
  hasAudioHistory,
  projectAudioHistory,
  responsesAudioPart,
  type AudioContent,
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type TextContent,
  type ToolCall,
  type Usage,
  type StreamFunction,
} from "@super-pi/ai";
import { streamSimpleOpenAIResponses } from "@super-pi/ai/compat";
import { loadConfig } from "./config.ts";
import { unknownText } from "./text.ts";
import { requestScope } from "./request-scope.ts";
import {
  isDirectOpenAIResponsesModel,
  modelKey,
  applyRemoteHistoryPayloadPatch,
  thinkingLevelToResponsesReasoning,
} from "./openai.ts";
import {
  type ContentPart,
  type FunctionToolDefinition,
  type InputItem,
  isResponseObject,
  OpenAIWebSocketManager,
  type OpenAIResponsesAssistantPhase,
  type OpenAIWebSocketEvent,
  type OpenAIWebSocketManagerOptions,
  type ResponseObject,
} from "./openai-ws-connection.ts";
import {
  buildAssistantMessage,
  buildAssistantMessageWithZeroUsage,
  buildStreamErrorAssistantMessage,
} from "./stream-message-shared.ts";
import {
  buildCodexWebSocketHeaders,
  normalizeResponseItemsForPrompt,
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

type AnyMessage = Message & {
  role: string;
  content: unknown;
  toolCallId?: unknown;
  toolUseId?: unknown;
  phase?: unknown;
};

type AssistantMessageWithPhase = AssistantMessage & { phase?: OpenAIResponsesAssistantPhase };
type ReplayModelInfo = ResponsesModel | { input?: ReadonlyArray<string> };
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

function extractCacheWriteTokens(response: ResponseObject): number {
  const details = response.usage?.input_tokens_details as
    | { cache_creation_tokens?: unknown; cache_write_tokens?: unknown }
    | undefined;
  if (typeof details?.cache_creation_tokens === "number" && Number.isFinite(details.cache_creation_tokens)) {
    return details.cache_creation_tokens;
  }
  return typeof details?.cache_write_tokens === "number" && Number.isFinite(details.cache_write_tokens)
    ? details.cache_write_tokens
    : 0;
}

function resolveResponsesReasoning(
  model: Model<any>,
  options: WsOptions | undefined,
): { effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh"; summary?: "auto" | "concise" | "detailed" | null } | undefined {
  if (!model.reasoning) return undefined;
  const configured = thinkingLevelToResponsesReasoning(options?.reasoning);
  if (!configured) {
    return model.provider !== "github-copilot" ? { effort: "none" } : undefined;
  }
  return {
    effort: configured.effort,
    summary: options?.reasoningSummary ?? configured.summary ?? "auto",
  };
}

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

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeAssistantPhase(value: unknown): OpenAIResponsesAssistantPhase | undefined {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

function responseFromEvent(event: OpenAIWebSocketEvent): ResponseObject | undefined {
  const response = (event as { response?: unknown }).response;
  return isResponseObject(response) ? response : undefined;
}

function eventString(event: OpenAIWebSocketEvent, key: string): string | undefined {
  const value = (event as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function encodeAssistantTextSignature(params: {
  id: string;
  phase?: OpenAIResponsesAssistantPhase;
}): string {
  return JSON.stringify({
    v: 1,
    id: params.id,
    ...(params.phase ? { phase: params.phase } : {}),
  });
}

function parseAssistantTextSignature(
  value: unknown,
): { id: string; phase?: OpenAIResponsesAssistantPhase } | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  if (!value.startsWith("{")) return { id: value };
  try {
    const parsed = JSON.parse(value) as { v?: unknown; id?: unknown; phase?: unknown };
    if (parsed.v !== 1 || typeof parsed.id !== "string") return null;
    return {
      id: parsed.id,
      ...(normalizeAssistantPhase(parsed.phase) ? { phase: normalizeAssistantPhase(parsed.phase) } : {}),
    };
  } catch {
    return null;
  }
}

function supportsImageInput(modelOverride?: ReplayModelInfo): boolean {
  return !Array.isArray(modelOverride?.input) || modelOverride.input.includes("image");
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type?: string; text?: string } => Boolean(part) && typeof part === "object")
    .filter(
      (part) =>
        (part.type === "text" || part.type === "input_text" || part.type === "output_text") &&
        typeof part.text === "string",
    )
    .map((part) => part.text as string)
    .join("");
}

function contentToOpenAIParts(content: unknown, modelOverride?: ReplayModelInfo): ContentPart[] {
  if (typeof content === "string") {
    return content ? [{ type: "input_text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];

  const includeImages = supportsImageInput(modelOverride);
  const parts: ContentPart[] = [];
  for (const part of content as Array<{
    type?: string;
    text?: string;
    data?: string;
    mimeType?: string;
    source?: unknown;
  }>) {
    if (
      (part.type === "text" || part.type === "input_text" || part.type === "output_text") &&
      typeof part.text === "string"
    ) {
      parts.push({ type: "input_text", text: part.text });
      continue;
    }
    if (part.type === "audio") {
      parts.push(responsesAudioPart(part as AudioContent));
      continue;
    }
    if (!includeImages) continue;
    if (part.type === "image" && typeof part.data === "string") {
      parts.push({
        type: "input_image",
        source: {
          type: "base64",
          media_type: part.mimeType ?? "image/jpeg",
          data: part.data,
        },
      });
      continue;
    }
    if (
      part.type === "input_image" &&
      part.source &&
      typeof part.source === "object" &&
      typeof (part.source as { type?: unknown }).type === "string"
    ) {
      parts.push({
        type: "input_image",
        source: part.source as
          | { type: "url"; url: string }
          | { type: "base64"; media_type: string; data: string },
      });
    }
  }
  return parts;
}

function parseReasoningItem(value: unknown): Extract<InputItem, { type: "reasoning" }> | null {
  if (!value || typeof value !== "object") return null;
  const record = value as {
    type?: unknown;
    content?: unknown;
    encrypted_content?: unknown;
    summary?: unknown;
  };
  if (record.type !== "reasoning") return null;
  return {
    type: "reasoning",
    ...(typeof record.content === "string" ? { content: record.content } : {}),
    ...(typeof record.encrypted_content === "string" ? { encrypted_content: record.encrypted_content } : {}),
    ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
  };
}

function parseThinkingSignature(value: unknown): Extract<InputItem, { type: "reasoning" }> | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  try {
    return parseReasoningItem(JSON.parse(value));
  } catch {
    return null;
  }
}

export function convertTools(tools: Context["tools"]): FunctionToolDefinition[] {
  if (!tools || tools.length === 0) return [];
  const converted: FunctionToolDefinition[] = [];
  for (const tool of tools) {
    converted.push({
      type: "function",
      name: tool.name,
      description: typeof tool.description === "string" ? tool.description : undefined,
      // onPayload is allowed to mutate the request. Give it a complete
      // request-local schema graph instead of aliases into persistent tools.
      parameters: structuredClone((tool.parameters ?? {}) as Record<string, unknown>),
    });
  }
  return converted;
}

function convertMessagesToInputItems(messages: Message[], modelOverride?: ReplayModelInfo): InputItem[] {
  const items: InputItem[] = [];

  for (const msg of messages) {
    const m = msg as AnyMessage;

    if (m.role === "user") {
      const parts = contentToOpenAIParts(m.content, modelOverride);
      if (parts.length === 0) continue;
      items.push({
        type: "message",
        role: "user",
        content:
          parts.length === 1 && parts[0]?.type === "input_text"
            ? (parts[0] as { type: "input_text"; text: string }).text
            : parts,
      });
      continue;
    }

    if (m.role === "assistant") {
      let assistantPhase = normalizeAssistantPhase(m.phase);
      if (Array.isArray(m.content)) {
        const textParts: string[] = [];
        const pushAssistantText = () => {
          if (textParts.length === 0) return;
          items.push({
            type: "message",
            role: "assistant",
            content: textParts.join(""),
            ...(assistantPhase ? { phase: assistantPhase } : {}),
          });
          textParts.length = 0;
        };

        for (const block of m.content as Array<{
          type?: string;
          text?: string;
          textSignature?: unknown;
          id?: unknown;
          name?: unknown;
          arguments?: unknown;
          thinkingSignature?: unknown;
        }>) {
          if (block.type === "text" && typeof block.text === "string") {
            const parsedSignature = parseAssistantTextSignature(block.textSignature);
            if (!assistantPhase) assistantPhase = parsedSignature?.phase;
            textParts.push(block.text);
            continue;
          }
          if (block.type === "thinking") {
            pushAssistantText();
            const reasoningItem = parseThinkingSignature(block.thinkingSignature);
            if (reasoningItem) items.push(reasoningItem);
            continue;
          }
          if (block.type !== "toolCall") continue;

          pushAssistantText();
          const callIdRaw = toNonEmptyString(block.id);
          const toolName = toNonEmptyString(block.name);
          if (!callIdRaw || !toolName) continue;
          const [callId, itemId] = callIdRaw.split("|", 2);
          items.push({
            type: "function_call",
            ...(itemId ? { id: itemId } : {}),
            call_id: callId,
            name: toolName,
            arguments:
              typeof block.arguments === "string"
                ? block.arguments
                : JSON.stringify(block.arguments ?? {}),
          });
        }

        pushAssistantText();
        continue;
      }

      const text = contentToText(m.content);
      if (!text) continue;
      items.push({
        type: "message",
        role: "assistant",
        content: text,
        ...(assistantPhase ? { phase: assistantPhase } : {}),
      });
      continue;
    }

    if (m.role !== "toolResult") continue;

    const toolCallId = toNonEmptyString(m.toolCallId) ?? toNonEmptyString(m.toolUseId);
    if (!toolCallId) continue;
    const [callId] = toolCallId.split("|", 2);
    const parts = Array.isArray(m.content) ? contentToOpenAIParts(m.content, modelOverride) : [];
    const textOutput = contentToText(m.content);
    const imageParts = parts.filter((part) => part.type === "input_image");
    items.push({
      type: "function_call_output",
      call_id: callId,
      output: textOutput || (imageParts.length > 0 ? "(see attached image)" : ""),
    });
    if (imageParts.length > 0) {
      items.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Attached image(s) from tool result:" }, ...imageParts],
      });
    }
  }

  return items;
}

export function buildAssistantMessageFromResponse(
  response: ResponseObject,
  model: Model<any>,
  serviceTier?: "auto" | "default" | "flex" | "priority" | "fast",
): AssistantMessage {
  const modelInfo = getModelDescriptor(model);
  const content: (TextContent | ToolCall)[] = [];
  let assistantPhase: OpenAIResponsesAssistantPhase | undefined;

  for (const item of response.output ?? []) {
    if (item.type === "message") {
      const itemPhase = normalizeAssistantPhase(item.phase);
      if (itemPhase) assistantPhase = itemPhase;
      for (const part of item.content ?? []) {
        if (part.type === "output_text" && part.text) {
          content.push({
            type: "text",
            text: part.text,
            textSignature: encodeAssistantTextSignature({
              id: item.id,
              ...(itemPhase ? { phase: itemPhase } : {}),
            }),
          });
        }
      }
    } else if (item.type === "function_call") {
      const toolName = toNonEmptyString(item.name);
      if (!toolName) continue;
      content.push({
        type: "toolCall",
        id: toNonEmptyString(item.call_id) ?? `call_${randomUUID()}`,
        name: toolName,
        arguments: (() => {
          try {
            return JSON.parse(item.arguments) as Record<string, unknown>;
          } catch {
            return {};
          }
        })(),
      });
    }
  }

  const hasToolCalls = content.some((c) => c.type === "toolCall");
  const stopReason: StopReason = response.status === "incomplete"
    ? response.incomplete_details?.reason === "max_output_tokens"
      ? "length"
      : "error"
    : hasToolCalls
      ? "toolUse"
      : "stop";
  const cachedTokens = response.usage?.input_tokens_details?.cached_tokens ?? 0;
  const cacheWriteTokens = extractCacheWriteTokens(response);
  const usage: Usage = {
    input: Math.max(0, (response.usage?.input_tokens ?? 0) - cachedTokens - cacheWriteTokens),
    output: response.usage?.output_tokens ?? 0,
    cacheRead: cachedTokens,
    cacheWrite: cacheWriteTokens,
    totalTokens: response.usage?.total_tokens ?? 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, usage);
  applyServiceTierPricing(usage, modelInfo, response.service_tier ?? serviceTier);
  const message = buildAssistantMessage({
    model: modelInfo,
    content,
    stopReason,
    usage,
    responseId: response.id,
  });

  return assistantPhase
    ? ({ ...message, phase: assistantPhase } as AssistantMessageWithPhase)
    : message;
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
  tools: FunctionToolDefinition[];
  reasoning: ReturnType<typeof resolveResponsesReasoning>;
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

export function selectInputItemsForContinuation(params: {
  context: Context;
  model: ReplayModelInfo;
  session: Pick<WsSession, "lastContextLength">;
  currentModelKey: string;
  remoteCompactionState: ReturnType<CompactionState["getRemoteCompactionState"]>;
  previousResponseId?: string | null;
}): Array<InputItem | Record<string, unknown>> {
  const { context, model, session, currentModelKey, remoteCompactionState, previousResponseId } = params;
  const audio = hasAudioHistory(context);
  const projected = audio ? projectAudioHistory(context, "api" in model ? model : undefined) : context;

  if (remoteCompactionState && remoteCompactionState.modelKey === currentModelKey) {
    // This transport selects effort in response.create; a stored HTTP effort marker must not override it.
    return applyRemoteHistoryPayloadPatch({
      payload: audio ? { input: buildFullInput(projected, model) } : {},
      explicitHistory: normalizeResponseItemsForPrompt(remoteCompactionState.explicitHistory, model),
    }).input as Array<InputItem | Record<string, unknown>>;
  }

  if (!audio && previousResponseId && session.lastContextLength > 0) {
    const newMessages = context.messages.slice(session.lastContextLength);
    if (newMessages.length > 0) {
      return convertMessagesToInputItems(newMessages, model);
    }
  }

  return buildFullInput(projected, model);
}

function buildResponseCreatePayload(params: {
  model: Model<any>;
  context: Context;
  inputItems: Array<InputItem | Record<string, unknown>>;
  tools: FunctionToolDefinition[];
  reasoning: ReturnType<typeof resolveResponsesReasoning>;
  previousResponseId?: string | null;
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
    ...(params.previousResponseId ? { previous_response_id: params.previousResponseId } : {}),
    ...(params.options?.temperature !== undefined ? { temperature: params.options.temperature } : {}),
    ...(params.options?.maxTokens !== undefined ? { max_output_tokens: params.options.maxTokens } : {}),
    ...(params.options?.topP !== undefined ? { top_p: params.options.topP } : {}),
    ...(params.options?.toolChoice !== undefined ? { tool_choice: params.options.toolChoice } : {}),
    ...(params.options?.serviceTier !== undefined ? { service_tier: params.options.serviceTier } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(reasoning && reasoning.effort && reasoning.effort !== "none"
      ? { include: ["reasoning.encrypted_content"] }
      : {}),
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
  tools: FunctionToolDefinition[];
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

function buildFullInput(context: Context, model: ReplayModelInfo): InputItem[] {
  return convertMessagesToInputItems(context.messages, model);
}

function fullAudioRequest(payload: Record<string, unknown>): Record<string, unknown> {
  const { previous_response_id: _previous, ...full } = payload;
  return full;
}

export async function prepareHttpFallbackPayload(params: {
  payload: unknown;
  payloadModel: Model<any>;
  model: Model<any>;
  context: Context;
  originalOnPayload?: SimpleStreamOptions["onPayload"];
  requestAuth?: Parameters<NonNullable<SimpleStreamOptions["onPayload"]>>[2];
  remoteCompactionState: ReturnType<CompactionState["getRemoteCompactionState"]>;
  continuationState: ReturnType<CompactionState["getContinuationState"]>;
}): Promise<unknown> {
  // Pi's original onPayload runs before transport-specific rewriting. In this
  // extension that hook is before_provider_request, and it is what adds
  // previous_response_id. Computing the delta first would therefore produce
  // the forbidden combination of full input plus a newly-added previous id.
  const patched = (await params.originalOnPayload?.(params.payload, params.payloadModel, params.requestAuth)) ?? params.payload;
  if (!patched || typeof patched !== "object") return patched;

  let payloadObj = hasAudioHistory(params.context)
    ? fullAudioRequest(patched as Record<string, unknown>) : { ...(patched as Record<string, unknown>) };
  const currentModelKey = modelKey(params.model);
  if (params.remoteCompactionState?.modelKey === currentModelKey) {
    payloadObj = applyRemoteHistoryPayloadPatch({
      payload: payloadObj,
      explicitHistory: normalizeResponseItemsForPrompt(params.remoteCompactionState.explicitHistory, params.model),
    });
  } else if (
    typeof payloadObj.previous_response_id === "string" &&
    params.continuationState?.modelKey === currentModelKey &&
    typeof params.continuationState.contextLength === "number" &&
    params.continuationState.contextLength > 0
  ) {
    const newMessages = params.context.messages.slice(params.continuationState.contextLength);
    // An empty delta is still preferable to accidentally replaying full input
    // together with previous_response_id.
    const delta = convertMessagesToInputItems(newMessages, params.model) as unknown[];
    const tail = Array.isArray(payloadObj.input) ? payloadObj.input.at(-1) : undefined;
    if (tail?.type === "configuration_update") delta.push(tail);
    payloadObj.input = delta;
  }
  return payloadObj;
}

async function fallbackToHttp(
  state: CompactionState,
  model: ResponsesModel,
  context: Context,
  options: SimpleStreamOptions | undefined,
  eventStream: AssistantMessageEventStreamLike,
  signal?: AbortSignal,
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
  const mergedOptions = {
    ...(signal ? { ...options, signal } : options),
    onPayload: async (payload: unknown, payloadModel: Model<any>) =>
      await prepareHttpFallbackPayload({
        payload,
        payloadModel,
        model,
        context,
        originalOnPayload,
        requestAuth: options,
        remoteCompactionState,
        continuationState,
      }),
  } satisfies SimpleStreamOptions | undefined;
  const httpStream = streamSimpleOpenAIResponses(model, context, mergedOptions);
  for await (const event of httpStream) {
    eventStream.push(event);
  }
}

async function fallbackToHttpResponses(
  state: CompactionState,
  model: Model<any>,
  context: Context,
  options: SimpleStreamOptions | undefined,
  eventStream: AssistantMessageEventStreamLike,
  signal?: AbortSignal,
): Promise<void> {
  return await fallbackToHttp(state, asResponsesModel(model), context, options, eventStream, signal);
}

export interface OpenAIResponsesTransportOwner {
  readonly state: CompactionState;
  readonly streamSimple: StreamFunction;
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
  const streamSimple: StreamFunction = (model, context, callerOptions) => {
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
          return await fallbackToHttpResponses(state, model, context, options, eventStream);
        }

        const apiKey = options?.apiKey;
        const transport = resolveWsTransport(options);
        if (transport === "sse" || !sessionId || !apiKey) {
          return await fallbackToHttpResponses(state, model, context, options, eventStream);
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
            return await fallbackToHttpResponses(state, model, context, options, eventStream);
          }
        }
        signal.throwIfAborted();

        if (session.broken || !session.manager.isConnected()) {
          if (transport === "websocket") {
            throw new Error("WebSocket session disconnected");
          }
          releaseWsSession(sessionId);
          return await fallbackToHttpResponses(state, model, context, options, eventStream);
        }

        const typedOptions = options as WsOptions | undefined;
        const functionTools = convertTools(context.tools);
        const requestReasoning = resolveResponsesReasoning(model, typedOptions);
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
          reasoning: requestReasoning,
          options: typedOptions,
        });
        const incrementalAllowed = session.lastRequestKey === undefined || session.lastRequestKey === requestKey;
        // This transport only remembers a message count. It cannot prove which
        // audio bytes or projections are covered by a previous response id.
        const audioHistory = hasAudioHistory(context);
        const prevResponseId =
          audioHistory || (remoteCompactionState && remoteCompactionState.modelKey === currentModelKey)
            ? undefined
            : incrementalAllowed
              ? session.lastSuccessfulResponseId
              : undefined;
        const baselineContextLength =
          continuationState?.modelKey === currentModelKey && typeof continuationState.contextLength === "number"
            ? continuationState.contextLength
            : session.lastContextLength;
        const inputItems = selectInputItemsForContinuation({
          context,
          model,
          session: { lastContextLength: baselineContextLength },
          currentModelKey,
          remoteCompactionState,
          previousResponseId: prevResponseId,
        });

        const payload = buildResponseCreatePayload({
          model,
          context,
          inputItems,
          tools: functionTools,
          reasoning: requestReasoning,
          previousResponseId: prevResponseId,
          options: typedOptions,
        });

        let nextPayload = (await options?.onPayload?.(payload, model, options)) ?? payload;
        if (audioHistory && nextPayload && typeof nextPayload === "object" && "previous_response_id" in nextPayload) {
          nextPayload = fullAudioRequest(nextPayload as Record<string, unknown>);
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
          return await fallbackToHttpResponses(state, model, context, options, eventStream, signal);
        }

        eventStream.push({
          type: "start",
          partial: buildAssistantMessageWithZeroUsage({
            model: modelInfo,
            content: [],
            stopReason: "stop",
          }),
        });

        const capturedContextLength = context.messages.length;
        let textStarted = false;
        await new Promise<void>((resolve, reject) => {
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
            if (isTerminalResponseEvent(event)) {
              const response = responseFromEvent(event);
              if (!response) {
                cleanup();
                reject(new Error("OpenAI WebSocket completed event had no valid response."));
                return;
              }
              cleanup();
              const assistantMsg = buildAssistantMessageFromResponse(
                response,
                model,
                requestServiceTier,
              );
              if (assistantMsg.stopReason === "error" || !response.id ||
                (response.status !== "completed" && response.status !== "incomplete")) {
                // Safety/content-filter and unknown incomplete reasons are hard
                // stops, not token truncation. Do not advance continuation or
                // emit `length`, which would make threshold logic auto-continue.
                assistantMsg.stopReason = "error";
                assistantMsg.errorMessage = response.error?.message ?? response.incomplete_details?.reason ??
                  "OpenAI WebSocket response has no successful continuation boundary.";
                eventStream.push({ type: "error", reason: "error", error: assistantMsg });
                resolve();
                return;
              }

              // message_end fires before Pi persists this assistant. Include it
              // in the continuation baseline so the next turn sends only the
              // messages added after the just-finished response.
              const completedContextLength = capturedContextLength + 1;
              session.lastRequestKey = requestKey;
              session.lastSuccessfulResponseId = response.id;
              session.lastSuccessfulServiceTier = requestServiceTier;
              session.lastContextLength = completedContextLength;
              state.setContinuationState(sessionId, {
                responseId: response.id,
                modelKey: currentModelKey,
                updatedAt: Date.now(),
                requestScope: scope,
                contextLength: completedContextLength,
              });
              const reason: Extract<StopReason, "stop" | "length" | "toolUse"> =
                assistantMsg.stopReason === "length"
                  ? "length"
                  : assistantMsg.stopReason === "toolUse"
                    ? "toolUse"
                    : "stop";
              eventStream.push({ type: "done", reason, message: assistantMsg });
              resolve();
            } else if (event.type === "response.failed") {
              cleanup();
              const failure = responseFromEvent(event)?.error;
              reject(new Error(audioErrorMessage(`OpenAI WebSocket response failed: ${failure?.message ?? "Response failed"}`, failure?.code)));
            } else if (event.type === "error") {
              cleanup();
              reject(
                new Error(
                  `OpenAI WebSocket error: ${eventString(event, "message") ?? "Unknown error"} ` +
                    `(code=${eventString(event, "code") ?? "unknown"})`,
                ),
              );
            } else if (event.type === "response.output_text.delta") {
              const delta = eventString(event, "delta");
              if (delta === undefined) return;
              const partialMsg: AssistantMessage = buildAssistantMessageWithZeroUsage({
                model: modelInfo,
                content: [{ type: "text", text: delta }],
                stopReason: "stop",
              });
              if (!textStarted) {
                textStarted = true;
                eventStream.push({
                  type: "text_start",
                  contentIndex: 0,
                  partial: partialMsg,
                });
              }
              eventStream.push({
                type: "text_delta",
                contentIndex: 0,
                delta,
                partial: partialMsg,
              });
            }
          });
        });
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
