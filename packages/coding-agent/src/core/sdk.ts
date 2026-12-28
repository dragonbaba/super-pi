import { join } from "node:path";
import {
	Agent,
	type AgentMessage,
	type AgentTool,
	setDefaultStreamFn,
	type ThinkingLevel,
} from "@super-pi/agent-core";
import { estimateContextTokensFromParts, getModelCapabilities, type EffectiveDispatchObservation } from "@super-pi/ai";
import {
	buildOpenAICodexRequestBody,
} from "@super-pi/ai/api/openai-codex-responses";
import { clampAgentThinkingLevel, codexAgentMode, standardReasoning, type Context, type Message, type Model, type SimpleStreamOptions, streamSimple } from "@super-pi/ai/compat";
import { CONTEXT_SAFETY_TOKENS, resolveRequestOutputFloor, requestThinkingTokens, resolveRequestOutputTokens, usesAdaptiveRequestBudget } from "@super-pi/ai/api/simple-options";
import { buildOpenAIResponsesRequestBody } from "@super-pi/ai/api/openai-responses";
import { getAgentDir, getConfigDir } from "../config.ts";
import { type RequestImageBudget, supportsRequestImageBudgetApi } from "./request-image-budget.ts";
import { resolvePath } from "../utils/paths.ts";
import { reuseUnchangedToolImages } from "../utils/processed-image.ts";
import { assertResponsesSuffix, selectResponsesSuffix } from "./responses-history.ts";
import { AgentSession } from "./agent-session.ts";
import { normalizeUnconsumedCompaction } from "./compaction/normalize-checkpoint.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import type {
	ExtensionRunner,
	ExtensionRunnerOptions,
	LoadExtensionsResult,
	SessionStartEvent,
	ToolDefinition,
} from "./extensions/index.ts";
import { convertToLlm, convertToLlmWithUsageEpoch } from "./messages.ts";
import { findInitialModel } from "./model-resolver.ts";
import { ModelRuntime, type ProviderRequestContext } from "./model-runtime.ts";
import { initializePowerShellPersistence } from "./powershell-persistence.ts";
import {
	createScopedContextIdentifier,
	PrefixManifestRecorder,
} from "./prefix-manifest.ts";
import { PrefixRequestObservation } from "./prefix-request.ts";
import { mergeProviderAttributionHeaders } from "./provider-attribution.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { getDefaultSessionDir, SessionManager } from "./session-manager.ts";
import { SettingsManager } from "./settings-manager.ts";
import { WORKSPACE_TOOL_NAMES } from "./session-execution-profile.ts";
import { time } from "./timings.ts";
import { ToolSelection, type ToolSelectionOptions } from "./tool-selection.ts";
import {
	allToolNames,
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	getDefaultToolNames,
	withFileMutationQueue,
} from "./tools/index.ts";
import type { ToolOutputShadowOptions } from "./tool-output-budget.ts";
import {
	createToolResultPresentationOwner,
	ToolResultContinuationError,
	type ToolResultPresentationOptions,
} from "./tool-result-presentation.ts";

// Preserve the pre-0.81 fallback for extensions that construct Agent instances
// or invoke low-level agent loops without supplying streamFn. Agent core remains
// provider-agnostic and does not import pi-ai/compat itself.
setDefaultStreamFn(streamSimple);

export interface CreateAgentSessionOptions {
	/** Experimental default-off host-bound local write replay protection. */
	operationJournal?: import("./operation-journal.ts").OperationJournalOptions;
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.sp/agent */
	agentDir?: string;

	/** Canonical model/auth runtime. Defaults to agentDir/config/auth.json and agentDir/config/models.json. */
	modelRuntime?: ModelRuntime;

	/** Model to use. Default: from settings, else first available */
	model?: Model<any>;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, PowerShell on Windows, edit, write)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/** Disable MCP lifecycle and tagged MCP tools for this session, including reload. */
	noMcp?: boolean;
	/**
	 * Optional allowlist of tool names.
	 *
	 * When omitted, Super Pi uses `defaultTools` for the initial built-in selection
	 * when configured. Otherwise it enables read, bash, PowerShell on Windows,
	 * edit, and write. Extension/custom tools remain enabled unless `noTools`
	 * changes that default. When provided, only the listed tool names are enabled.
	 */
	tools?: string[];
	/** Optional denylist of tool names to disable. Applies after `tools` when both are provided. */
	excludeTools?: string[];
	/** Optional glob/+/- expressions, intersected with the literal SDK lists above. */
	toolSelection?: ToolSelectionOptions;
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;

	/** Settings manager. Default: SettingsManager.create(cwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** Optional host policy for extension observer diagnostics and hook timeouts. */
	extensionRunnerOptions?: ExtensionRunnerOptions;
	/** Optional manifest recorder. Defaults to a session-local recorder. */
	prefixManifestRecorder?: PrefixManifestRecorder;
	/** Optional Phase 5A metadata-only tool-output observation. Disabled unless explicitly enabled. */
	toolOutputShadow?: ToolOutputShadowOptions;
	/** Optional Phase 5B-A final tool-result dual-view ownership. Disabled unless explicitly enabled. */
	toolResultPresentation?: ToolResultPresentationOptions;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
}

// Re-exports

export * from "./agent-session-runtime.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	ExtensionRunnerOptions,
	InlineExtension,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export type { Skill } from "./skills.ts";
export type { Tool } from "./tools/index.ts";

export {
	withFileMutationQueue,
	// Tool factories (for custom cwd)
	createCodingTools,
	createReadOnlyTools,
	createReadTool,
	createBashTool,
	createEditTool,
	createWriteTool,
	createGrepTool,
	createFindTool,
	createLsTool,
	createPowerShellTool,
};

// Helper Functions

function ignoreDispatchObserverRejection(): void {}

function getDefaultAgentDir(): string {
	return getAgentDir();
}

const BLOCKED_IMAGE_MESSAGE = "Image reading is disabled.";

function isBlockedImagePlaceholder(content: { type: string; text?: string }): boolean {
	return content.type === "text" && content.text === BLOCKED_IMAGE_MESSAGE;
}

function replaceBlockedImages(message: Message): Message {
	if (message.role !== "user" && message.role !== "toolResult") return message;
	const content = message.content;
	if (!Array.isArray(content)) return message;
	let firstImageIndex = -1;
	for (let index = 0; index < content.length; index++) {
		if (content[index]?.type !== "image") continue;
		firstImageIndex = index;
		break;
	}
	if (firstImageIndex < 0) return message;

	const filteredContent: typeof content = [];
	for (let index = 0; index < content.length; index++) {
		const block = content[index]!;
		const next = block.type === "image" ? ({ type: "text", text: BLOCKED_IMAGE_MESSAGE } as const) : block;
		const previous = filteredContent[filteredContent.length - 1];
		if (isBlockedImagePlaceholder(next) && previous && isBlockedImagePlaceholder(previous)) continue;
		filteredContent.push(next);
	}
	return { ...message, content: filteredContent };
}

function replaceBlockedImagesInMessages(messages: Message[]): Message[] {
	let result = messages;
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		const next = replaceBlockedImages(message);
		if (next === message) continue;
		if (result === messages) result = messages.slice();
		result[index] = next;
	}
	return result;
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@super-pi/ai';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const toolSelection = options.toolSelection ? new ToolSelection(options.toolSelection, options.noTools === "all") : undefined;
	if (options.excludeTools?.includes("codemode")) {
		throw new Error("codemode is the required default tool transport; use noTools: 'all' to disable tools");
	}
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	let resourceLoader = options.resourceLoader;

	const authPath = options.agentDir ? join(getConfigDir(agentDir), "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(getConfigDir(agentDir), "models.json") : undefined;
	const modelsStorePath = options.agentDir ? join(agentDir, "models-store.json") : undefined;
	const modelRuntime = options.modelRuntime ?? (await ModelRuntime.create({ authPath, modelsPath, modelsStorePath }));

	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir));
	normalizeUnconsumedCompaction(sessionManager, settingsManager.getCompactionKeepRecentTokens());

	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await resourceLoader.reload();
		time("resourceLoader.reload");
	}

	// Check if session has existing data to restore
	const existingSession = sessionManager.buildSessionContext();
	const hasThinkingEntry = sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change");
	const hasConversation = existingSession.messages.length > 0;
	const hasExistingSession = hasConversation || existingSession.model !== null || hasThinkingEntry;

	let model = options.model;
	let modelFallbackMessage: string | undefined;

	// A model selection can precede the first conversation message.
	if (!model && existingSession.model) {
		const restoredModel = modelRuntime.getModel(existingSession.model.provider, existingSession.model.modelId);
		if (restoredModel && modelRuntime.hasConfiguredAuth(restoredModel.provider)) {
			model = restoredModel;
		}
		if (!model) {
			modelFallbackMessage = `Could not restore model ${existingSession.model.provider}/${existingSession.model.modelId}`;
		}
	}

	// If still no model, use findInitialModel (checks settings default, then provider defaults)
	if (!model) {
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: hasExistingSession,
			defaultProvider: settingsManager.getDefaultProvider(),
			defaultModelId: settingsManager.getDefaultModel(),
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelThinkingLevels: settingsManager.getAllModelThinkingLevels(),
			modelRuntime,
		});
		model = result.model;
		if (!model) {
			modelFallbackMessage = formatNoModelsAvailableMessage();
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
		}
	}

	let thinkingLevel = options.thinkingLevel;

	// If session has data, restore thinking level from it
	if (thinkingLevel === undefined && hasExistingSession) {
		thinkingLevel = hasThinkingEntry
			? (existingSession.thinkingLevel as ThinkingLevel)
			: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
	}

	// Fall back to the selected model's override, then the global default.
	if (thinkingLevel === undefined && model) {
		thinkingLevel = settingsManager.getModelThinkingLevel(model.provider, model.id);
	}
	if (thinkingLevel === undefined) {
		thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
	}

	// Clamp to model capabilities
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampAgentThinkingLevel(model, thinkingLevel);
	}

	const sandboxSelected = settingsManager.getExecutionEnvironment() === "sandbox";
	const defaultActiveToolNames: string[] = sandboxSelected
		? settingsManager.getPermissionMode() ? [...WORKSPACE_TOOL_NAMES, "tasks"] : ["read", "powershell", "edit", "write", "delete", "move", "file_batch", "tasks"]
		: [...getDefaultToolNames(), "tasks", "delete", "move", "file_batch"];
	const configuredDefaultToolNames = settingsManager.getDefaultTools();
	const allowedToolNames = options.tools ?? (options.noTools === "all" && !toolSelection ? [] : undefined);
	const excludedToolNames = options.excludeTools;
	const excludedToolNameSet = excludedToolNames ? new Set(excludedToolNames) : undefined;
	let requestedActiveToolNames = options.tools ?? (options.noTools || toolSelection && !toolSelection.usesDefaults ? [] : (configuredDefaultToolNames ?? defaultActiveToolNames));
	if (toolSelection) {
		requestedActiveToolNames = requestedActiveToolNames.slice();
		for (const name of [...allToolNames, "tasks", "delete", "move", "file_batch"]) if ((!allowedToolNames || allowedToolNames.includes(name)) && toolSelection.adds(name) && !requestedActiveToolNames.includes(name)) requestedActiveToolNames.push(name);
	}
	const powerShellRequested =
		requestedActiveToolNames.includes("powershell") && !excludedToolNameSet?.has("powershell") && (!toolSelection || toolSelection.allows("powershell"));
	const powerShellExplicitlyEnabled = powerShellRequested && (options.tools?.includes("powershell") === true || toolSelection?.explicitlyAdds("powershell") === true);
	let powerShellAvailable = process.platform === "win32";
	if (!sandboxSelected && powerShellRequested && process.platform === "win32") {
		powerShellAvailable = await initializePowerShellPersistence(settingsManager, {
			forceEnable: powerShellExplicitlyEnabled,
		});
	}
	const initialActiveToolNames: string[] = [];
	for (const name of requestedActiveToolNames) {
		if (excludedToolNameSet?.has(name)) continue;
		if (toolSelection && !toolSelection.allows(name)) continue;
		if (name === "powershell" && !powerShellAvailable) continue;
		initialActiveToolNames.push(name);
	}

	let agent: Agent;
	const toolResultPresentationOwner = createToolResultPresentationOwner(
		options.toolResultPresentation,
		sessionManager.getSessionId(),
	);

	// Projection stays bound to the complete persisted source; image policy applies only to the bounded model view.
	const convertToLlmWithBlockImages = (
		messages: AgentMessage[],
		systemPrompt?: string,
		tools?: AgentTool<any>[],
		conversionModel?: Model<any>,
		requestedMaxTokens?: number,
		history?: Context["responsesHistory"],
		summaryImages?: RequestImageBudget,
	): Message[] => {
		session.assertAutomaticCompactionReady();
		const requestPlanning = usesAdaptiveRequestBudget(conversionModel?.api);
		const toolCalling = requestPlanning && conversionModel ? getModelCapabilities(conversionModel).toolCalling : true;
		const output = requestPlanning && conversionModel ? resolveRequestOutputTokens(conversionModel, requestedMaxTokens ?? conversionModel.maxTokens) : conversionModel?.maxTokens;
		const outputFloor = requestPlanning && conversionModel ? resolveRequestOutputFloor(conversionModel, output!, requestThinkingTokens(conversionModel, standardReasoning(agent.state.thinkingLevel), agent.thinkingBudgets)) : undefined;
		const usageEpoch = summaryImages ? null : session.getRequestUsageEpoch(messages, !!history);
		const converted = convertToLlmWithUsageEpoch(messages, usageEpoch);
		// Stateless Chat Completions needs the delegation cue next to the task. Only the
		// current request owns it. Keep tool continuations, summaries and remote prefixes intact.
		if (!summaryImages && !history && conversionModel?.api === "openai-completions" && session.interactiveSwarm) {
			const last = messages.at(-1);
			const reminder = last?.role === "user" && session.swarmDispatchReminder;
			if (reminder) converted.push({ role: "user", content: reminder, timestamp: last.timestamp });
		}
		let budgetWindow = conversionModel?.contextWindow;
		if (history && budgetWindow && !usageEpoch)
			budgetWindow = Math.max(1, budgetWindow - history.reservedTokens);
		// Check setting dynamically so mid-session changes take effect
		const blockImages = settingsManager.getBlockImages() ||
			(summaryImages !== undefined && (!tools || !conversionModel?.input.includes("image")));
		const images = summaryImages ?? session.requestImages;
		const imageBudget = !blockImages && conversionModel && supportsRequestImageBudgetApi(conversionModel.api) && conversionModel.input.includes("image");
		try {
		const projected = session.projectToolResultMessagesForModel(
			converted,
			blockImages ? replaceBlockedImages : imageBudget ? images.apply : undefined,
			systemPrompt,
			tools,
			budgetWindow,
			output,
			requestPlanning,
			toolCalling,
			outputFloor,
			summaryImages !== undefined,
		);
		return blockImages ? replaceBlockedImagesInMessages(projected) : imageBudget ? images.applyMessages(projected) : projected;
		} catch (error) {
			if (error instanceof ToolResultContinuationError && error.code === "budget-too-small" && !error.message.startsWith("Request preparation blocked:")) {
				const configuredBudget = options.toolResultPresentation?.budgetTokens;
				const cause = configuredBudget !== undefined && error.minimumTokens !== undefined && error.minimumTokens > configuredBudget ? "result-batch-budget" : "tool-result-projection";
				throw new ToolResultContinuationError("budget-too-small", `Request preparation blocked: ${cause} cannot retain its required content (context=${conversionModel?.contextWindow}, inputEstimate=${estimateContextTokensFromParts(systemPrompt, converted, tools, toolCalling).tokens}, requestedOutput=${output}, responseFloorAndSafety=${requestPlanning ? outputFloor! + CONTEXT_SAFETY_TOKENS : output}, batchBudget=${configuredBudget}, minimumTokens=${error.minimumTokens}). ${error.message.substring(0, 600)} Prior tool outcomes are unchanged. Use the reported capacity and recovery details before retrying the request; do not repeat completed tools.`, error.minimumTokens);
			}
			throw error;
		}
	};

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const prefixManifestRecorder = options.prefixManifestRecorder ?? new PrefixManifestRecorder();
	const prefixManifestOwner = {};

	const streamRequest = async (model: Model<any>, context: Context, options?: SimpleStreamOptions, request?: ProviderRequestContext,
		resolved?: Awaited<ReturnType<ModelRuntime["prepareRequest"]>>, capturedIntent?: boolean) => {
		options?.signal?.throwIfAborted();
		session.assertImageRequestAllowed(model);
		const providerRetrySettings = settingsManager.getProviderRetrySettings();
		const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
		// SDKs treat timeout=0 as 0ms (immediate timeout), not "no timeout".
		// Use max int32 to effectively disable the timeout.
		const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
		const timeoutMs = options?.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs;
		const websocketConnectTimeoutMs =
			options?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs();
		const headerRunner = extensionRunnerRef.current;
		const codexRemoteCompaction = capturedIntent ?? headerRunner?.getCodexRemoteCompactionEnabled() ?? false;
		const openAIResponsesDispatch = headerRunner?.getOpenAIResponsesDispatch();
		const codexDispatch = resourceLoader.getExtensions().runtime.codexDispatch;
		const codexGeneration = codexDispatch.owner.generation;
		const configuredTransport = options?.transport ?? settingsManager.getTransport();
		const requestTransformChain = headerRunner?.getHandlerChainIdentifiers([
			"context",
			"before_provider_headers",
			"before_provider_request",
		]) ?? [];
		const persistentContext = resourceLoader.getAgentsFiles().agentsFiles.map((file, index) => ({
			identifier: createScopedContextIdentifier(file.path, { workspaceRoot: cwd, globalRoot: agentDir }),
			content: file.content,
			precedence: index,
		}));
		const manifestInput = {
			provider: model.provider,
			model: model.id,
			api: model.api,
			transport: configuredTransport,
			cacheRetention: options?.cacheRetention,
			systemPrompt: context.systemPrompt ?? "",
			tools: (context.tools ?? []).map((tool) => ({ name: tool.name, schema: tool.parameters })),
			logicalToolNames: session?.getActiveToolNames(),
			persistentContext,
			requestTransformChain,
			cacheKey: options?.sessionId,
			previousResponseMode: configuredTransport.startsWith("websocket") ? "websocket" as const : "none" as const,
		};
		let prefixRequest: PrefixRequestObservation | undefined;
		if (!request) {
			try {
				prefixRequest = new PrefixRequestObservation(prefixManifestRecorder, prefixManifestOwner, session, manifestInput, options?.signal);
			} catch {
				prefixManifestRecorder.releaseOwner(prefixManifestOwner);
				// Unavailable diagnostics must not block a provider request or reuse stale state.
			}
		}
		const recordEffectiveDispatch = (observation: Readonly<EffectiveDispatchObservation>, observedModel: Model<any>) => {
			if (options?.signal?.aborted || (prefixRequest && !prefixRequest.isCurrent())) return;
			try { request?.assertCurrent(); } catch { return; }
			session.recordToolResultBudgetDispatch();
			prefixRequest?.record(observation, observedModel);
			try {
				const result = options?.onEffectiveDispatch?.(observation, observedModel);
				if (result && typeof result.then === "function") {
					void Promise.resolve(result).catch(ignoreDispatchObserverRejection);
				}
			} catch {
				// A nested observer cannot escape the provider-owned instrumentation lane.
			}
		};
		try {
			const stream = modelRuntime.streamSimple(model, context, {
				...options,
				anthropicSchemaRetry: !request && model.api === "anthropic-messages" && model.provider === "anthropic" &&
					session.anthropicSchemaRetryModel === model.id,
				transport: configuredTransport,
				codexRemoteCompaction,
				timeoutMs,
				websocketConnectTimeoutMs,
				maxRetries: options?.maxRetries ?? providerRetrySettings.maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
				onRequestBodyBytes: supportsRequestImageBudgetApi(model.api) || model.api === "openai-codex-responses" ? session.requestImages.observeWireBytes : options?.onRequestBodyBytes,
				onEffectiveDispatch: recordEffectiveDispatch,
				transformHeaders: async (requestHeaders) => {
					const headers = mergeProviderAttributionHeaders(
						model,
						settingsManager,
						options?.sessionId,
						requestHeaders,
					);
					const transformed = headerRunner?.hasHandlers("before_provider_headers")
						? await headerRunner.emitBeforeProviderHeaders(headers ?? {})
						: (headers ?? {});
					session.assertImageRequestAllowed(model);
					request?.assertCurrent();
					return transformed;
				},
			}, request, openAIResponsesDispatch, codexDispatch, codexGeneration, undefined, resolved);
			try { if (prefixRequest) stream.observeResult(prefixRequest); }
			catch { prefixRequest?.onResult(undefined); }
			return stream;
		} catch (error) {
			prefixRequest?.onResult(undefined);
			throw error;
		}
	};

	agent = new Agent({
		userTurnObservation: () => session.swarmUserObservation(),
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel,
			tools: [],
		},
		prepareModelRequest: async (messages, model, options, stream, projection) => {
			const runner = extensionRunnerRef.current;
			const runtime = resourceLoader.getExtensions().runtime;
			const dispatch = runtime.openAIResponsesDispatch;
			const sessionId = sessionManager.getSessionId();
			const generation = runtime.codexDispatch.owner.generation;
			let selected = messages;
			let history: Context["responsesHistory"];
			if (stream === streamRequest && dispatch && runner &&
				(model.api === "openai-codex-responses" || model.api === "openai-responses" || model.api === "azure-openai-responses")) {
				const assertCurrent = () => {
					options.signal?.throwIfAborted();
					dispatch.assertCurrent();
					session.assertImageRequestAllowed(model);
					if (sessionManager.getSessionId() !== sessionId || runtime.codexDispatch.owner.generation !== generation || session.model !== model)
						throw new Error("Request preparation belongs to a stale model or session");
				};
				assertCurrent();
				const intent = runner.getCodexRemoteCompactionEnabled();
				const resolved = await modelRuntime.prepareRequest(model, {
					apiKey: options.apiKey, env: options.env, headers: options.headers, signal: options.signal,
					transformHeaders: async headers => {
						assertCurrent();
						const merged = mergeProviderAttributionHeaders(model, settingsManager, sessionId, headers) ?? {};
						return runner.hasHandlers("before_provider_headers") ? await runner.emitBeforeProviderHeaders(merged) : merged;
					},
				});
				assertCurrent();
				if (resolved.options.headers) resolved.options.headers = Object.freeze({ ...resolved.options.headers });
				if (resolved.builtinOpenAIResponses || resolved.builtinOpenAICodex) {
					history = runtime.openAIResponsesOwner?.selectHistory?.(sessionId, {
						model: resolved.model, apiKey: resolved.options.apiKey, headers: resolved.options.headers,
					});
					if (history) selected = selectResponsesSuffix(sessionManager, messages, history, projection);
				}
				if (projection?.deferContext) {
					const leafId = sessionManager.getLeafId();
					const source = selected;
					selected = await runner.emitContext(source);
					assertCurrent();
					if (history) assertResponsesSuffix(sessionManager, selected, history, leafId);
					reuseUnchangedToolImages(selected as Message[], source as Message[]);
				}
				stream = (target, context, opts) => {
					assertCurrent();
					return streamRequest(target, context, opts, undefined, resolved, intent);
				};
			} else if (projection?.deferContext) {
				throw new Error("Responses dispatch changed during context preparation");
			}
			await session.prepareRequestImages(selected as Message[], model);
			session.assertImageRequestAllowed(model);
			return { messages: selected, history, stream };
		},
		convertToLlm: convertToLlmWithBlockImages,
		streamFn: streamRequest,
		onPayload: async (payload, _model, requestAuth) => {
			const runner = extensionRunnerRef.current;
			session.assertImageRequestAllowed(_model);
			if (runner?.hasHandlers("before_provider_request")) session.discardPendingToolResultBudgetSources();
			const result = runner?.hasHandlers("before_provider_request") ? await runner.emitBeforeProviderRequest(
				payload, false, requestAuth ? { model: _model, apiKey: requestAuth.apiKey, headers: requestAuth.headers, env: requestAuth.env } : undefined,
			) : payload;
			session.assertImageRequestAllowed(_model);
			return result;
		},
		onResponse: async (response, _model) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("after_provider_response")) {
				return;
			}
			await runner.emit({
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
			});
		},
		sessionId: sessionManager.getSessionId(),
		transformContext: async (messages, signal, projection) => {
			session.assertAutomaticCompactionReady();
			const runner = extensionRunnerRef.current;
			const prepared = await session.prepareSubmittedImages(messages, signal);
			if (projection) projection.projected = prepared;
			// A private checkpoint replaces the whole local prefix. Filters such as Plan Mode
			// must see only the selected input, including full portable history on a scope miss.
			if (projection && agent.streamFunction === streamRequest && runner?.hasHandlers("context") &&
				session.model && session.getRemoteCheckpointId(session.model)) {
				projection.deferContext = true;
				session.assertImageRequestAllowed();
				return prepared;
			}
			const result = runner ? await runner.emitContext(prepared) : prepared;
			reuseUnchangedToolImages(result as Message[], prepared as Message[]);
			session.assertImageRequestAllowed();
			return result;
		},
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		transport: settingsManager.getTransport(),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
	});

	// Restore messages if session has existing data
	if (hasExistingSession) {
		agent.state.messages = existingSession.messages;
	}

	// Record explicit setup changes even if the first prompt has not been sent.
	const setupModelOverride = !hasConversation && options.model !== undefined &&
		(options.model.provider !== existingSession.model?.provider || options.model.id !== existingSession.model?.modelId);
	if (model && (!hasExistingSession || setupModelOverride)) {
		sessionManager.appendModelChange(model.provider, model.id);
	}
	const setupThinkingOverride = !hasConversation && (setupModelOverride || options.thinkingLevel !== undefined) &&
		thinkingLevel !== existingSession.thinkingLevel;
	if (!hasThinkingEntry || setupThinkingOverride) {
		sessionManager.appendThinkingLevelChange(thinkingLevel);
	}

	const session = new AgentSession({
		agentDir,
		operationJournal: options.operationJournal,
		agent,
		sessionManager,
		settingsManager,
		cwd,
		scopedModels: options.scopedModels,
		resourceLoader,
		customTools: options.customTools,
		modelRuntime,
		prefixManifestRecorder,
		prefixManifestOwner,
		createSummarizationStream: (auth, assertCurrent) => {
			if (agent.streamFunction !== streamRequest) return agent.streamFunction;
			const request = { auth, assertCurrent };
			return (model, context, options) => streamRequest(model, context, options, request);
		},
		projectSummaryInput: (messages, model, images, prompt, tools) =>
			convertToLlmWithBlockImages(messages, prompt, tools, model, undefined, undefined, images),
		getSupplementalSummaryCustomStream: () => agent.streamFunction === streamRequest ? undefined : agent.streamFunction,
		getSummarizationCodexDispatch: model => agent.streamFunction === streamRequest && modelRuntime.usesBuiltinOpenAICodex?.(model) === true
			? resourceLoader.getExtensions().runtime.codexDispatch : undefined,
		providerRequestPayloadBuilder: ({ model, systemPrompt, messages, tools, thinkingLevel, sessionId, history }) => {
			if (model.api === "openai-responses") {
				return buildOpenAIResponsesRequestBody(model,
					{ systemPrompt, messages: convertToLlmWithBlockImages(messages, systemPrompt, tools, model, undefined, history), tools, responsesHistory: history },
					{ sessionId, reasoningEffort: standardReasoning(thinkingLevel) },
				) as unknown as Record<string, unknown>;
			}
			if (model.api !== "openai-codex-responses") return undefined;
			return buildOpenAICodexRequestBody(
				model,
				{ systemPrompt, messages: convertToLlmWithBlockImages(messages, systemPrompt, tools, model, undefined, history), tools, responsesHistory: history },
				{ reasoningEffort: standardReasoning(thinkingLevel), codexMode: codexAgentMode(thinkingLevel) },
				sessionId,
			);
		},
		providerRequestCompactor: async ({
			model, apiKey, headers, env, sessionId, regularPayload, signal, shapeDiagnostics, codexDispatch, codexGeneration, builtinCodex, headersPrepared,
		}) => {
			if (model.api !== "openai-codex-responses" || !builtinCodex) return undefined;
			let requestHeaders = headersPrepared ? headers : mergeProviderAttributionHeaders(model, settingsManager, sessionId, headers);
			const runner = extensionRunnerRef.current;
			if (!headersPrepared && runner?.hasHandlers("before_provider_headers")) {
				requestHeaders = await runner.emitBeforeProviderHeaders(requestHeaders ?? {});
			}
			const configuredTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
			const timeoutMs = configuredTimeoutMs === 0 ? 2147483647 : configuredTimeoutMs;
			codexDispatch.assertCurrent();
			codexDispatch.owner.resume(codexGeneration);
			signal?.throwIfAborted();
			const result = await codexDispatch.owner.compact(model, regularPayload, {
				apiKey,
				headers: requestHeaders,
				env,
				sessionId,
				signal,
				timeoutMs,
				shapeDiagnostics,
				onResponse: async (response: { status: number; headers: Record<string, string> }) => {
					if (!runner?.hasHandlers("after_provider_response")) return;
					await runner.emit({ type: "after_provider_response", status: response.status, headers: response.headers });
				},
			});
			return {
				compactionItem: result.compactionItem,
				requestAuth: { model, apiKey, headers: requestHeaders, env },
				usage: result.usage,
				...(result.diagnostics ? { diagnostics: { ...result.diagnostics } } : {}),
			};
		},
		initialActiveToolNames,
		noMcp: options.noMcp,
		allowedToolNames,
		excludedToolNames,
		toolSelection,
		extensionRunnerRef,
		extensionRunnerOptions: options.extensionRunnerOptions,
		sessionStartEvent: options.sessionStartEvent,
		toolOutputShadow: options.toolOutputShadow,
		toolResultPresentationOwner,
	});
	const extensionsResult = resourceLoader.getExtensions();

	return {
		session,
		extensionsResult,
		modelFallbackMessage,
	};
}
