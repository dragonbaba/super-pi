import Anthropic from "@anthropic-ai/sdk";
import { omittedAudio } from "../audio.ts";
import type {
	CacheControlEphemeral,
	RawMessageStreamEvent,
	RefusalStopDetails,
} from "@anthropic-ai/sdk/resources/messages.js";
import type {
	BetaContentBlockParam as ContentBlockParam,
	MessageCreateParamsStreaming,
	BetaMessageParam as MessageParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { assertSupportedAnthropicToken, assertSupportedAnthropicHeaders } from "../auth/anthropic-subscription.ts";
import { calculateCost, clampThinkingLevel } from "../models.ts";
import { capabilityCacheRetention, contextForModelCapabilities, getModelCapabilities } from "../model-capabilities.ts";
import type {
	AnthropicMessagesCompat,
	AnthropicContextCheckpoint,
	Api,
	AssistantMessage,
	CacheRetention,
	Context,
	InputContent,
	Message,
	Model,
	ProviderEnv,
	ProviderHeaders,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
} from "../types.ts";

export const streamedToolArgumentOwnership = "mutation-with-generation" as const;
import { splitDeferredTools } from "../utils/deferred-tools.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { estimateContextTokens, estimateTextTokens } from "../utils/estimate.ts";
import { observeEffectiveDispatch, summarizeCacheMarkerMetadata } from "../utils/effective-dispatch.ts";
import { recordProviderFailure } from "../utils/error-body.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { headersToRecord } from "../utils/headers.ts";
import { parseJsonWithRepair } from "../utils/json-parse.ts";
import { IncrementalToolArguments } from "../utils/incremental-tool-arguments.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import { ANTHROPIC_MODEL_VERSION_PATTERN, TOOL_CALL_ID_SANITIZE_PATTERN } from "./anthropic-messages-regex.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";

import { getJsonSchemaToolParameters, resolveJsonSchemaStrictSampling } from "./constrained-sampling.ts";
import { isAnthropicStrictUnsupportedKeyword, isClaude56StrictUnsupportedKeyword } from "./anthropic-strict-schema.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./github-copilot-headers.ts";
import { adjustMaxTokensForThinking, buildBaseOptions, clampMaxTokensToContext, CONTEXT_SAFETY_TOKENS } from "./simple-options.ts";
import { transformMessages } from "./transform-messages.ts";
import { defaultSupportsAnthropicEffort, defaultSupportsInlineTools, INLINE_TOOLS_BETA, createInlineToolPlaceholder, inlineDeclarationSignature,
	insertInlineToolUpdates, isClaude56, prepareInlineToolHistory } from "./anthropic-inline-tools.ts";

/**
 * Resolve cache retention preference.
 * Defaults to "short" and uses SP_CACHE_RETENTION for backward compatibility.
 */
function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention {
	if (cacheRetention) {
		return cacheRetention;
	}
	if (getProviderEnvValue("SP_CACHE_RETENTION", env) === "long") {
		return "long";
	}
	return "short";
}

function getCacheControl(
	model: Model<"anthropic-messages">,
	cacheRetention?: CacheRetention,
	env?: ProviderEnv,
): { retention: CacheRetention; cacheControl?: CacheControlEphemeral } {
	const retention = capabilityCacheRetention(model, resolveCacheRetention(cacheRetention, env));
	if (retention === "none") {
		return { retention };
	}
	const ttl = retention === "long" && getAnthropicCompat(model).supportsLongCacheRetention ? "1h" : undefined;
	return {
		retention,
		cacheControl: { type: "ephemeral", ...(ttl && { ttl }) },
	};
}

/**
 * Convert content blocks to Anthropic API format
 */
function convertContentBlocks(content: InputContent[]):
	| string
	| Array<
			| { type: "text"; text: string }
			| {
					type: "image";
					source: {
						type: "base64";
						media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
						data: string;
					};
			  }
	  > {
	// If only text blocks, return as concatenated string for simplicity
	const hasAttachments = content.some((c) => c.type !== "text");
	if (!hasAttachments) {
		return sanitizeSurrogates(content.map((c) => (c as TextContent).text).join("\n"));
	}

	// If we have images, convert to content block array
	const blocks = content.map((block) => {
		if (block.type === "audio") return omittedAudio(block);
		if (block.type === "text") {
			return {
				type: "text" as const,
				text: sanitizeSurrogates(block.text),
			};
		}
		return {
			type: "image" as const,
			source: {
				type: "base64" as const,
				media_type: block.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
				data: block.data,
			},
		};
	});

	// If only images (no text), add placeholder text block
	const hasText = blocks.some((b) => b.type === "text");
	if (!hasText) {
		blocks.unshift({
			type: "text" as const,
			text: "(see attached image)",
		});
	}

	return blocks;
}

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type AnthropicThinkingDisplay = "summarized" | "omitted";

const FINE_GRAINED_TOOL_STREAMING_BETA = "fine-grained-tool-streaming-2025-05-14";
const MID_CONVERSATION_OUTPUT_CONFIG_BETA = "mid-conversation-output-config-2026-07-01";
const THINKING_BINDING_CONTROLS_BETA = "thinking-binding-controls-2026-08-01";
const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";

function getAnthropicCompat(
	model: Model<"anthropic-messages">,
): Required<Omit<AnthropicMessagesCompat, "forceAdaptiveThinking">> {
	return {
		supportsMidConvoEffort: model.compat?.supportsMidConvoEffort ?? defaultSupportsAnthropicEffort(model),
		supportsEagerToolInputStreaming: model.compat?.supportsEagerToolInputStreaming ?? true,
		supportsLongCacheRetention: model.compat?.supportsLongCacheRetention ?? true,
		sendSessionAffinityHeaders: model.compat?.sendSessionAffinityHeaders ?? false,
		supportsCacheControlOnTools: model.compat?.supportsCacheControlOnTools ?? true,
		supportsTemperature: model.compat?.supportsTemperature ?? true,
		allowEmptySignature: model.compat?.allowEmptySignature ?? false,
		supportsStrictTools: model.compat?.supportsStrictTools ?? false,
		supportsToolReferences: model.compat?.supportsToolReferences ?? defaultSupportsToolReferences(model),
		supportsMidConvoSystemMessages: model.compat?.supportsMidConvoSystemMessages ?? defaultSupportsInlineTools(model),
		supportsMidConvoToolChanges: model.compat?.supportsMidConvoToolChanges ?? defaultSupportsInlineTools(model),
	};
}

/**
 * Default for `supportsToolReferences`: first-party Anthropic models except
 * Haiku (rejects client-side tool_reference blocks) and models that predate
 * tool search (Claude 3.x, Opus/Sonnet 4.0, Opus 4.1).
 */
function defaultSupportsToolReferences(model: Model<"anthropic-messages">): boolean {
	if (model.provider !== "anthropic" || model.id.includes("haiku")) return false;
	const version = model.id.match(ANTHROPIC_MODEL_VERSION_PATTERN);
	if (!version) return false;
	const major = Number(version[1]);
	const minor = version[2] && version[2].length < 8 ? Number(version[2]) : 0;
	return major > 4 || (major === 4 && minor >= 5);
}

export interface AnthropicOptions extends StreamOptions {
	/**
	 * Enable extended thinking.
	 * For adaptive thinking models: the model decides when/how much to think.
	 * For older models: uses budget-based thinking with thinkingBudgetTokens.
	 * Default: undefined (thinking is omitted unless `streamSimple()` maps
	 * a simple reasoning level to this option, or callers set it explicitly).
	 */
	thinkingEnabled?: boolean;
	/**
	 * Token budget for extended thinking (older models only).
	 * Ignored for adaptive thinking models.
	 * Default: 1024 when `thinkingEnabled` is true and no budget is provided.
	 */
	thinkingBudgetTokens?: number;
	/**
	 * Effort level for adaptive thinking models.
	 * Controls how much thinking Claude allocates:
	 * - "max": Always thinks with no constraints (Opus 4.6 only)
	 * - "xhigh": Highest reasoning level (Opus 4.7+, Fable 5)
	 * - "high": Always thinks, deep reasoning
	 * - "medium": Moderate thinking, may skip for simple queries
	 * - "low": Minimal thinking, skips for simple tasks
	 * Ignored for older models.
	 * Default: omitted unless `streamSimple()` maps a simple reasoning
	 * level to this option.
	 */
	effort?: AnthropicEffort;
	/**
	 * Controls how thinking content is returned in API responses.
	 * - "summarized": Thinking blocks contain summarized thinking text.
	 * - "omitted": Thinking blocks return an empty thinking field; the encrypted
	 *   signature still travels back for multi-turn continuity. Use for faster
	 *   time-to-first-text-token when your UI does not surface thinking.
	 *
	 * Note: Anthropic's API default for Claude Opus 4.7 and Claude Mythos Preview
	 * is "omitted". We default to "summarized" here to keep behavior consistent
	 * with older Claude 4 models. Set this explicitly to "omitted" to opt in.
	 * Default: "summarized" when thinking is enabled.
	 */
	thinkingDisplay?: AnthropicThinkingDisplay;
	/**
	 * Whether to request the interleaved thinking beta header for non-adaptive
	 * thinking models. Adaptive thinking models have interleaved thinking built in,
	 * so the header is skipped for them regardless of this setting.
	 * Default: true.
	 */
	interleavedThinking?: boolean;
	/**
	 * Anthropic tool choice behavior. String values map to Anthropic's built-in
	 * choices; `{ type: "tool", name }` forces a specific tool.
	 * Default: omitted (Anthropic default behavior, currently equivalent to auto).
	 */
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
	/**
	 * Pre-built Anthropic client instance. When provided, skips internal client
	 * construction entirely. Use this to inject alternative SDK clients such as
	 * `AnthropicVertex` that shares the same messaging API.
	 * SDK credentials/config/profile and automatic credential discovery are not
	 * supported. Use static auth or a custom client with discovery disabled.
	 */
	client?: Anthropic;
}

function mergeHeaders(...headerSources: (ProviderHeaders | undefined)[]): ProviderHeaders {
	const merged: ProviderHeaders = {};
	for (const headers of headerSources) {
		if (headers) {
			Object.assign(merged, headers);
		}
	}
	return merged;
}

function mergeClientHeaders(...headerSources: (ProviderHeaders | undefined)[]): ProviderHeaders {
	return mergeHeaders({ "User-Agent": getPiUserAgent() }, ...headerSources);
}

function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
	if (!headers) return false;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && value !== null && value.trim().length > 0) return true;
	}
	return false;
}

function assertRequestAuth(provider: string, apiKey: string | undefined, headers: ProviderHeaders | undefined): void {
	if (apiKey) return;
	if (
		hasHeader(headers, "authorization") ||
		hasHeader(headers, "x-api-key") ||
		hasHeader(headers, "cf-aig-authorization")
	) {
		return;
	}
	throw new Error(`No API key for provider: ${provider}`);
}

// The SDK otherwise starts local credential discovery in its constructor even
// when our explicit proxy authentication lives entirely in default headers.
class ExplicitAuthAnthropic extends Anthropic {
	protected override _shouldResolveDefaultCredentials(): boolean {
		return false;
	}
}

function assertAnthropicClientAuth(client: Anthropic): void {
	assertSupportedAnthropicToken(client.apiKey);
	assertSupportedAnthropicToken(client.authToken);
	// Inspect only the pinned SDK's configuration/state, never invoke a credential
	// provider. An injected client may already have started discovery before entry.
	const sdk = client as unknown as {
		_options?: {
			credentials?: unknown;
			config?: unknown;
			profile?: unknown;
			defaultHeaders?: ConstructorParameters<typeof Headers>[0];
		};
		_authState?: { provider?: unknown; tokenCache?: unknown; resolution?: unknown; error?: unknown };
		_shouldResolveDefaultCredentials?: () => boolean;
	};
	if (sdk._options?.credentials != null || sdk._options?.config != null || sdk._options?.profile != null ||
		sdk._authState?.provider || sdk._authState?.tokenCache || sdk._authState?.resolution || sdk._authState?.error ||
		(client.apiKey == null && client.authToken == null && sdk._shouldResolveDefaultCredentials?.())) {
		throw new Error("[ANTHROPIC_CLIENT_AUTH_UNSUPPORTED] SDK credentials/config/profile and automatic credential discovery are unsupported. Use an explicit API key, static token, or a custom client with SDK discovery disabled.");
	}
	if (sdk._options?.defaultHeaders) {
		assertSupportedAnthropicHeaders(headersToRecord(new Headers(sdk._options.defaultHeaders)));
	}
}

interface ServerSentEvent {
	event: string | null;
	data: string;
	raw: string[];
}

interface SseDecoderState {
	event: string | null;
	data: string[];
	raw: string[];
}

const ANTHROPIC_MESSAGE_EVENTS: ReadonlySet<string> = new Set([
	"message_start",
	"message_delta",
	"message_stop",
	"content_block_start",
	"content_block_delta",
	"content_block_stop",
]);

function flushSseEvent(state: SseDecoderState): ServerSentEvent | null {
	if (!state.event && state.data.length === 0) {
		return null;
	}

	const event: ServerSentEvent = {
		event: state.event,
		data: state.data.join("\n"),
		raw: [...state.raw],
	};
	state.event = null;
	state.data = [];
	state.raw = [];
	return event;
}

function decodeSseLine(line: string, state: SseDecoderState): ServerSentEvent | null {
	if (line === "") {
		return flushSseEvent(state);
	}

	state.raw.push(line);
	if (line.startsWith(":")) {
		return null;
	}

	const delimiterIndex = line.indexOf(":");
	const fieldName = delimiterIndex === -1 ? line : line.slice(0, delimiterIndex);
	let value = delimiterIndex === -1 ? "" : line.slice(delimiterIndex + 1);
	if (value.startsWith(" ")) {
		value = value.slice(1);
	}

	if (fieldName === "event") {
		state.event = value;
	} else if (fieldName === "data") {
		state.data.push(value);
	}

	return null;
}

function nextLineBreakIndex(text: string): number {
	const carriageReturnIndex = text.indexOf("\r");
	const newlineIndex = text.indexOf("\n");
	if (carriageReturnIndex === -1) {
		return newlineIndex;
	}
	if (newlineIndex === -1) {
		return carriageReturnIndex;
	}
	return Math.min(carriageReturnIndex, newlineIndex);
}

function consumeLine(text: string): { line: string; rest: string } | null {
	const lineBreakIndex = nextLineBreakIndex(text);
	if (lineBreakIndex === -1) {
		return null;
	}

	let nextIndex = lineBreakIndex + 1;
	if (text[lineBreakIndex] === "\r" && text[nextIndex] === "\n") {
		nextIndex += 1;
	}

	return {
		line: text.slice(0, lineBreakIndex),
		rest: text.slice(nextIndex),
	};
}

function ignoreReaderCancellation(): void {}

async function* iterateSseMessages(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<ServerSentEvent> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const state: SseDecoderState = { event: null, data: [], raw: [] };
	let buffer = "";
	let finished = false;
	// One listener per response. An aborted read can otherwise wait indefinitely.
	const cancelReader = () => {
		if (finished) return;
		finished = true;
		void reader.cancel().catch(ignoreReaderCancellation);
	};
	signal?.addEventListener("abort", cancelReader, { once: true });
	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}

			const { value, done } = await reader.read();
			if (signal?.aborted) throw new Error("Request was aborted");
			if (done) {
				finished = true;
				break;
			}

			buffer += decoder.decode(value, { stream: true });
			let consumed = consumeLine(buffer);
			while (consumed) {
				buffer = consumed.rest;
				const event = decodeSseLine(consumed.line, state);
				if (event) {
					yield event;
				}
				consumed = consumeLine(buffer);
			}
		}

		buffer += decoder.decode();
		let consumed = consumeLine(buffer);
		while (consumed) {
			buffer = consumed.rest;
			const event = decodeSseLine(consumed.line, state);
			if (event) {
				yield event;
			}
			consumed = consumeLine(buffer);
		}

		if (buffer.length > 0) {
			const event = decodeSseLine(buffer, state);
			if (event) {
				yield event;
			}
		}

		const trailingEvent = flushSseEvent(state);
		if (trailingEvent) {
			yield trailingEvent;
		}
	} finally {
		signal?.removeEventListener("abort", cancelReader);
		cancelReader();
		reader.releaseLock();
	}
}

async function* iterateAnthropicEvents(
	response: Response,
	signal?: AbortSignal,
): AsyncGenerator<RawMessageStreamEvent> {
	if (!response.body) {
		throw new Error("Attempted to iterate over an Anthropic response with no body");
	}

	let sawMessageStart = false;
	let sawMessageEnd = false;

	for await (const sse of iterateSseMessages(response.body, signal)) {
		if (sse.event === "error") {
			let envelope: unknown;
			try { envelope = JSON.parse(sse.data); } catch { /* Preserve non-JSON display errors. */ }
			throw Object.assign(new Error(sse.data), { error: envelope });
		}

		if (!ANTHROPIC_MESSAGE_EVENTS.has(sse.event ?? "")) {
			continue;
		}

		try {
			const event = parseJsonWithRepair<RawMessageStreamEvent>(sse.data);
			if (event.type === "message_start") {
				sawMessageStart = true;
			} else if (event.type === "message_stop") {
				sawMessageEnd = true;
			}
			yield event;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`Could not parse Anthropic SSE event ${sse.event}: ${message}; data=${sse.data}; raw=${sse.raw.join("\\n")}`,
			);
		}
	}

	if (sawMessageStart && !sawMessageEnd) {
		throw new Error("Anthropic stream ended before message_stop");
	}
}

export const stream: StreamFunction<"anthropic-messages", AnthropicOptions> = (
	model: Model<"anthropic-messages">,
	context: Context,
	options?: AnthropicOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api as Api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "pending",
			timestamp: Date.now(),
		};
		const toolParsers: (IncrementalToolArguments | undefined)[] = [];

		try {
			let client: Anthropic;
			assertSupportedAnthropicToken(options?.apiKey);
			assertSupportedAnthropicHeaders(model.headers);
			assertSupportedAnthropicHeaders(options?.headers);

			if (options?.client) {
				client = options.client;
			} else {
				const apiKey = options?.apiKey;
				assertRequestAuth(model.provider, apiKey, options?.headers);

				let copilotDynamicHeaders: Record<string, string> | undefined;
				if (model.provider === "github-copilot") {
					const hasImages = hasCopilotVisionInput(context.messages);
					copilotDynamicHeaders = buildCopilotDynamicHeaders({
						messages: context.messages,
						hasImages,
					});
				}

				const cacheRetention = capabilityCacheRetention(
					model,
					resolveCacheRetention(options?.cacheRetention, options?.env),
				);
				const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;

				client = createClient(
					model,
					apiKey,
					options?.interleavedThinking ?? true,
					shouldUseFineGrainedToolStreamingBeta(model, context),
					options?.headers,
					options?.fetch,
					copilotDynamicHeaders,
					cacheSessionId,
				);
			}
			assertAnthropicClientAuth(client);
			const claude56 = isClaude56(model);
			const checkpoint: AnthropicRequestState = { claude56, schemaRetry: claude56 && !!options?.anthropicSchemaRetry };
			let params = buildParams(model, context, options, checkpoint);
			if (params.betas?.length) {
				// The beta endpoint replaces the client default header with params.betas.
				const defaults = (client as unknown as { _options?: { defaultHeaders?: ConstructorParameters<typeof Headers>[0] } })._options?.defaultHeaders;
				const activeBetas = new Headers(defaults).get("anthropic-beta");
				if (activeBetas) params.betas = [...new Set([...activeBetas.split(",").map(value => value.trim()).filter(Boolean), ...params.betas])];
			}
			const declarationSignature = options?.onPayload && params.betas?.includes(INLINE_TOOLS_BETA)
				? inlineDeclarationSignature(params) : undefined;
			const managedEffort = params.betas?.includes(MID_CONVERSATION_OUTPUT_CONFIG_BETA);
			const nextParams = await options?.onPayload?.(params, model);
			if (nextParams !== undefined) {
				params = nextParams as MessageCreateParamsStreaming;
			}
			if (managedEffort && params.thinking?.type === "adaptive") {
				let effective = params.output_config?.effort;
				for (let i = params.messages.length - 1; i >= 0; i--) {
					const message = params.messages[i] as EffortMessage;
					if (message.role === "system" && isAnthropicEffort(message.output_config?.effort)) {
						effective = message.output_config.effort;
						break;
					}
				}
				if (isAnthropicEffort(effective)) output.providerThinkingLevel = effective;
			}
			if (declarationSignature !== undefined && declarationSignature !== inlineDeclarationSignature(params)) checkpoint.value = null;
			observeAnthropicEffectiveDispatch(options, model, params);
			const requestOptions = {
				...(options?.signal ? { signal: options.signal } : {}),
				...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
				maxRetries: 0,
			};
			const response = await retryProviderRequest(
				() => params.betas?.length
					? client.beta.messages.create({ ...params, stream: true }, requestOptions).asResponse()
					: client.messages.create({ ...params, stream: true } as Anthropic.MessageCreateParamsStreaming, requestOptions).asResponse(),
				{
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: options?.signal,
				},
			);
			await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			stream.push({ type: "start", partial: output });

			type Block = (ThinkingContent | TextContent | (ToolCall & { toolArgsGeneration?: number })) & { index: number };
			const blocks = output.content as Block[];
			const blockPositions: number[] = [];

			for await (const event of iterateAnthropicEvents(response, options?.signal)) {
				if (event.type === "message_start") {
					output.responseId = event.message.id;
					// Capture initial token usage from message_start event
					// This ensures we have input token counts even if the stream is aborted early
					output.usage.input = event.message.usage.input_tokens || 0;
					output.usage.output = event.message.usage.output_tokens || 0;
					output.usage.cacheRead = event.message.usage.cache_read_input_tokens || 0;
					output.usage.cacheWrite = event.message.usage.cache_creation_input_tokens || 0;
					output.usage.cacheWrite1h = event.message.usage.cache_creation?.ephemeral_1h_input_tokens || 0;
					// Anthropic doesn't provide total_tokens, compute from components
					output.usage.totalTokens =
						output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
					calculateCost(model, output.usage);
				} else if (event.type === "content_block_start") {
					if (event.content_block.type === "text") {
						const block: Block = {
							type: "text",
							text: event.content_block.text ?? "",
							index: event.index,
						};
						output.content.push(block);
						const contentIndex = output.content.length - 1;
						blockPositions[event.index] = contentIndex;
						stream.push({ type: "text_start", contentIndex, partial: output });
					} else if (event.content_block.type === "thinking") {
						const block: Block = {
							type: "thinking",
							thinking: event.content_block.thinking ?? "",
							thinkingSignature: event.content_block.signature ?? "",
							index: event.index,
						};
						output.content.push(block);
						const contentIndex = output.content.length - 1;
						blockPositions[event.index] = contentIndex;
						stream.push({ type: "thinking_start", contentIndex, partial: output });
					} else if (event.content_block.type === "redacted_thinking") {
						const block: Block = {
							type: "thinking",
							thinking: "[Reasoning redacted]",
							thinkingSignature: event.content_block.data,
							redacted: true,
							index: event.index,
						};
						output.content.push(block);
						const contentIndex = output.content.length - 1;
						blockPositions[event.index] = contentIndex;
						stream.push({ type: "thinking_start", contentIndex, partial: output });
					} else if (event.content_block.type === "tool_use") {
						const block: Block = {
							type: "toolCall",
							id: event.content_block.id,
							name: event.content_block.name,
							arguments: (event.content_block.input as Record<string, any>) ?? {},
							toolArgsGeneration: 0,
							index: event.index,
						};
						output.content.push(block);
						const contentIndex = output.content.length - 1;
						blockPositions[event.index] = contentIndex;
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
							toolParsers[contentIndex] = new IncrementalToolArguments();
					}
				} else if (event.type === "content_block_delta") {
					if (event.delta.type === "text_delta") {
						const index = blockPositions[event.index] ?? -1;
						const block = blocks[index];
						if (block && block.type === "text") {
							block.text += event.delta.text;
							stream.push({
								type: "text_delta",
								contentIndex: index,
								delta: event.delta.text,
								partial: output,
							});
						}
					} else if (event.delta.type === "thinking_delta") {
						const index = blockPositions[event.index] ?? -1;
						const block = blocks[index];
						if (block && block.type === "thinking") {
							block.thinking += event.delta.thinking;
							stream.push({
								type: "thinking_delta",
								contentIndex: index,
								delta: event.delta.thinking,
								partial: output,
							});
						}
					} else if (event.delta.type === "input_json_delta") {
						const index = blockPositions[event.index] ?? -1;
						const block = blocks[index];
						if (block && block.type === "toolCall") {
							block.arguments = toolParsers[index]!.append(event.delta.partial_json);
							block.toolArgsGeneration = (block.toolArgsGeneration ?? 0) + 1;
							stream.push({
								type: "toolcall_delta",
								contentIndex: index,
								delta: event.delta.partial_json,
								toolArgsGeneration: block.toolArgsGeneration,
								partial: output,
							});
						}
					} else if (event.delta.type === "signature_delta") {
						const index = blockPositions[event.index] ?? -1;
						const block = blocks[index];
						if (block && block.type === "thinking") {
							block.thinkingSignature = block.thinkingSignature || "";
							block.thinkingSignature += event.delta.signature;
						}
					}
				} else if (event.type === "content_block_stop") {
					const index = blockPositions[event.index] ?? -1;
					const block = blocks[index];
					if (block) {
						blockPositions[event.index] = -1;
						(block as { index?: number }).index = undefined;
						if (block.type === "text") {
							stream.push({
								type: "text_end",
								contentIndex: index,
								content: block.text,
								partial: output,
							});
						} else if (block.type === "thinking") {
							stream.push({
								type: "thinking_end",
								contentIndex: index,
								content: block.thinking,
								partial: output,
							});
						} else if (block.type === "toolCall") {
							block.arguments = toolParsers[index]!.finalize();
							toolParsers[index] = undefined;
							block.toolArgsGeneration = undefined;
							stream.push({
								type: "toolcall_end",
								contentIndex: index,
								toolCall: block,
								partial: output,
							});
						}
					}
				} else if (event.type === "message_delta") {
					if (event.delta.stop_reason) {
						output.rawStopReason = event.delta.stop_reason;
						const stopReasonResult = mapStopReason(event.delta.stop_reason, event.delta.stop_details);
						output.stopReason = stopReasonResult.stopReason;
						if (stopReasonResult.errorMessage) {
							output.errorMessage = stopReasonResult.errorMessage;
						}
					}
					// Only update usage fields if present (not null).
					// Preserves input_tokens from message_start when proxies omit it in message_delta.
					if (event.usage) {
						if (event.usage.input_tokens != null) {
							output.usage.input = event.usage.input_tokens;
						}
						if (event.usage.output_tokens != null) {
							output.usage.output = event.usage.output_tokens;
						}
						if (event.usage.cache_read_input_tokens != null) {
							output.usage.cacheRead = event.usage.cache_read_input_tokens;
						}
						if (event.usage.cache_creation_input_tokens != null) {
							output.usage.cacheWrite = event.usage.cache_creation_input_tokens;
						}
						// Anthropic reports reasoning tokens in `output_tokens_details.thinking_tokens` on the
						// final message_delta usage (a subset of output_tokens). SDK 0.91.1 omits the field from
						// its Usage type, so read it through a narrow cast. Verified against the live API.
						const thinkingTokens = (event.usage as { output_tokens_details?: { thinking_tokens?: number } })
							.output_tokens_details?.thinking_tokens;
						if (thinkingTokens != null) {
							output.usage.reasoning = thinkingTokens;
						}
					}
					// Anthropic doesn't provide total_tokens, compute from components
					output.usage.totalTokens =
						output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
					calculateCost(model, output.usage);
				}
			}

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "pending") {
				throw new Error("Anthropic stream ended without a stop reason");
			}
			if (output.rawStopReason === "schema_enforcement_failed" && claude56 && !checkpoint.schemaRetry &&
				hasPreferredStrictTool(context, params)) {
				appendAssistantMessageDiagnostic(output, { type: "anthropic_strict_tools_fallback", timestamp: Date.now() });
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}
			// A successful message without a tool stop must still cross the final validation boundary.
			for (let index = 0; index < toolParsers.length; index++) {
				const parser = toolParsers[index];
				if (!parser) continue;
				const block = blocks[index];
				if (block.type === "toolCall") {
					block.arguments = parser.finalize(); block.toolArgsGeneration = undefined;
					(block as { index?: number }).index = undefined;
				}
				toolParsers[index] = undefined;
			}

			// Keep queued partial references free of schemas even for a slow consumer.
			const finalOutput = checkpoint.value === undefined ? output : { ...output, anthropicContext: checkpoint.value };
			stream.push({ type: "done", reason: output.stopReason, message: finalOutput });
			stream.end();
		} catch (error) {
			// No content from a failed enforcement attempt is valid, even a completed tool block.
			if (output.rawStopReason === "schema_enforcement_failed") output.content.length = 0;
			for (const block of output.content) {
				if ("index" in block) {
					(block as { index?: number }).index = undefined;
				}
				if ("toolArgsGeneration" in block) {
					(block as { toolArgsGeneration?: number }).toolArgsGeneration = undefined;
				}
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			recordProviderFailure(output, error);
			output.errorMessage = error instanceof Error ? error.message : JSON.stringify(error);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		} finally {
			for (const parser of toolParsers) parser?.dispose();
			toolParsers.length = 0;
		}
	})();

	return stream;
};

/**
 * Map ThinkingLevel to Anthropic effort levels for adaptive thinking.
 * Note: effort "max" is available on all adaptive-thinking Claude models, while native
 * "xhigh" is only available on Opus 4.7/4.8, Sonnet 5, and Fable 5.
 */
function mapThinkingLevelToEffort(
	model: Model<"anthropic-messages">,
	level: SimpleStreamOptions["reasoning"],
): AnthropicEffort {
	const mapped = level ? model.thinkingLevelMap?.[level] : undefined;
	if (typeof mapped === "string") return mapped as AnthropicEffort;

	switch (level) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
			return "high";
		default:
			return "high";
	}
}

function prefersStrictSchema(tool: Tool): boolean {
	const config = tool.constrainedSampling;
	return !!config && config.type === "json_schema" && config.strict === "prefer";
}

// Evaluate the failed wire request only. Earlier checkpoints and payload hooks may have removed tools.
function hasPreferredStrictTool(context: Context, params: MessageCreateParamsStreaming): boolean {
	if (!context.tools?.length || params.tool_choice?.type === "none") return false;
	const preferred = new Set<string>();
	for (const tool of context.tools) {
		if (prefersStrictSchema(tool)) preferred.add(tool.name);
	}
	if (!preferred.size) return false;
	for (const tool of effectiveAnthropicTools(params)) {
		if ("strict" in tool && tool.strict && preferred.has(tool.name)) return true;
	}
	return false;
}

function effectiveAnthropicTools(params: MessageCreateParamsStreaming, instructionUpdates?: unknown[]) {
	let tools = params.tools ?? [];
	if (params.betas?.includes(INLINE_TOOLS_BETA)) {
		const registered = new Map(tools.map(tool => ["name" in tool ? tool.name : tool.type, tool]));
		const active = new Map([...registered].filter(([, tool]) => !("defer_loading" in tool && tool.defer_loading)));
		for (const message of params.messages) {
			if (message.role !== "system") continue;
			if (typeof message.content === "string") { instructionUpdates?.push(message.content); continue; }
			for (const block of message.content) {
				if (block.type === "text") instructionUpdates?.push(removeAnthropicCacheControl(block));
				else if (block.type === "tool_addition" && block.tool.type === "tool_definition") {
					const definition = block.tool.definition;
					const name = "name" in definition ? definition.name : definition.type;
					registered.set(name, definition);
					if ("defer_loading" in definition && definition.defer_loading) active.delete(name);
					else active.set(name, definition);
				} else if (block.type === "tool_addition" && block.tool.type === "tool_reference") {
					const definition = registered.get(block.tool.name);
					if (definition) active.set(block.tool.name, definition);
				} else if (block.type === "tool_removal" && block.tool.type === "tool_reference") active.delete(block.tool.name);
			}
		}
		tools = [...active.values()];
	}
	return tools;
}

export function observeAnthropicEffectiveDispatch(
	options: AnthropicOptions | undefined,
	model: Model<"anthropic-messages">,
	params: MessageCreateParamsStreaming,
): void {
	if (!options?.onEffectiveDispatch) return;
	const instructionUpdates: unknown[] | undefined = params.betas?.includes(INLINE_TOOLS_BETA) ? [] : undefined;
	const tools = effectiveAnthropicTools(params, instructionUpdates);
	let instructions: unknown = Array.isArray(params.system)
		? params.system.map(removeAnthropicCacheControl) : (params.system ?? null);
	if (instructionUpdates?.length) instructions = [instructions, ...instructionUpdates];
	const cache = extractAnthropicCacheMetadata(params);
	const neutralTools = tools.map(removeAnthropicCacheControl);
	observeEffectiveDispatch(options, model, {
		transport: "sse",
		previousResponseMode: "none",
		instructionPrefix: instructions,
		orderedToolDefinitions: neutralTools,
		orderedToolIdentifiers: tools.map((tool) => "name" in tool ? tool.name : tool.type),
		cacheRetention: cache.retention,
		cachePolicy: cache.policy,
		cacheBoundary: cache.boundary,
	});
}

function removeAnthropicCacheControl(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const { cache_control: _cacheControl, ...neutral } = value as Record<string, unknown>;
	return neutral;
}

function extractAnthropicCacheMetadata(params: MessageCreateParamsStreaming): {
	retention: unknown;
	policy: unknown;
	boundary: unknown;
} {
	const markers: unknown[] = [];
	const anchors: string[] = [];
	if (Array.isArray(params.system)) {
		for (const block of params.system) {
			const marker = cacheControlMarker(block);
			if (marker !== undefined) {
				markers.push(marker);
				anchors.push("system");
			}
		}
	}
	for (let messageIndex = 0; messageIndex < params.messages.length; messageIndex++) {
		const message = params.messages[messageIndex];
		const content = message?.content;
		if (!Array.isArray(content)) continue;
		for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
			const marker = cacheControlMarker(content[blockIndex]);
			if (marker === undefined) continue;
			markers.push(marker);
			anchors.push(
				messageIndex === params.messages.length - 1 && message?.role === "user" && blockIndex === content.length - 1
					? "last-user:last-cacheable-block"
					: `message:${messageIndex}:${blockIndex}:${message?.role ?? "unknown"}`,
			);
		}
	}
	for (let index = 0; index < (params.tools?.length ?? 0); index++) {
		const marker = cacheControlMarker(params.tools?.[index]);
		if (marker === undefined) continue;
		markers.push(marker);
		anchors.push(index === (params.tools?.length ?? 0) - 1 ? "last-tool" : `tool:${index}`);
	}
	const summary = summarizeCacheMarkerMetadata(markers);
	return {
		retention: summary.retention,
		policy: summary.policy,
		boundary: anchors,
	};
}

function cacheControlMarker(value: unknown): unknown {
	if (!value || typeof value !== "object") return undefined;
	return (value as Record<string, unknown>).cache_control;
}

export const streamSimple: StreamFunction<"anthropic-messages", SimpleStreamOptions> = (
	model: Model<"anthropic-messages">,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	assertRequestAuth(model.provider, options?.apiKey, options?.headers);

	const base: AnthropicOptions = {
		...buildBaseOptions(model, context, options, options?.apiKey),
		toolChoice: options?.toolChoice,
		anthropicSchemaRetry: options?.anthropicSchemaRetry,
	};
	const capabilities = getModelCapabilities(model);
	const reasoning = clampThinkingLevel(model, options?.reasoning ?? (isClaude56(model) ? "medium" : "off"));
	if (reasoning === "off") {
		return stream(model, context, { ...base, thinkingEnabled: false } satisfies AnthropicOptions);
	}

	// For models with adaptive thinking: use an effort level.
	// For older models: use budget-based thinking.
	if (capabilities.reasoning.mode === "adaptive") {
		const effort = mapThinkingLevelToEffort(model, reasoning);
		return stream(model, context, {
			...base,
			thinkingEnabled: true,
			effort,
		} satisfies AnthropicOptions);
	}

	// Undefined means the caller did not request an output cap; let the helper use the model cap.
	// Do not coerce to 0 here, or the thinking budget would become the entire max_tokens value.
	const adjusted = adjustMaxTokensForThinking(
		base.maxTokens,
		model.maxTokens,
		reasoning,
		options?.thinkingBudgets,
	);

	const maxTokens = clampMaxTokensToContext(model, context, adjusted.maxTokens);

	return stream(model, context, {
		...base,
		maxTokens,
		thinkingEnabled: true,
		thinkingBudgetTokens: Math.min(adjusted.thinkingBudget, Math.max(0, maxTokens - 1024)),
	} satisfies AnthropicOptions);
};

function createClient(
	model: Model<"anthropic-messages">,
	apiKey: string | undefined,
	interleavedThinking: boolean,
	useFineGrainedToolStreamingBeta: boolean,
	optionsHeaders?: ProviderHeaders,
	fetch?: typeof globalThis.fetch,
	dynamicHeaders?: Record<string, string>,
	sessionId?: string,
): Anthropic {
	// Adaptive thinking models have interleaved thinking built in, so skip the beta header.
	const needsInterleavedBeta = interleavedThinking && getModelCapabilities(model).reasoning.mode !== "adaptive";
	const betaFeatures: string[] = [];
	if (useFineGrainedToolStreamingBeta) {
		betaFeatures.push(FINE_GRAINED_TOOL_STREAMING_BETA);
	}
	if (needsInterleavedBeta) {
		betaFeatures.push(INTERLEAVED_THINKING_BETA);
	}

	// Copilot: Bearer auth, selective betas.
	if (model.provider === "github-copilot") {
		const client = new ExplicitAuthAnthropic({
			apiKey: null,
			authToken: apiKey ?? null,
			baseURL: model.baseUrl,
			dangerouslyAllowBrowser: true,
			fetch,
			defaultHeaders: mergeClientHeaders(
				{
					accept: "application/json",
					"anthropic-dangerous-direct-browser-access": "true",
					...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
				},
				model.headers,
				dynamicHeaders,
				optionsHeaders,
			),
		});

		return client;
	}

	// API key or header-owned auth.
	const sessionAffinityHeaders: ProviderHeaders =
		sessionId && getAnthropicCompat(model).sendSessionAffinityHeaders ? { "x-session-affinity": sessionId } : {};
	const defaultHeaders = mergeClientHeaders(
		{
			accept: "application/json",
			"anthropic-dangerous-direct-browser-access": "true",
			...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
		},
		sessionAffinityHeaders,
		model.headers,
		optionsHeaders,
	);
	const client = new ExplicitAuthAnthropic({
		apiKey: apiKey ?? null,
		authToken: null,
		baseURL: model.baseUrl,
		dangerouslyAllowBrowser: true,
		fetch,
		defaultHeaders,
	});

	return client;
}

interface AnthropicRequestState {
	value?: AnthropicContextCheckpoint | null;
	claude56: boolean;
	schemaRetry: boolean;
}

function buildParams(
	model: Model<"anthropic-messages">,
	context: Context,
	options: AnthropicOptions | undefined,
	checkpoint: AnthropicRequestState,
): MessageCreateParamsStreaming {
	const { cacheControl } = getCacheControl(model, options?.cacheRetention, options?.env);
	const compat = getAnthropicCompat(model);
	const capabilities = getModelCapabilities(model);
	const wireContext = contextForModelCapabilities(model, context);
	const transformedMessages = transformMessages(wireContext.messages, model, normalizeToolCallId);
	const nativeEnabled = capabilities.toolCalling && compat.supportsMidConvoSystemMessages && compat.supportsMidConvoToolChanges;
	const effort = compat.supportsMidConvoEffort && capabilities.reasoning.mode === "adaptive" && options?.thinkingEnabled ?
		options.effort ?? "high" : undefined;
	const effortModel = effort ? model : undefined;
	const strictTools = compat.supportsStrictTools && capabilities.strictToolSchema;
	const nativeHistory = nativeEnabled ? prepareInlineToolHistory(model, { ...wireContext, messages: transformedMessages },
		`${compat.supportsEagerToolInputStreaming}:${strictTools}${checkpoint.schemaRetry ? ":retry" : ""}`,
		tools => convertTools(structuredClone(tools), compat.supportsEagerToolInputStreaming, strictTools, checkpoint)) : undefined;
	const positions = nativeHistory ? new Map<Message, number>() : undefined;
	const nativeMessages = nativeHistory ? insertInlineToolUpdates(
		convertMessages(transformedMessages, cacheControl, compat.allowEmptySignature, undefined, undefined, positions, effortModel),
		positions!, nativeHistory) : undefined;
	const inline = nativeMessages ? nativeHistory : undefined;
	checkpoint.value = inline ? inline.checkpoint :
		context.messages.some(message => message.role === "assistant" && message.anthropicContext) ? null : undefined;
	const normalizeToolName = (name: string) => name;
	const toolPlacement = inline ? undefined : splitDeferredTools(
		{ ...wireContext, messages: transformedMessages },
		compat.supportsToolReferences && capabilities.deferredTools,
		normalizeToolName,
	);
	let immediateTools = toolPlacement?.immediate ?? [];
	let deferredTools = toolPlacement ? [...toolPlacement.deferred.values()] : [];
	if (immediateTools.length === 0 && deferredTools.length > 0) {
		immediateTools = deferredTools;
		deferredTools = [];
	}
	const deferredToolNames = new Set(deferredTools.map((tool) => normalizeToolName(tool.name)));
	const params: MessageCreateParamsStreaming = {
		model: model.id,
		messages: nativeMessages ?? convertMessages(
			transformedMessages,
			cacheControl,
			compat.allowEmptySignature,
			deferredToolNames,
			normalizeToolName,
			undefined,
			effortModel,
		),
		max_tokens: clampMaxTokensToContext(model, context, options?.maxTokens ?? model.maxTokens),
		stream: true,
		...(inline ? { betas: [INLINE_TOOLS_BETA] } : {}),
	};

	const systemPrompt = inline ? inline.initial.systemPrompt : wireContext.systemPrompt;
	if (systemPrompt) {
		params.system = [
			{
				type: "text",
				text: sanitizeSurrogates(systemPrompt),
				...(cacheControl ? { cache_control: cacheControl } : {}),
			},
		];
	}

	// Temperature is incompatible with extended thinking and unsupported on Claude Opus 4.7+.
	if (options?.temperature !== undefined && !options?.thinkingEnabled && compat.supportsTemperature) {
		params.temperature = options.temperature;
	}

	if (inline) {
		params.tools = [...convertTools(structuredClone(inline.initial.tools), compat.supportsEagerToolInputStreaming,
			strictTools, checkpoint,
			compat.supportsCacheControlOnTools ? cacheControl : undefined), createInlineToolPlaceholder()];
	} else if (immediateTools.length > 0 || deferredTools.length > 0) {
		params.tools = [
			...convertTools(
				immediateTools,
				compat.supportsEagerToolInputStreaming,
				strictTools, checkpoint,
				compat.supportsCacheControlOnTools ? cacheControl : undefined,
			),
			...convertTools(
				deferredTools,
				compat.supportsEagerToolInputStreaming,
				strictTools, checkpoint,
				undefined,
				true,
			),
		];
	}
	if (inline && model.contextWindow > 0) {
		// Reported usage already includes earlier inline definitions. Only add later
		// declarations; without usage, include the initial prefix and all updates.
		const estimate = estimateContextTokens(transformedMessages);
		let inputTokens = estimate.tokens;
		if (estimate.lastUsageIndex === null || estimate.lastUsageIndex < inline.initialIndex) {
			inputTokens += estimateTextTokens(JSON.stringify(params.tools)) + estimateTextTokens(systemPrompt ?? "");
		}
		for (let i = (estimate.lastUsageIndex ?? -1) + 1; i < transformedMessages.length; i++) {
			const blocks = inline.updates.get(transformedMessages[i]);
			if (blocks?.length) inputTokens += estimateTextTokens(JSON.stringify(blocks));
		}
		if (inline.tail.length) inputTokens += estimateTextTokens(JSON.stringify(inline.tail));
		params.max_tokens = Math.min(params.max_tokens, Math.max(1, model.contextWindow - inputTokens - CONTEXT_SAFETY_TOKENS));
	}

	// Configure thinking mode: adaptive, budget-based, or explicitly disabled.
	if (capabilities.reasoning.mode !== "none") {
		if (options?.thinkingEnabled) {
			// Default to "summarized" so Opus 4.7 and Mythos Preview behave like
			// older Claude 4 models (whose API default is also "summarized").
			const display: AnthropicThinkingDisplay = options.thinkingDisplay ?? "summarized";
			if (capabilities.reasoning.mode === "adaptive") {
				// Adaptive thinking: Claude decides when and how much to think.
				if (effort) {
					params.thinking = { type: "adaptive", display, block_binding: { prefix_mismatch_behavior: "drop_block" } };
					params.output_config = { effort: "low" };
					(params.betas ??= []).push(MID_CONVERSATION_OUTPUT_CONFIG_BETA, THINKING_BINDING_CONTROLS_BETA);
					params.messages.push(effortMessage(effort));
				} else {
					params.thinking = { type: "adaptive", display };
				}
				if (!effort && options.effort) {
					// The Anthropic SDK types can lag newly supported effort values such as "xhigh".
					params.output_config =
						options.effort === "xhigh"
							? ({ effort: options.effort } as unknown as NonNullable<
									MessageCreateParamsStreaming["output_config"]
								>)
							: { effort: options.effort };
				}
			} else {
				// Budget-based thinking for older models
				params.thinking = {
					type: "enabled",
					budget_tokens: options.thinkingBudgetTokens || 1024,
					display,
				};
				if (inline && params.thinking.budget_tokens >= params.max_tokens) {
					throw new Error("Request preparation blocked: inline context leaves insufficient capacity for the configured thinking budget. Compact context before retrying.");
				}
			}
		} else if (options?.thinkingEnabled === false && capabilities.reasoning.levels.includes("off")) {
			params.thinking = { type: "disabled" };
		}
	}

	if (options?.metadata) {
		const userId = options.metadata.user_id;
		if (typeof userId === "string") {
			params.metadata = { user_id: userId };
		}
	}

	if (capabilities.toolCalling && options?.toolChoice) {
		if (typeof options.toolChoice === "string") {
			params.tool_choice = { type: options.toolChoice };
		} else {
			params.tool_choice = options.toolChoice;
		}
	}

	return params;
}

// Normalize tool call IDs to match Anthropic's required pattern and length
function normalizeToolCallId(id: string): string {
	return id.replace(TOOL_CALL_ID_SANITIZE_PATTERN, "_").slice(0, 64);
}

function convertToolResult(
	msg: ToolResultMessage,
	deferredToolNames: ReadonlySet<string>,
	loadedToolNames: Set<string>,
	normalizeToolName: (name: string) => string,
): { toolResult: ContentBlockParam; siblingContent: ContentBlockParam[] } {
	const references: Array<{ type: "tool_reference"; tool_name: string }> = [];
	for (const name of msg.addedToolNames ?? []) {
		const normalizedName = normalizeToolName(name);
		if (!deferredToolNames.has(normalizedName) || loadedToolNames.has(normalizedName)) continue;
		loadedToolNames.add(normalizedName);
		references.push({
			type: "tool_reference",
			tool_name: name,
		});
	}
	const convertedContent = convertContentBlocks(msg.content);
	// Anthropic rejects tool references mixed with ordinary tool-result content.
	return {
		toolResult: {
			type: "tool_result",
			tool_use_id: msg.toolCallId,
			content: references.length > 0 ? references : convertedContent,
			is_error: msg.isError,
		},
		siblingContent:
			references.length === 0
				? []
				: typeof convertedContent === "string"
					? [{ type: "text", text: convertedContent }]
					: convertedContent,
	};
}

type EffortMessage = MessageParam & { output_config: { effort: AnthropicEffort } };

function effortMessage(effort: AnthropicEffort): EffortMessage {
	return { role: "system", content: [], output_config: { effort } };
}

function isAnthropicEffort(value: unknown): value is AnthropicEffort {
	return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

function convertMessages(
	transformedMessages: Message[],
	cacheControl?: CacheControlEphemeral,
	allowEmptySignature = false,
	deferredToolNames: ReadonlySet<string> = new Set(),
	normalizeToolName: (name: string) => string = (name) => name,
	assistantPositions?: Map<Message, number>,
	effortModel?: Model<"anthropic-messages">,
): MessageParam[] {
	const params: MessageParam[] = [];
	const loadedToolNames = new Set<string>();

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];

		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				if (msg.content.trim().length > 0) {
					params.push({
						role: "user",
						content: sanitizeSurrogates(msg.content),
					});
				}
			} else {
				const blocks: ContentBlockParam[] = msg.content.map((item) => {
					if (item.type === "text") {
						return {
							type: "text",
							text: sanitizeSurrogates(item.text),
						};
					} else {
						return {
							type: "image",
							source: {
								type: "base64",
								media_type: item.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
								data: item.data,
							},
						};
					}
				});
				const filteredBlocks = blocks.filter((b) => {
					if (b.type === "text") {
						return b.text.trim().length > 0;
					}
					return true;
				});
				if (filteredBlocks.length === 0) continue;
				params.push({
					role: "user",
					content: filteredBlocks,
				});
			}
		} else if (msg.role === "assistant") {
			const blocks: ContentBlockParam[] = [];

			for (const block of msg.content) {
				if (block.type === "text") {
					if (block.text.trim().length === 0) continue;
					blocks.push({
						type: "text",
						text: sanitizeSurrogates(block.text),
					});
				} else if (block.type === "thinking") {
					// Redacted thinking: pass the opaque payload back as redacted_thinking
					if (block.redacted) {
						blocks.push({
							type: "redacted_thinking",
							data: block.thinkingSignature!,
						});
						continue;
					}
					const thinkingSignature = block.thinkingSignature;
					const hasThinkingSignature = !!thinkingSignature && thinkingSignature.trim().length > 0;
					if (block.thinking.trim().length === 0 && !hasThinkingSignature) continue;
					// If thinking signature is missing/empty (e.g., from aborted stream),
					// convert to plain text for Anthropic. Some compatible providers emit
					// and accept empty signatures, so let marked models preserve the block.
					if (!hasThinkingSignature) {
						blocks.push(
							allowEmptySignature
								? {
										type: "thinking",
										thinking: sanitizeSurrogates(block.thinking),
										signature: "",
									}
								: {
										type: "text",
										text: sanitizeSurrogates(block.thinking),
									},
						);
					} else {
						blocks.push({
							type: "thinking",
							thinking: sanitizeSurrogates(block.thinking),
							signature: thinkingSignature,
						});
					}
				} else if (block.type === "toolCall") {
					blocks.push({
						type: "tool_use",
						id: block.id,
						name: block.name,
						input: block.arguments ?? {},
					});
				}
			}
			if (blocks.length === 0) continue;
			assistantPositions?.set(msg, params.length);
			if (effortModel && msg.provider === effortModel.provider && msg.model === effortModel.id && msg.api === effortModel.api &&
				isAnthropicEffort(msg.providerThinkingLevel)) params.push(effortMessage(msg.providerThinkingLevel));
			params.push({
				role: "assistant",
				content: blocks,
			});
		} else if (msg.role === "toolResult") {
			// Collect all consecutive toolResult messages, needed for z.ai Anthropic endpoint.
			const toolResults: ContentBlockParam[] = [];
			const siblingContent: ContentBlockParam[] = [];
			let j = i;
			while (j < transformedMessages.length && transformedMessages[j].role === "toolResult") {
				const converted = convertToolResult(
					transformedMessages[j] as ToolResultMessage,
					deferredToolNames,
					loadedToolNames,
					normalizeToolName,
				);
				toolResults.push(converted.toolResult);
				siblingContent.push(...converted.siblingContent);
				j++;
			}

			// Skip the messages we've already processed.
			i = j - 1;

			// Displaced reference-bearing results must follow every tool_result block.
			params.push({
				role: "user",
				content: [...toolResults, ...siblingContent],
			});
		}
	}

	// Add cache_control to the last user message to cache conversation history
	if (cacheControl && params.length > 0) {
		const lastMessage = params[params.length - 1];
		if (lastMessage.role === "user") {
			if (Array.isArray(lastMessage.content)) {
				const lastBlock = lastMessage.content[lastMessage.content.length - 1];
				if (
					lastBlock &&
					(lastBlock.type === "text" || lastBlock.type === "image" || lastBlock.type === "tool_result")
				) {
					(lastBlock as any).cache_control = cacheControl;
				}
			} else if (typeof lastMessage.content === "string") {
				lastMessage.content = [
					{
						type: "text",
						text: lastMessage.content,
						cache_control: cacheControl,
					},
				] as any;
			}
		}
	}

	return params;
}

function shouldUseFineGrainedToolStreamingBeta(model: Model<"anthropic-messages">, context: Context): boolean {
	return !!context.tools?.length && !getAnthropicCompat(model).supportsEagerToolInputStreaming;
}

function convertTools(
	tools: Tool[],
	supportsEagerToolInputStreaming: boolean,
	supportsStrictTools: boolean,
	state: AnthropicRequestState,
	cacheControl?: CacheControlEphemeral,
	deferLoading = false,
): Anthropic.Messages.Tool[] {
	if (!tools) return [];

	return tools.map((tool, index) => {
		const strict = state.schemaRetry && prefersStrictSchema(tool) ? undefined :
			resolveJsonSchemaStrictSampling(tool, supportsStrictTools,
				state.claude56 ? isClaude56StrictUnsupportedKeyword : isAnthropicStrictUnsupportedKeyword);
		const parameters = getJsonSchemaToolParameters(tool, strict);
		const schema = parameters as { properties?: unknown; required?: string[]; $defs?: unknown; definitions?: unknown };
		const legacyInputSchema: { type: "object"; properties: unknown; required: string[]; $defs?: unknown; definitions?: unknown } = {
			type: "object" as const,
			properties: schema.properties ?? {},
			required: schema.required ?? [],
		};
		// Preserve targets of nested $refs without forwarding unsupported root keywords.
		if (schema.$defs !== undefined) legacyInputSchema.$defs = schema.$defs;
		if (schema.definitions !== undefined) legacyInputSchema.definitions = schema.definitions;
		const inputSchema =
			strict === true
				? {
						...(parameters as Record<string, unknown>),
						...legacyInputSchema,
					}
				: legacyInputSchema;

		return {
			name: tool.name,
			description: tool.description,
			...(supportsEagerToolInputStreaming ? { eager_input_streaming: true } : {}),
			...(strict === true ? { strict: true } : {}),
			input_schema: inputSchema,
			...(deferLoading ? { defer_loading: true } : {}),
			...(cacheControl && index === tools.length - 1 ? { cache_control: cacheControl } : {}),
		};
	});
}

function mapStopReason(
	reason: Anthropic.Messages.StopReason | string,
	stopDetails?: RefusalStopDetails | null,
): { stopReason: StopReason; errorMessage?: string } {
	switch (reason) {
		case "end_turn":
			return { stopReason: "stop" };
		case "max_tokens":
			return { stopReason: "length" };
		case "tool_use":
			return { stopReason: "toolUse" };
		case "refusal":
			return {
				stopReason: "error",
				errorMessage: stopDetails?.explanation || `The model refused to complete the request`,
			};
		case "schema_enforcement_failed":
			return { stopReason: "error", errorMessage: "Claude could not satisfy the output schema (schema_enforcement_failed). Response discarded." };
		case "pause_turn": // Stop is good enough -> resubmit
			return { stopReason: "stop" };
		case "stop_sequence":
			return { stopReason: "stop" }; // We don't supply stop sequences, so this should never happen
		case "sensitive": // Content flagged by safety filters (not yet in SDK types)
			return { stopReason: "error", errorMessage: "Provider stopped with: sensitive" };
		default:
			// Handle unknown stop reasons gracefully (API may add new values)
			throw new Error(`Unhandled stop reason: ${reason}`);
	}
}
