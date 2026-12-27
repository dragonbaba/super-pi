/**
 * pi-messages API implementation.
 *
 * Streams pi's own message protocol directly to a backend: the request is a
 * single POST of `{ model, context, options }` to `<baseUrl>/messages`, the
 * response is an SSE stream of serialized assistant-message events plus a
 * terminal `done`/`error` event. This is the wire protocol spoken by the
 * Radius gateway, but any backend implementing it can be used, e.g. via a
 * models.json custom provider with `"api": "pi-messages"`.
 */

import type {
	AssistantMessage,
	AssistantMessageEvent,
	CacheRetention,
	Context,
	Model,
	ProviderEnv,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	ThinkingLevel,
	ToolCall,
} from "../types.ts";

export const streamedToolArgumentOwnership = "mutation-with-generation" as const;
import { capabilityCacheRetention, contextForModelCapabilities, getModelCapabilities } from "../model-capabilities.ts";
import { clampThinkingLevel } from "../models.ts";
import { appendAssistantMessageDiagnostic, createAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { recordProviderFailure } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { observeEffectiveDispatch } from "../utils/effective-dispatch.ts";
import { headersToRecord, providerHeadersToRecord } from "../utils/headers.ts";
import { IncrementalToolArguments } from "../utils/incremental-tool-arguments.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { TRAILING_SLASHES_PATTERN } from "./pi-messages-regex.ts";
import { clampMaxTokensToContext } from "./simple-options.ts";

const PI_MESSAGES_DECODE_OPTIONS = { stream: true } as const;
type StreamingPiToolCall = ToolCall & { toolArgsGeneration?: number };

export interface PiMessagesOptions extends StreamOptions {
	reasoning?: ThinkingLevel;
	toolChoice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
	/** Ask the backend for debug metadata (e.g. routing response headers). */
	debug?: boolean;
}

type PiMessagesUsage = AssistantMessage["usage"];
type PiMessagesStopReason = AssistantMessage["stopReason"];

/** Impact summary of a server-side message rewrite (e.g. a gateway policy). */
export type PiMessagesRewriteImpact = {
	policyId: string;
	policyVersion: number;
	changed: boolean;
	tokenCountChange: number;
	messageCountChange: number;
	systemPromptChanged: boolean;
};

/** Serialized assistant-message event as sent by a pi-messages backend. */
export type PiMessagesEvent =
	| { type: "start" }
	| { type: "text_start"; contentIndex: number }
	| { type: "text_delta"; contentIndex: number; delta: string }
	| { type: "text_end"; contentIndex: number; content: string; contentSignature?: string }
	| { type: "thinking_start"; contentIndex: number }
	| { type: "thinking_delta"; contentIndex: number; delta: string }
	| {
			type: "thinking_end";
			contentIndex: number;
			content: string;
			contentSignature?: string;
			redacted?: boolean;
	  }
	| { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
	| { type: "toolcall_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall }
	| {
			type: "done";
			reason: Extract<PiMessagesStopReason, "stop" | "length" | "toolUse">;
			usage: PiMessagesUsage;
			responseId?: string;
			rewrite?: PiMessagesRewriteImpact;
	  }
	| {
			type: "error";
			reason: Extract<PiMessagesStopReason, "aborted" | "error">;
			usage: PiMessagesUsage;
			errorMessage?: string;
			responseId?: string;
			rewrite?: PiMessagesRewriteImpact;
	  };

type PiMessagesErrorBody = {
	error?: {
		message?: unknown;
		code?: unknown;
		details?: unknown;
		[key: string]: unknown;
	};
};

export class PiMessagesResponseError extends Error {
	code?: string;
	readonly status?: number;
	readonly diagnosticDetails: Record<string, unknown>;

	constructor(message: string, code: string | undefined, diagnosticDetails: Record<string, unknown>) {
		super(message);
		this.name = "PiMessagesResponseError";
		if (typeof diagnosticDetails.status === "number") this.status = diagnosticDetails.status;
		this.code = code;
		this.diagnosticDetails = diagnosticDetails;
	}
}

function parsePiMessagesErrorBody(body: string): PiMessagesErrorBody | undefined {
	try {
		const parsed = JSON.parse(body) as PiMessagesErrorBody | null;
		const error = parsed?.error;
		return parsed && typeof error === "object" && error !== null && !Array.isArray(error) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function truncateDiagnosticString(value: string): string {
	const maxLength = 8192;
	return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

function formatPiMessagesResponseError(
	response: Response,
	body: string,
	errorBody: PiMessagesErrorBody | undefined,
): string {
	const message = typeof errorBody?.error?.message === "string" ? errorBody.error.message : undefined;
	const code = typeof errorBody?.error?.code === "string" ? errorBody.error.code : undefined;
	const suffix = message ?? body;
	const codeSuffix = code ? ` (${code})` : "";
	return `${response.status} ${response.statusText}: ${suffix}${codeSuffix}`;
}

function createPiMessagesResponseError(
	model: Model<"pi-messages">,
	url: URL,
	response: Response,
	body: string,
): PiMessagesResponseError {
	const errorBody = parsePiMessagesErrorBody(body);
	const code = typeof errorBody?.error?.code === "string" ? errorBody.error.code : undefined;
	return new PiMessagesResponseError(formatPiMessagesResponseError(response, body, errorBody), code, {
		version: 1,
		provider: model.provider,
		model: model.id,
		url: url.toString(),
		status: response.status,
		statusText: response.statusText,
		error: errorBody?.error,
		body: errorBody ? undefined : truncateDiagnosticString(body),
		timestampMs: Date.now(),
	});
}

function createEmptyUsage(): PiMessagesUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function appendRewriteDiagnostic(message: AssistantMessage, rewrite: PiMessagesRewriteImpact | undefined): void {
	if (!rewrite) {
		return;
	}
	appendAssistantMessageDiagnostic(message, {
		type: "pi_messages_rewrite",
		timestamp: Date.now(),
		details: { ...rewrite },
	});
}

function createEventConverter(model: Model<"pi-messages">, timestamp: number) {
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: "pending",
		timestamp,
	};
	const toolParsers: (IncrementalToolArguments | undefined)[] = [];
	function releaseTool(contentIndex: number, finalize = false): void {
		const parser = toolParsers[contentIndex];
		if (!parser) return;
		const block = partial.content[contentIndex] as StreamingPiToolCall;
		if (finalize) block.arguments = parser.finalize();
		else parser.dispose();
		block.toolArgsGeneration = undefined;
		toolParsers[contentIndex] = undefined;
	}
	function dispose(finalize = false): void {
		for (let index = 0; index < toolParsers.length; index++) releaseTool(index, finalize);
		toolParsers.length = 0;
	}

	function convert(event: PiMessagesEvent): AssistantMessageEvent {
		switch (event.type) {
			case "done":
				dispose(true);
				partial.stopReason = event.reason;
				partial.usage = event.usage;
				partial.responseId = event.responseId;
				appendRewriteDiagnostic(partial, event.rewrite);
				return { type: "done", reason: event.reason, message: partial };
			case "error":
				dispose();
				partial.stopReason = event.reason;
				partial.usage = event.usage;
				partial.errorMessage = event.errorMessage;
				partial.responseId = event.responseId;
				appendRewriteDiagnostic(partial, event.rewrite);
				return { type: "error", reason: event.reason, error: partial };
			case "start":
				break;
			case "text_start":
				releaseTool(event.contentIndex);
				partial.content[event.contentIndex] = { type: "text", text: "" };
				break;
			case "text_delta":
				(partial.content[event.contentIndex] as { text: string }).text += event.delta;
				break;
			case "text_end": {
				const content = partial.content[event.contentIndex] as { text: string; textSignature?: string };
				content.text = event.content;
				content.textSignature = event.contentSignature;
				break;
			}
			case "thinking_start":
				releaseTool(event.contentIndex);
				partial.content[event.contentIndex] = { type: "thinking", thinking: "" };
				break;
			case "thinking_delta":
				(partial.content[event.contentIndex] as { thinking: string }).thinking += event.delta;
				break;
			case "thinking_end": {
				const content = partial.content[event.contentIndex] as {
					thinking: string;
					thinkingSignature?: string;
					redacted?: boolean;
				};
				content.thinking = event.content;
				content.thinkingSignature = event.contentSignature;
				content.redacted = event.redacted;
				break;
			}
			case "toolcall_start": {
				releaseTool(event.contentIndex);
				const block: StreamingPiToolCall = {
					type: "toolCall",
					id: event.id,
					name: event.toolName,
					arguments: {},
					thoughtSignature: undefined,
					namespace: undefined,
					toolArgsGeneration: 0,
				};
				partial.content[event.contentIndex] = block;
				toolParsers[event.contentIndex] = new IncrementalToolArguments();
				break;
			}
			case "toolcall_delta": {
				const block = partial.content[event.contentIndex] as StreamingPiToolCall;
				block.arguments = toolParsers[event.contentIndex]!.append(event.delta);
				block.toolArgsGeneration = (block.toolArgsGeneration ?? 0) + 1;
				const hostEvent = event as Extract<AssistantMessageEvent, { type: "toolcall_delta" }>;
				hostEvent.toolArgsGeneration = block.toolArgsGeneration;
				hostEvent.partial = partial;
				return hostEvent;
			}
			case "toolcall_end": {
				releaseTool(event.contentIndex);
				const content = partial.content[event.contentIndex] as ToolCall;
				content.id = event.toolCall.id;
				content.name = event.toolCall.name;
				content.arguments = event.toolCall.arguments;
				content.thoughtSignature = event.toolCall.thoughtSignature;
				content.namespace = event.toolCall.namespace;
				return {
					type: "toolcall_end",
					contentIndex: event.contentIndex,
					toolCall: content,
					partial,
				};
			}
		}

		const hostEvent = event as AssistantMessageEvent & { partial: AssistantMessage };
		hostEvent.partial = partial;
		return hostEvent;
	}
	return { convert, dispose };
}

async function* readPiMessagesEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<PiMessagesEvent> {
	const decoder = new TextDecoder();
	const reader = stream.getReader();
	let buffer = "";
	let decoded = "";
	// 1 = LF, 2 = LF followed by CR. A following LF completes the blank line.
	let separator = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			decoded = done ? decoder.decode() : decoder.decode(value, PI_MESSAGES_DECODE_OPTIONS);
			let segmentStart = 0;
			for (let index = 0; index < decoded.length; index++) {
				const code = decoded.charCodeAt(index);
				if (code === 0x0a) {
					if (separator !== 0) {
						buffer += decoded.slice(segmentStart, index + 1);
						const event = parsePiMessagesEvent(buffer);
						buffer = "";
						segmentStart = index + 1;
						separator = 0;
						if (event) yield event;
					} else separator = 1;
				} else separator = code === 0x0d && separator === 1 ? 2 : 0;
			}
			buffer += decoded.slice(segmentStart);

			if (done) {
				break;
			}
		}

		if (buffer.trim()) {
			const event = parsePiMessagesEvent(buffer);
			if (event) {
				yield event;
			}
		}
	} finally {
		buffer = "";
		decoded = "";
		try { await reader.cancel(); } catch { /* Preserve the original protocol/transport failure. */ }
		reader.releaseLock();
	}
}

function parsePiMessagesEvent(raw: string): PiMessagesEvent | undefined {
	let start = 0;
	while (start < raw.length) {
		const newline = raw.indexOf("\n", start);
		const end = newline < 0 ? raw.length : newline;
		if (raw.startsWith("data:", start)) {
			const data = raw.slice(start + 5, end).trim();
			return data && data !== "[DONE]" ? (JSON.parse(data) as PiMessagesEvent) : undefined;
		}
		start = end + 1;
	}
	return undefined;
}

function createErrorEvent(model: Model<"pi-messages">, error: unknown, aborted: boolean, timestamp: number): AssistantMessageEvent {
	const reason = aborted ? "aborted" : "error";
	const assistantMessage: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: reason,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp,
	};

	recordProviderFailure(assistantMessage, error);
	if (!aborted && error instanceof PiMessagesResponseError) {
		appendAssistantMessageDiagnostic(
			assistantMessage,
			createAssistantMessageDiagnostic("pi_messages_response_failure", error, error.diagnosticDetails),
		);
	}

	return { type: "error", reason, error: assistantMessage };
}

function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention | undefined {
	if (cacheRetention) {
		return cacheRetention;
	}
	// Backend defaults apply when unset; only the legacy env opt-in is mapped.
	return getProviderEnvValue("SP_CACHE_RETENTION", env) === "long" ? "long" : undefined;
}

export const stream: StreamFunction<"pi-messages", PiMessagesOptions> = (
	model: Model<"pi-messages">,
	context: Context,
	options?: PiMessagesOptions,
): AssistantMessageEventStream => {
	const eventStream = new AssistantMessageEventStream();
	const startedAt = Date.now();
	const converter = createEventConverter(model, startedAt);

	void (async () => {
		try {
			const apiKey = options?.apiKey;
			if (!apiKey) {
				throw new Error(`No API key provided for provider "${model.provider}"`);
			}

			const url = new URL(`${model.baseUrl.replace(TRAILING_SLASHES_PATTERN, "")}/messages`);
			if (options?.debug) {
				url.searchParams.set("debug", "1");
			}

			const capabilities = getModelCapabilities(model);
			const wireContext = contextForModelCapabilities(model, context);
			let payload: unknown = {
				model: model.id,
				context: wireContext,
				options: {
					temperature: options?.temperature,
					maxTokens: clampMaxTokensToContext(model, context, options?.maxTokens ?? model.maxTokens),
					reasoning: capabilities.reasoning.mode !== "none" ? options?.reasoning : undefined,
					cacheRetention: capabilityCacheRetention(
						model,
						resolveCacheRetention(options?.cacheRetention, options?.env) ?? "short",
					),
					sessionId: options?.sessionId,
					toolChoice: capabilities.toolCalling ? options?.toolChoice : undefined,
				},
			};
			const nextPayload = await options?.onPayload?.(payload, model);
			if (nextPayload !== undefined) {
				payload = nextPayload;
			}
			observePiMessagesEffectiveDispatch(options, model, payload);

			const response = await (options?.fetch ?? globalThis.fetch)(url, {
				method: "POST",
				headers: {
					authorization: `Bearer ${apiKey}`,
					accept: "text/event-stream",
					"content-type": "application/json",
					...providerHeadersToRecord(options?.headers),
				},
				body: JSON.stringify(payload),
				signal: options?.signal,
			});

			await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);

			if (!response.ok) {
				const body = await response.text();
				throw createPiMessagesResponseError(model, url, response, body);
			}
			if (!response.body) {
				throw new Error(`${model.provider} response has no body`);
			}

			for await (const piEvent of readPiMessagesEvents(response.body)) {
				const event = converter.convert(piEvent);
				eventStream.push(event);
				if (event.type === "done" || event.type === "error") {
					return;
				}
			}

			throw new Error(`${model.provider} stream ended without a terminal event`);
		} catch (error) {
			eventStream.push(createErrorEvent(model, error, options?.signal?.aborted ?? false, startedAt));
		} finally {
			converter.dispose();
		}
	})();

	return eventStream;
};

export function observePiMessagesEffectiveDispatch(
	options: PiMessagesOptions | undefined,
	model: Model<"pi-messages">,
	payload: unknown,
): void {
	const wire = payload && typeof payload === "object" ? payload as {
		context?: { systemPrompt?: unknown; tools?: unknown[] };
		options?: { sessionId?: unknown; cacheRetention?: unknown };
	} : {};
	const tools = Array.isArray(wire.context?.tools) ? wire.context.tools : [];
	const toolIdentifiers = tools.map((tool) => {
		if (!tool || typeof tool !== "object") return "unknown";
		const name = (tool as Record<string, unknown>).name;
		return typeof name === "string" ? name : "unknown";
	});
	observeEffectiveDispatch(options, model, {
		transport: "sse",
		previousResponseMode: "none",
		instructionPrefix: wire.context?.systemPrompt ?? null,
		orderedToolDefinitions: tools,
		orderedToolIdentifiers: toolIdentifiers,
		cacheKey: wire.options?.sessionId,
		cacheRetention: { cacheRetention: wire.options?.cacheRetention ?? null },
		cachePolicy: null,
		cacheBoundary: null,
	});
}

export const streamSimple: StreamFunction<"pi-messages", SimpleStreamOptions> = (
	model: Model<"pi-messages">,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const extra = options as PiMessagesOptions | undefined;
	const clampedReasoning = clampThinkingLevel(model, options?.reasoning ?? "off");
	return stream(model, context, {
		...options,
		reasoning: clampedReasoning === "off" ? undefined : clampedReasoning,
		toolChoice: options?.toolChoice,
		debug: extra?.debug,
	});
};
