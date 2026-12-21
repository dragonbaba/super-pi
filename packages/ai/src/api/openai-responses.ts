import OpenAI from "openai";
import { observeRequestBody } from "../utils/request-body-observer.ts";
import { annotateRequestBodyFailure } from "../utils/request-body-size.ts";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import { clampThinkingLevel } from "../models.ts";
import { capabilityCacheRetention, contextForModelCapabilities, getModelCapabilities, mergeSamplingParams, sanitizeCapabilityRequest } from "../model-capabilities.ts";
import { assertResponsesAudio } from "../responses-audio.ts";
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	Context,
	Model,
	OpenAIResponsesCompat,
	ProviderEnv,
	ProviderHeaders,
	SimpleStreamOptions,
	StreamOptions,
	Usage,
} from "../types.ts";

export const streamedToolArgumentOwnership = "mutation-with-generation" as const;
import { splitDeferredTools } from "../utils/deferred-tools.ts";
import { formatProviderError, normalizeProviderError, recordProviderFailure } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { observeEffectiveDispatch } from "../utils/effective-dispatch.ts";
import { headersToRecord } from "../utils/headers.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { createGrammarToolInputProperties } from "./constrained-sampling.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./github-copilot-headers.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import { OPENAI_RESPONSES_SAMPLING_RESERVED_KEYS } from "./openai-sampling-reserved.ts";
import { RESPONSES_TOOL_CALL_PROVIDERS, type ResponsesReplayCursor, convertResponsesMessages, convertResponsesTools, effectiveResponsesEffort, processResponsesStream, supportsResponsesEffortUpdates, type ResponsesEffortHistory } from "./openai-responses-shared.ts";
import { buildBaseOptions, clampMaxTokensToContext, resolveSamplingParams } from "./simple-options.ts";

export { createGrammarToolInputProperties, processResponsesStream, effectiveResponsesEffort };
export { convertAssistantResponseItems } from "./openai-responses-shared.ts";

// OpenAI Responses rejects max_output_tokens below 16: https://github.com/earendil-works/pi/issues/6265
const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16;

function hasHeader(headers: ProviderHeaders | undefined, name: string): boolean {
	if (!headers) return false;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && value !== null && value.trim().length > 0) return true;
	}
	return false;
}

function getClientApiKey(provider: string, apiKey: string | undefined, headers: ProviderHeaders | undefined): string {
	if (apiKey) return apiKey;
	if (hasHeader(headers, "authorization") || hasHeader(headers, "cf-aig-authorization")) return "unused";
	throw new Error(`No API key for provider: ${provider}`);
}

function detectSessionAffinityFormat(model: Pick<Model<"openai-responses">, "provider" | "baseUrl">) {
	return model.provider === "openrouter" || model.baseUrl.includes("openrouter.ai") ? "openrouter" : "openai";
}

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

function getCompat(model: Model<"openai-responses">): Required<OpenAIResponsesCompat> {
	return {
		supportsMidConvoEffort: supportsResponsesEffortUpdates(model),
		supportsDeveloperRole: model.compat?.supportsDeveloperRole ?? true,
		sessionAffinityFormat: model.compat?.sessionAffinityFormat ?? detectSessionAffinityFormat(model),
		supportsLongCacheRetention: model.compat?.supportsLongCacheRetention ?? true,
		supportsStrictMode: model.compat?.supportsStrictMode ?? false,
		supportsOpenAIGrammarTools: model.compat?.supportsOpenAIGrammarTools ?? false,
		supportsToolSearch: model.compat?.supportsToolSearch ?? false,
		supportsExplicitPromptCacheMode: model.compat?.supportsExplicitPromptCacheMode ?? false,
	};
}

function getPromptCacheRetention(
	compat: Required<OpenAIResponsesCompat>,
	cacheRetention: CacheRetention,
): "24h" | undefined {
	return cacheRetention === "long" && compat.supportsLongCacheRetention ? "24h" : undefined;
}

function formatOpenAIResponsesError(error: unknown): string {
	return formatProviderError(normalizeProviderError(error), "OpenAI API error");
}

// OpenAI Responses-specific options
export interface OpenAIResponsesOptions extends StreamOptions {
	reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	reasoningSummary?: "auto" | "detailed" | "concise" | null;
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	toolChoice?: ResponseCreateParamsStreaming["tool_choice"];
}

/**
 * Generate function for OpenAI Responses API
 */
export const stream = (
	model: Model<"openai-responses">,
	context: Context,
	options?: OpenAIResponsesOptions,
	replay?: ResponsesReplayCursor,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	// Start async processing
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

		try {
			// Create OpenAI client
			const apiKey = getClientApiKey(model.provider, options?.apiKey, options?.headers);
			const cacheRetention = capabilityCacheRetention(
				model,
				resolveCacheRetention(options?.cacheRetention, options?.env),
			);
			const cacheSessionId = cacheRetention === "none" ? undefined : options?.sessionId;
			const compat = getCompat(model);
			const capabilityContext = contextForModelCapabilities(model, context);
			const grammarToolInputProperties = createGrammarToolInputProperties(
				capabilityContext.tools,
				compat.supportsOpenAIGrammarTools,
			);
			const client = createClient(model, context, apiKey, options?.headers, observeRequestBody(options?.fetch, options?.onRequestBodyBytes), cacheSessionId);
			let params = buildOpenAIResponsesRequestBody(model, context, options, compat, grammarToolInputProperties, output, replay);
			const nextParams = await options?.onPayload?.(params, model, options);
			if (nextParams !== undefined) {
				params = nextParams as ResponseCreateParamsStreaming;
			}
			assertResponsesAudio(model, capabilityContext, params);
			if (options?.onPayload && output.providerThinkingLevel !== undefined) {
				// A delta inherits earlier configuration items from the prior response.
				const inherited = params.previous_response_id ? output.providerThinkingLevel : params.reasoning?.effort;
				output.providerThinkingLevel = effectiveResponsesEffort(params.input, inherited);
			}
			const requestServiceTier = params.service_tier;
			observeOpenAIResponsesEffectiveDispatch(options, model, params);
			const requestOptions = {
				...(options?.signal ? { signal: options.signal } : {}),
				...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
				maxRetries: 0,
			};
			const { data: openaiStream, response } = await retryProviderRequest(
				() => client.responses.create(params, requestOptions).withResponse(),
				{
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: options?.signal,
				},
			);
			await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			stream.push({ type: "start", partial: output });

			await processResponsesStream(openaiStream, output, stream, model, {
				serviceTier: requestServiceTier,
				grammarToolInputProperties,
				applyServiceTierPricing: (usage, serviceTier) => applyServiceTierPricing(usage, serviceTier, model),
			});

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "pending") {
				throw new Error("OpenAI Responses stream ended without a stop reason");
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}

			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			recordProviderFailure(output, error);
			output.errorMessage = formatOpenAIResponsesError(error);
			annotateRequestBodyFailure(error, output);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

export const streamSimple = (
	model: Model<"openai-responses">,
	context: Context,
	options?: SimpleStreamOptions,
	replay?: ResponsesReplayCursor,
): AssistantMessageEventStream => {
	getClientApiKey(model.provider, options?.apiKey, options?.headers);

	const base: OpenAIResponsesOptions = {
		...buildBaseOptions(model, context, options, options?.apiKey),
		toolChoice: options?.toolChoice,
	};
	const clampedReasoning = clampThinkingLevel(model, options?.reasoning ?? "off");
	const reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;

	return stream(model, context, {
		...base,
		reasoningEffort,
	} satisfies OpenAIResponsesOptions, replay);
};

function createClient(
	model: Model<"openai-responses">,
	context: Context,
	apiKey: string,
	optionsHeaders?: ProviderHeaders,
	fetch?: typeof globalThis.fetch,
	sessionId?: string,
) {
	const compat = getCompat(model);
	const headers: ProviderHeaders = { "User-Agent": getPiUserAgent(), ...model.headers };
	if (model.provider === "github-copilot") {
		const hasImages = hasCopilotVisionInput(context.messages);
		const copilotHeaders = buildCopilotDynamicHeaders({
			messages: context.messages,
			hasImages,
		});
		Object.assign(headers, copilotHeaders);
	}

	if (sessionId) {
		if (compat.sessionAffinityFormat === "openrouter") {
			headers["x-session-id"] = sessionId;
		} else {
			if (compat.sessionAffinityFormat === "openai") {
				headers.session_id = sessionId;
			}
			headers["x-client-request-id"] = sessionId;
		}
	}

	// Merge options headers last so they can override defaults
	if (optionsHeaders) {
		Object.assign(headers, optionsHeaders);
	}

	return new OpenAI({
		apiKey,
		baseURL: model.baseUrl,
		dangerouslyAllowBrowser: true,
		fetch,
		defaultHeaders: headers,
	});
}

export function observeOpenAIResponsesEffectiveDispatch(
	options: OpenAIResponsesOptions | undefined,
	model: Model<"openai-responses">,
	params: ResponseCreateParamsStreaming,
): void {
	const cacheParams = params as ResponseCreateParamsStreaming & {
		prompt_cache_options?: unknown;
	};
	const instructionPrefix = params.instructions ?? (Array.isArray(params.input)
		? params.input.filter((item) => "role" in item && (item.role === "system" || item.role === "developer"))
		: []);
	const tools = params.tools ?? [];
	observeEffectiveDispatch(options, model, {
		transport: "sse",
		previousResponseMode: params.previous_response_id ? "response-id" : "none",
		instructionPrefix,
		orderedToolDefinitions: tools,
		orderedToolIdentifiers: tools.map((tool) => "name" in tool && typeof tool.name === "string" ? tool.name : tool.type),
		cacheKey: params.prompt_cache_key,
		cacheRetention: { promptCacheRetention: params.prompt_cache_retention ?? null },
		cachePolicy: {
			promptCacheOptions: cacheParams.prompt_cache_options ?? null,
		},
		cacheBoundary: null,
	});
}

export function buildOpenAIResponsesRequestBody(
	model: Model<"openai-responses">,
	context: Context,
	options: OpenAIResponsesOptions | undefined,
	compat: Required<OpenAIResponsesCompat> = getCompat(model),
	grammarToolInputProperties: ReadonlyMap<string, string> = createGrammarToolInputProperties(
		context.tools,
		compat.supportsOpenAIGrammarTools,
	),
	output?: AssistantMessage,
	replay?: ResponsesReplayCursor,
) {
	const capabilities = getModelCapabilities(model);
	const supportsStrictMode = compat.supportsStrictMode && capabilities.strictToolSchema;
	const wireContext = contextForModelCapabilities(model, context);
	const toolPlacement = splitDeferredTools(wireContext, compat.supportsToolSearch && capabilities.deferredTools);
	const thinkingLevel = clampThinkingLevel(model, options?.reasoningEffort ?? (options?.reasoningSummary ? "medium" : "off"));
	const effort = thinkingLevel !== "off" ? (model.thinkingLevelMap?.[thinkingLevel] ?? thinkingLevel) :
		model.provider !== "github-copilot" && model.thinkingLevelMap?.off !== null ? (model.thinkingLevelMap?.off ?? "none") : undefined;
	const effortHistory: ResponsesEffortHistory | undefined = effort && compat.supportsMidConvoEffort && capabilities.reasoning.mode !== "none" ? { current: effort } : undefined;
	const messages = convertResponsesMessages(model, wireContext, RESPONSES_TOOL_CALL_PROVIDERS, {
		replay,
		effort: effortHistory,
		grammarToolInputProperties,
		deferredTools: toolPlacement.deferred,
		toolOptions: {
			supportsStrictMode,
			supportsOpenAIGrammarTools: compat.supportsOpenAIGrammarTools,
		},
	});

	const cacheRetention = capabilityCacheRetention(model, resolveCacheRetention(options?.cacheRetention, options?.env));
	const disableImplicitPromptCache = cacheRetention === "none" && compat.supportsExplicitPromptCacheMode;
	const params: ResponseCreateParamsStreaming & { prompt_cache_options?: { mode: "explicit" } } = {
		model: model.id,
		input: messages,
		stream: true,
		prompt_cache_key: cacheRetention === "none" ? undefined : clampOpenAIPromptCacheKey(options?.sessionId),
		prompt_cache_retention: getPromptCacheRetention(compat, cacheRetention),
		prompt_cache_options: disableImplicitPromptCache ? { mode: "explicit" } : undefined,
		store: false,
	};

	if (options?.maxTokens) {
		params.max_output_tokens = clampMaxTokensToContext(model, context, options.maxTokens, OPENAI_RESPONSES_MIN_OUTPUT_TOKENS);
	}

	if (options?.temperature !== undefined) {
		params.temperature = options?.temperature;
	}

	if (options?.serviceTier !== undefined) {
		params.service_tier = options.serviceTier;
	}

	if (toolPlacement.immediate.length > 0) {
		params.tools = convertResponsesTools(toolPlacement.immediate, {
			supportsStrictMode,
			supportsOpenAIGrammarTools: compat.supportsOpenAIGrammarTools,
		});
	}

	if (capabilities.toolCalling && options?.toolChoice !== undefined) {
		params.tool_choice = options.toolChoice;
	}

	if (capabilities.reasoning.mode !== "none") {
		if (effort !== undefined) {
			params.reasoning = {
				effort: (effortHistory?.initial ?? effort) as NonNullable<typeof params.reasoning>["effort"],
			};
			if (thinkingLevel !== "off") {
				params.reasoning.summary = options?.reasoningSummary || "auto";
				params.include = ["reasoning.encrypted_content"];
			}
			if (output && effortHistory) output.providerThinkingLevel = effort;
		}
		if (model.provider === "xai") params.include = ["reasoning.encrypted_content"];
	}

	// Merge generation-only custom keys; structural protocol fields remain capability-owned.
	mergeSamplingParams(
		params as unknown as Record<string, unknown>,
		resolveSamplingParams(model, thinkingLevel, options?.samplingParams),
		OPENAI_RESPONSES_SAMPLING_RESERVED_KEYS,
	);
	sanitizeCapabilityRequest(model, params as unknown as Record<string, unknown>);

	return params;
}

// OpenAI renamed Priority processing to Fast mode (2026-07-30) at the same price; GPT-6 reports "fast".
function getServiceTierCostMultiplier(
	model: Pick<Model<"openai-responses">, "id">,
	serviceTier: ResponseCreateParamsStreaming["service_tier"] | "fast" | undefined,
): number {
	switch (serviceTier) {
		case "flex":
			return 0.5;
		case "priority":
		case "fast":
			return model.id === "gpt-5.5" ? 2.5 : 2;
		default:
			return 1;
	}
}

function applyServiceTierPricing(
	usage: Usage,
	serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	model: Pick<Model<"openai-responses">, "id">,
) {
	const multiplier = getServiceTierCostMultiplier(model, serviceTier);
	if (multiplier === 1) return;

	usage.cost.input *= multiplier;
	usage.cost.output *= multiplier;
	usage.cost.cacheRead *= multiplier;
	usage.cost.cacheWrite *= multiplier;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
}
