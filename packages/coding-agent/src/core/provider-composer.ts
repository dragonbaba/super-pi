import { isDeepStrictEqual } from "node:util";
import {
	type Api,
	type ApiKeyAuth,
	type AssistantMessageEventStream,
	type AuthContext,
	type AuthInteraction,
	type AuthResult,
	type Context,
	type Credential,
	astraAudioRoute,
	lazyStream,
	mergeProviderHeaders,
	type Model,
	type ModelProfileDiagnostic,
	type ModelAuth,
	type OAuthAuth,
	type OAuthCredentials,
	type OAuthLoginCallbacks,
	type Provider,
	type ProviderHeaders,
	type RefreshModelsContext,
	type SimpleStreamOptions,
	type StreamOptions,
	stripModelRuntimeProfile,
	withModelProfile,
} from "@super-pi/ai";
import { composeTypedModels, typedHandlers } from "./typed-models.ts";
import { getApiProvider } from "@super-pi/ai/compat";
import type { ProviderConfig, ProviderChatModelConfig, ProviderModelConfig } from "./extensions/types.ts";
import type { ModelConfig, ModelsJsonModel, ModelsJsonModelOverride, ModelsJsonProvider } from "./model-config.ts";
import {
	clearConfigValueCache,
	getConfigValueEnvVarNames,
	isCommandConfigValue,
	isConfigValueConfigured,
	resolveConfigValueOrThrow,
	resolveHeadersOrThrow,
} from "./resolve-config-value.ts";

interface CapabilityInputSnapshot {
	audioRoute: ReturnType<typeof astraAudioRoute>;
	id: string;
	name: string;
	api: Api;
	provider: string;
	reasoning: boolean;
	input: Readonly<Model<Api>["input"]>;
	thinkingLevelMap: Model<Api>["thinkingLevelMap"];
	thinkingBudgetMap: Model<Api>["thinkingBudgetMap"];
	compat: Model<Api>["compat"];
	contextWindow: number;
	maxTokens: number;
}

function snapshotCapabilityInputs(model: Model<Api>): CapabilityInputSnapshot {
	return structuredClone({
		audioRoute: astraAudioRoute(model),
		id: model.id,
		name: model.name,
		api: model.api,
		provider: model.provider,
		reasoning: model.reasoning,
		input: model.input,
		thinkingLevelMap: model.thinkingLevelMap,
		thinkingBudgetMap: model.thinkingBudgetMap,
		compat: model.compat,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	});
}

/** An endpoint overlay cannot inherit the built-in Astra audio grant. */
function projectInheritedAudio(model: Model<Api>): Model<Api> {
	if (!model.input.includes("audio") || astraAudioRoute(model)) return model;
	return { ...model, input: model.input.filter(part => part !== "audio"), capabilities: undefined };
}

function cloneModelForExtension(model: Model<Api>): Model<Api> {
	return {
		...model,
		cost: structuredClone(model.cost),
		headers: model.headers ? { ...model.headers } : undefined,
		samplingParams: model.samplingParams ? structuredClone(model.samplingParams) : undefined,
		samplingParamsByThinkingLevel: model.samplingParamsByThinkingLevel
			? structuredClone(model.samplingParamsByThinkingLevel)
			: undefined,
		input: [...model.input],
		...(model.publishedLimits ? { publishedLimits: structuredClone(model.publishedLimits) } : {}),
		thinkingLevelMap: model.thinkingLevelMap ? { ...model.thinkingLevelMap } : undefined,
		thinkingBudgetMap: model.thinkingBudgetMap ? { ...model.thinkingBudgetMap } : undefined,
		compat: model.compat ? structuredClone(model.compat) : undefined,
	};
}

export interface ExtensionOAuthConfig {
	name: string;
	/** Whether access through this auth method is backed by a provider subscription. */
	isSubscription?: boolean;
	/** @deprecated Retained for extension source compatibility; ignored by canonical auth flows. */
	usesCallbackServer?: boolean;
	login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>;
	refreshToken(credentials: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials>;
	getApiKey(credentials: OAuthCredentials): string;
	modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
}

/** Input type for the extension registerProvider API. */
export interface ProviderConfigInput {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	authHeader?: boolean;
	oauth?: ExtensionOAuthConfig;
	models?: ProviderModelConfig[];
	classify?: ProviderConfig["classify"];
	generateImages?: ProviderConfig["generateImages"];
	refreshModels?(context: RefreshModelsContext): Promise<NonNullable<ProviderConfigInput["models"]>>;
}

export type AuthStatus = {
	configured: boolean;
	source?: "stored" | "runtime" | "environment" | "fallback" | "models_json_key" | "models_json_command";
	label?: string;
};

export const clearApiKeyCache = clearConfigValueCache;

function mergeCompat(
	base: Model<Api>["compat"],
	override: Model<Api>["compat"] | ModelsJsonModelOverride["compat"],
): Model<Api>["compat"] {
	if (!override) return base;
	const merged = { ...base, ...override } as NonNullable<Model<Api>["compat"]>;
	const baseNested = base as Record<string, unknown> | undefined;
	const overrideNested = override as Record<string, unknown>;
	const mergedNested = merged as Record<string, unknown>;
	for (const key of ["openRouterRouting", "vercelGatewayRouting", "chatTemplateKwargs", "chatTemplateArgs"] as const) {
		const baseValue = baseNested?.[key];
		const overrideValue = overrideNested[key];
		if (
			(typeof baseValue === "object" && baseValue !== null) ||
			(typeof overrideValue === "object" && overrideValue !== null)
		) {
			mergedNested[key] = { ...(baseValue as object | undefined), ...(overrideValue as object | undefined) };
		}
	}
	return merged;
}

function validateCapabilityLimits(model: Model<Api>, label: string): void {
	if (
		model.capabilities &&
		(model.capabilities.contextWindow !== model.contextWindow ||
			model.capabilities.maxOutputTokens !== model.maxTokens)
	) {
		throw new Error(`${label}: capability token limits must match contextWindow and maxTokens.`);
	}
}

function mergeSamplingParamsByThinkingLevel(
	base: Model<Api>["samplingParamsByThinkingLevel"],
	override: Model<Api>["samplingParamsByThinkingLevel"],
): Model<Api>["samplingParamsByThinkingLevel"] {
	if (!override) return base;
	const merged = { ...base };
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		const params = override[level];
		if (params) merged[level] = { ...base?.[level], ...params };
	}
	return merged;
}

function applyModelOverride(model: Model<Api>, override: ModelsJsonModelOverride): Model<Api> {
	const rederiveCapabilities =
		override.capabilities === undefined &&
		(override.reasoning !== undefined ||
			override.thinkingLevelMap !== undefined ||
			override.input !== undefined ||
			override.contextWindow !== undefined ||
			override.maxTokens !== undefined ||
			override.compat !== undefined);
	const overridden: Model<Api> = {
		...model,
		name: override.name ?? model.name,
		reasoning: override.reasoning ?? model.reasoning,
		thinkingLevelMap: override.thinkingLevelMap
			? { ...model.thinkingLevelMap, ...override.thinkingLevelMap }
			: model.thinkingLevelMap,
		input: override.input ?? model.input,
		cost: override.cost
			? {
					input: override.cost.input ?? model.cost.input,
					output: override.cost.output ?? model.cost.output,
					cacheRead: override.cost.cacheRead ?? model.cost.cacheRead,
					cacheWrite: override.cost.cacheWrite ?? model.cost.cacheWrite,
					tiers: override.cost.tiers ?? model.cost.tiers,
				}
			: model.cost,
		contextWindow: override.contextWindow ?? model.contextWindow,
		maxTokens: override.maxTokens ?? model.maxTokens,
		capabilities: rederiveCapabilities ? undefined : (override.capabilities ?? model.capabilities),
		samplingParams: override.samplingParams
			? { ...model.samplingParams, ...override.samplingParams }
			: model.samplingParams,
		samplingParamsByThinkingLevel: mergeSamplingParamsByThinkingLevel(
			model.samplingParamsByThinkingLevel, override.samplingParamsByThinkingLevel,
		),
		compat: mergeCompat(model.compat, override.compat),
	};
	return withModelProfile(overridden, "explicit-custom", {
		costKnown: model.costKnown ?? true,
		diagnostics: model.profileDiagnostics,
	});
}

function modelFromJson(
	providerId: string,
	definition: ModelsJsonModel,
	providerConfig: ModelsJsonProvider,
	defaults: Model<Api> | undefined,
): Model<Api> {
	const api = definition.api ?? providerConfig.api ?? defaults?.api;
	if (!api) {
		throw new Error(
			`Provider ${providerId}, model ${definition.id}: no "api" specified. Set at provider or model level.`,
		);
	}
	const baseUrl = definition.baseUrl ?? providerConfig.baseUrl ?? defaults?.baseUrl;
	if (!baseUrl) throw new Error(`Provider ${providerId}: "baseUrl" is required when defining custom models.`);
	if (definition.contextWindow !== undefined && definition.contextWindow <= 0) {
		throw new Error(`Provider ${providerId}, model ${definition.id}: invalid contextWindow`);
	}
	if (definition.maxTokens !== undefined && definition.maxTokens <= 0) {
		throw new Error(`Provider ${providerId}, model ${definition.id}: invalid maxTokens`);
	}
	const diagnostics: ModelProfileDiagnostic[] = [];
	if (definition.api === undefined && providerConfig.api === undefined) {
		diagnostics.push({
			code: "PROFILE_FIELD_DEFAULTED",
			field: "api",
			message: `Model ${providerId}/${definition.id} omitted api; using the provider catalog adapter.`,
		});
	}
	if (definition.baseUrl === undefined && providerConfig.baseUrl === undefined) {
		diagnostics.push({
			code: "PROFILE_FIELD_DEFAULTED",
			field: "baseUrl",
			message: `Model ${providerId}/${definition.id} omitted baseUrl; using the provider catalog endpoint.`,
		});
	}
	if (definition.capabilities === undefined) {
		diagnostics.push({
			code: "PROFILE_FIELD_DEFAULTED",
			field: "capabilities",
			message: `Model ${providerId}/${definition.id} omitted capabilities; deriving a compatibility manifest from legacy fields.`,
		});
	}
	if (definition.contextWindow === undefined) {
		diagnostics.push({
			code: "PROFILE_FIELD_DEFAULTED",
			field: "contextWindow",
			message: `Model ${providerId}/${definition.id} omitted contextWindow; using conservative custom default 128000.`,
		});
	}
	if (definition.cost === undefined) {
		diagnostics.push({
			code: "PROFILE_FIELD_DEFAULTED",
			field: "cost",
			message: `Model ${providerId}/${definition.id} omitted cost; pricing is unknown.`,
		});
	}
	if (definition.maxTokens === undefined) {
		diagnostics.push({
			code: "PROFILE_FIELD_DEFAULTED",
			field: "maxTokens",
			message: `Model ${providerId}/${definition.id} omitted maxTokens; using conservative custom default 16384.`,
		});
	}
	const model: Model<Api> = {
		id: definition.id,
		name: definition.name ?? definition.id,
		api: api as Api,
		provider: providerId,
		baseUrl,
		reasoning: definition.reasoning ?? false,
		thinkingLevelMap: definition.thinkingLevelMap,
		input: definition.input ?? ["text"],
		cost: definition.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: definition.contextWindow ?? 128000,
		maxTokens: definition.maxTokens ?? 16384,
		capabilities: definition.capabilities,
		samplingParams: definition.samplingParams,
		samplingParamsByThinkingLevel: definition.samplingParamsByThinkingLevel,
		headers: undefined,
		compat: mergeCompat(providerConfig.compat, definition.compat),
	};
	validateCapabilityLimits(model, `Provider ${providerId}, model ${definition.id}`);
	return withModelProfile(model, "explicit-custom", {
		costKnown: definition.cost !== undefined,
		diagnostics,
		capabilities: definition.capabilities,
	});
}

function applyModelsJson(
	providerId: string,
	baseModels: readonly Model<Api>[],
	config: ModelsJsonProvider | undefined,
): Model<Api>[] {
	if (!config) return [...baseModels];
	if (config.oauth && !config.baseUrl) {
		throw new Error(`Provider ${providerId}: "baseUrl" is required when "oauth" is set.`);
	}
	const hasOverrides = !!(config.imageModelOverrides || config.classifierModelOverrides || (config.modelOverrides && Object.keys(config.modelOverrides).length > 0));
	if (
		!config.models?.length &&
		!config.baseUrl &&
		!config.headers &&
		!config.compat &&
		!hasOverrides &&
		!config.apiKey &&
		!config.oauth &&
		config.authHeader === undefined
	) {
		throw new Error(
			`Provider ${providerId}: must specify "baseUrl", "headers", "compat", "modelOverrides", or "models".`,
		);
	}

	const models: Model<Api>[] = baseModels.map((model) => {
		const overlaid = projectInheritedAudio({
			...model,
			baseUrl: config.oauth === "radius" ? model.baseUrl : (config.baseUrl ?? model.baseUrl),
			compat: mergeCompat(model.compat, config.compat),
			capabilities: config.compat ? undefined : model.capabilities,
		});
		return withModelProfile(overlaid, "explicit-custom", {
			costKnown: model.costKnown ?? true,
			diagnostics: model.profileDiagnostics,
			capabilities: overlaid.capabilities,
		});
	});
	for (const definition of config.models ?? []) {
		if (definition.type && definition.type !== "chat") continue;
		const existingIndex = models.findIndex((model) => model.id === definition.id);
		const defaults = existingIndex >= 0 ? models[existingIndex] : models[0];
		const model = modelFromJson(providerId, definition, config, defaults);
		if (existingIndex >= 0) models[existingIndex] = model;
		else models.push(model);
	}
	return models;
}

function applyExtension(
	providerId: string,
	models: readonly Model<Api>[],
	config: ProviderConfigInput | undefined,
): Model<Api>[] {
	if (!config) return [...models];
	if (!config.models) {
		return models.map((model) => withModelProfile(
			projectInheritedAudio({ ...model, baseUrl: config.baseUrl ?? model.baseUrl }),
			"explicit-custom",
			{
				costKnown: model.costKnown ?? true,
				diagnostics: model.profileDiagnostics,
			},
		));
	}
	return config.models.filter((definition): definition is ProviderChatModelConfig => definition.type === undefined || definition.type === "chat").map((definition) => {
		const defaults = models.find((model) => model.id === definition.id) ?? models[0];
		const api = definition.api ?? config.api ?? defaults?.api;
		if (!api) {
			throw new Error(
				`Provider ${providerId}, model ${definition.id}: no "api" specified. Set at provider or model level.`,
			);
		}
		const baseUrl = definition.baseUrl ?? config.baseUrl ?? defaults?.baseUrl;
		if (!baseUrl) throw new Error(`Provider ${providerId}: "baseUrl" is required when defining custom models.`);
		const model: Model<Api> = {
			...definition,
			api,
			provider: providerId,
			baseUrl,
			headers: undefined,
		};
		validateCapabilityLimits(model, `Provider ${providerId}, model ${definition.id}`);
		return withModelProfile(model, "explicit-custom", {
			costKnown: true,
			diagnostics: model.profileDiagnostics,
			capabilities: model.capabilities,
		});
	});
}

function adaptOAuth(config: ExtensionOAuthConfig): OAuthAuth {
	return {
		name: config.name,
		isSubscription: config.isSubscription,
		login: async (callbacks) => {
			const credential = await config.login({
				onAuth: (info) => callbacks.notify({ type: "auth_url", ...info }),
				onDeviceCode: (info) => callbacks.notify({ type: "device_code", ...info }),
				onPrompt: (prompt) => callbacks.prompt({ type: "text", ...prompt }),
				onProgress: (message) => callbacks.notify({ type: "progress", message }),
				onManualCodeInput: () => callbacks.prompt({ type: "manual_code", message: "Paste the authorization code" }),
				onSelect: (prompt) => callbacks.prompt({ type: "select", ...prompt }),
				signal: callbacks.signal,
			});
			return { ...credential, type: "oauth" };
		},
		refresh: async (credential, signal) => ({ ...(await config.refreshToken(credential, signal)), type: "oauth" }),
		toAuth: async (credential) => ({ apiKey: config.getApiKey(credential) }),
	};
}

function withConfiguredAuth(
	auth: ModelAuth,
	headers: Record<string, string> | undefined,
	authHeader: boolean,
): ModelAuth {
	let mergedHeaders: ProviderHeaders | undefined =
		auth.headers || headers ? { ...auth.headers, ...headers } : undefined;
	if (authHeader) {
		if (!auth.apiKey) throw new Error("authHeader requires a resolved API key");
		mergedHeaders = { ...mergedHeaders, Authorization: `Bearer ${auth.apiKey}` };
	}
	return { ...auth, headers: mergedHeaders };
}

function configuredApiKey(
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
): string | undefined {
	return extension?.apiKey ?? config?.apiKey;
}

function configuredHeaders(
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
): Record<string, string> | undefined {
	if (!config?.headers && !extension?.headers) return undefined;
	return { ...config?.headers, ...extension?.headers };
}

async function configContextEnv(
	values: readonly string[],
	ctx: AuthContext,
	explicit?: Record<string, string>,
): Promise<Record<string, string> | undefined> {
	const env = { ...explicit };
	for (const name of new Set(values.flatMap(getConfigValueEnvVarNames))) {
		if (env[name] !== undefined) continue;
		const value = await ctx.env(name);
		if (value !== undefined) env[name] = value;
	}
	return Object.keys(env).length > 0 ? env : undefined;
}

function composeApiKeyAuth(
	providerId: string,
	base: Provider | undefined,
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
): ApiKeyAuth | undefined {
	const inherited = base?.auth.apiKey;
	const rawKey = configuredApiKey(config, extension);
	const oauth = extension?.oauth ?? base?.auth.oauth;
	// OAuth-only providers get no fabricated API-key login method.
	if (!inherited && rawKey === undefined && oauth) return undefined;
	const rawHeaders = configuredHeaders(config, extension);
	const authHeader = extension?.authHeader ?? config?.authHeader ?? false;
	return {
		name: inherited?.name ?? "API key",
		login:
			inherited?.login ??
			(async (interaction: AuthInteraction) => ({
				type: "api_key",
				key: await interaction.prompt({ type: "secret", message: "Enter API key" }),
			})),
		check: async (input) => {
			if (input.credential) {
				if (inherited?.check) return inherited.check(input);
				if (input.credential.key) return { type: "api_key", source: "stored credential" };
				const resolved = await inherited?.resolve(input);
				return resolved ? { type: "api_key", source: resolved.source } : undefined;
			}
			if (rawKey !== undefined) {
				if (isCommandConfigValue(rawKey)) return { type: "api_key", source: "configured API key" };
				const envNames = getConfigValueEnvVarNames(rawKey);
				for (const name of envNames) {
					if ((await input.ctx.env(name)) === undefined) return undefined;
				}
				return { type: "api_key", source: "configured API key" };
			}
			if (inherited?.check) return inherited.check(input);
			const resolved = await inherited?.resolve(input);
			return resolved ? { type: "api_key", source: resolved.source } : undefined;
		},
		resolve: async (input) => {
			let result: AuthResult | undefined;
			if (input.credential) {
				result = inherited
					? await inherited.resolve(input)
					: input.credential.key
						? { auth: { apiKey: input.credential.key }, env: input.credential.env, source: "stored credential" }
						: undefined;
			} else if (rawKey !== undefined) {
				const env = await configContextEnv([rawKey], input.ctx);
				const key = resolveConfigValueOrThrow(rawKey, `API key for provider "${providerId}"`, env);
				result = inherited
					? await inherited.resolve({ ...input, credential: { type: "api_key", key } })
					: { auth: { apiKey: key }, source: "configured API key" };
			} else {
				result = await inherited?.resolve(input);
			}
			if (!result) return undefined;
			const explicitEnv = { ...(input.credential?.env ?? {}), ...(result.env ?? {}) };
			const headerEnv = await configContextEnv(Object.values(rawHeaders ?? {}), input.ctx, explicitEnv);
			const headers = resolveHeadersOrThrow(rawHeaders, `provider "${providerId}"`, headerEnv);
			return { ...result, auth: withConfiguredAuth(result.auth, headers, authHeader) };
		},
	};
}

function composeOAuthAuth(
	providerId: string,
	base: Provider | undefined,
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
): OAuthAuth | undefined {
	const oauth = extension?.oauth ? adaptOAuth(extension.oauth) : base?.auth.oauth;
	if (!oauth) return undefined;
	const rawHeaders = configuredHeaders(config, extension);
	const authHeader = extension?.authHeader ?? config?.authHeader ?? false;
	return {
		...oauth,
		toAuth: async (credential) => {
			const auth = await oauth.toAuth(credential);
			const env = credential.env;
			const headers = resolveHeadersOrThrow(
				rawHeaders,
				`provider "${providerId}"`,
				typeof env === "object" && env !== null ? (env as Record<string, string>) : undefined,
			);
			return withConfiguredAuth(auth, headers, authHeader);
		},
	};
}

function rawModelHeaders(
	model: Model<Api>,
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
): Record<string, string> | undefined {
	const definition = config?.models?.find((entry) => (!entry.type || entry.type === "chat") && entry.id === model.id);
	const extensionModel = extension?.models?.find((entry) => (!entry.type || entry.type === "chat") && entry.id === model.id);
	// All three config layers contain strings. Discard shadowed values before expanding commands.
	const defined = mergeProviderHeaders(definition?.headers, extensionModel?.headers);
	return mergeProviderHeaders(defined, config?.modelOverrides?.[model.id]?.headers) as Record<string, string> | undefined;
}

export function validateExtensionProvider(
	providerId: string,
	base: Provider | undefined,
	modelsConfig: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput,
): void {
	if (extension.streamSimple && !extension.api) {
		throw new Error(`Provider ${providerId}: "api" is required when registering streamSimple.`);
	}
	composeTypedModels(providerId, base, modelsConfig, extension);
	applyExtension(providerId, applyModelsJson(providerId, base?.getModels() ?? [], modelsConfig), extension);
}

/** Compose built-in, models.json, and extension layers without reading credentials. */
export function composeModelProvider(
	providerId: string,
	base: Provider | undefined,
	modelConfig: ModelConfig,
	extension: ProviderConfigInput | undefined,
): Provider {
	const config = modelConfig.getProvider(providerId);
	let typed = composeTypedModels(providerId, base, config, extension);
	let extensionOAuthCredential: OAuthCredentials | undefined;
	let refreshedExtensionModels: ProviderConfigInput["models"];
	const currentExtension = (): ProviderConfigInput | undefined =>
		extension && refreshedExtensionModels ? { ...extension, models: refreshedExtensionModels } : extension;
	const hasDeclaredCapabilities = (modelId: string): boolean =>
		config?.models?.some((model) => (!model.type || model.type === "chat") && model.id === modelId && model.capabilities !== undefined) === true ||
		config?.modelOverrides?.[modelId]?.capabilities !== undefined ||
		currentExtension()?.models?.some((model) => (!model.type || model.type === "chat") && model.id === modelId && model.capabilities !== undefined) === true;
	// models.json modelOverrides are the topmost user-config layer: they apply once,
	// after custom-model upserts, extension model replacement, and legacy OAuth projection.
	const getModels = () => {
		const oauthCapabilityOverrides = new Set<string>();
		let models = applyExtension(
			providerId,
			applyModelsJson(providerId, base?.getModels() ?? [], config),
			currentExtension(),
		);
		if (extensionOAuthCredential && extension?.oauth?.modifyModels) {
			const originals = new Map(models.map((model) => [model.id, {
				model,
				capabilityInputs: snapshotCapabilityInputs(model),
			}]));
			const cloneOrigins = new WeakMap<object, ReturnType<typeof originals.get>>();
			const capabilityOrigins = new WeakMap<object, ReturnType<typeof originals.get> | null>();
			for (const original of originals.values()) {
				const capabilities = original.model.capabilities;
				if (!capabilities) continue;
				capabilityOrigins.set(
					capabilities,
					capabilityOrigins.has(capabilities) ? null : original,
				);
			}
			const extensionModels = models.map((model) => {
				const clone = cloneModelForExtension(model);
				cloneOrigins.set(clone, originals.get(model.id));
				return clone;
			});
			models = extension.oauth.modifyModels(extensionModels, extensionOAuthCredential).map((model) => {
				const capabilityOrigin = model.capabilities
					? capabilityOrigins.get(model.capabilities)
					: undefined;
				const original = cloneOrigins.get(model) ?? capabilityOrigin ?? originals.get(model.id);
				const inheritedCapabilities = original?.model.capabilities === model.capabilities;
				const capabilityInputsChanged =
					original !== undefined &&
					!isDeepStrictEqual(original.capabilityInputs, snapshotCapabilityInputs(model));
				if (!inheritedCapabilities && model.capabilities !== undefined) oauthCapabilityOverrides.add(model.id);
				return inheritedCapabilities && capabilityInputsChanged ? projectInheritedAudio({ ...model, capabilities: undefined }) : model;
			});
		}
		const overlaid = models.map((model) => {
			const override = config?.modelOverrides?.[model.id];
			return override ? applyModelOverride(model, override) : model;
		});
		if (!config && !extension) return overlaid;
		return overlaid.map((model) => {
			const raw = stripModelRuntimeProfile(model);
			const enriched = base?.profileModel?.(raw) ?? raw;
			const preserveCapabilities = hasDeclaredCapabilities(model.id) || oauthCapabilityOverrides.has(model.id);
			return withModelProfile(enriched, "explicit-custom", {
				costKnown: model.costKnown ?? true,
				diagnostics: model.profileDiagnostics,
				capabilities: preserveCapabilities ? model.capabilities : undefined,
			});
		});
	};
	// Validate eagerly so registration/reload reports structural errors immediately.
	getModels();
	const apiKey = composeApiKeyAuth(providerId, base, config, extension);
	const oauth = composeOAuthAuth(providerId, base, config, extension);
	if (!apiKey && !oauth) throw new Error(`Provider ${providerId}: no authentication method configured.`);

	const supportsBaseApi = (api: Api) => {
		if (!base) return false;
		if (base.chatApis?.includes(api)) return true;
		for (const entry of base.getModels()) if (entry.api === api) return true;
		return false;
	};
	const streamWith = (
		model: Model<Api>,
		context: Context,
		options: StreamOptions | undefined,
		simple: boolean,
	): AssistantMessageEventStream =>
		lazyStream(model, async () => {
			if (extension?.streamSimple && model.api === extension.api) {
				return extension.streamSimple(model, context, options as SimpleStreamOptions);
			}
			if (base && supportsBaseApi(model.api)) {
				return simple
					? base.streamSimple(model, context, options as SimpleStreamOptions)
					: base.stream(model, context, options);
			}
			const api = getApiProvider(model.api);
			if (!api) throw new Error(`No API provider registered for api: ${model.api}`);
			return simple
				? api.streamSimple(model, context, options as SimpleStreamOptions)
				: api.stream(model, context, options);
		});

	const provider: Provider = {
		...typedHandlers(base, config, () => typed),
		id: providerId,
		name: extension?.name ?? config?.name ?? base?.name ?? extension?.oauth?.name ?? providerId,
		baseUrl: extension?.baseUrl ?? config?.baseUrl ?? base?.baseUrl,
		headers: base?.headers,
		auth: { ...(apiKey ? { apiKey } : {}), ...(oauth ? { oauth } : {}) },
		profileModel: base?.profileModel,
		getModels,
		accountCatalog: base?.accountCatalog === "local" &&
			(isCommandConfigValue(configuredApiKey(config, extension) ?? "") ||
				Object.values(configuredHeaders(config, extension) ?? {}).some(isCommandConfigValue))
			? "online" : base?.accountCatalog,
		publicCatalog: base?.publicCatalog && !extension?.refreshModels && !extension?.oauth?.modifyModels,
		refreshModels:
			base?.refreshModels || extension?.refreshModels || extension?.oauth?.modifyModels
				? async (context) => {
						await base?.refreshModels?.(context);
						let refreshed: NonNullable<ProviderConfigInput["models"]> | undefined;
						if (extension?.refreshModels) refreshed = await extension.refreshModels(context);
						if (context.signal.aborted) return;
						const oauthCredential = context.credential?.type === "oauth" ? context.credential : undefined;
						await context.publish({
							update: () => {
								if (refreshed) {
									// Validate before publishing the new synchronous list.
									applyExtension(providerId, applyModelsJson(providerId, base?.getModels() ?? [], config), {
										...extension,
										models: refreshed,
									});
								}
								// The native provider may also have published a new list under a static config overlay.
								const next = extension && refreshed ? { ...extension, models: refreshed } : currentExtension();
								typed = composeTypedModels(providerId, base, config, next);
								if (refreshed) refreshedExtensionModels = refreshed;
								extensionOAuthCredential = oauthCredential;
							},
						});
					}
				: undefined,
		filterModels: base?.filterModels
			? (models, credential: Credential | undefined) => base.filterModels!(models, credential)
			: undefined,
		stream: (model, context, options) => streamWith(model, context, options, false),
		streamSimple: (model, context, options) => streamWith(model, context, options, true),
	};

	const fetchDeferred = base?.fetchDeferred;
	if (fetchDeferred) {
		provider.fetchDeferred = (model, handle, options) => fetchDeferred(model, handle, options);
	}
	const cancelDeferred = base?.cancelDeferred;
	if (cancelDeferred) {
		provider.cancelDeferred = (model, handle, options) => cancelDeferred(model, handle, options);
	}

	return provider;
}

export function resolveConfiguredModelHeaders(
	model: Model<Api>,
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
	env?: Record<string, string>,
): Record<string, string> | undefined {
	return resolveHeadersOrThrow(
		rawModelHeaders(model, config, extension),
		`model "${model.provider}/${model.id}"`,
		env,
	);
}

export interface CompatibilityRequestConfig {
	headers?: ProviderHeaders;
	authHeader: boolean;
}

export function resolveCompatibilityRequestConfig(
	model: Model<Api>,
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
): CompatibilityRequestConfig {
	const configured = resolveHeadersOrThrow(
		mergeProviderHeaders(configuredHeaders(config, extension), rawModelHeaders(model, config, extension)) as Record<string, string> | undefined,
		`model "${model.provider}/${model.id}"`,
	);
	return {
		headers: mergeProviderHeaders(model.headers, configured),
		authHeader: extension?.authHeader ?? config?.authHeader ?? false,
	};
}

export function configuredRequestAuthStatus(
	config: ModelsJsonProvider | undefined,
	extension: ProviderConfigInput | undefined,
): AuthStatus | undefined {
	const value = configuredApiKey(config, extension);
	if (value === undefined) return undefined;
	if (isCommandConfigValue(value)) return { configured: true, source: "models_json_command" };
	const names = getConfigValueEnvVarNames(value);
	if (names.length > 0) {
		return isConfigValueConfigured(value)
			? { configured: true, source: "environment", label: names.join(", ") }
			: { configured: false };
	}
	return { configured: true, source: extension?.apiKey !== undefined ? "fallback" : "models_json_key" };
}
