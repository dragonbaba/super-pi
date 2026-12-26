import { join } from "node:path";
import {
	type Api,
	type ApiStreamOptions,
	type AssistantImages,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierOptions,
	type ClassifierResult,
	type ImagesApi,
	type ImagesContext,
	type ImagesModel,
	type ImagesOptions,
	type MutableImagesModels,
	createImagesModels,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type AuthCheck,
	type AuthInteraction,
	type AuthOperationOptions,
	type AuthResult,
	type AuthType,
	type Context,
	type Credential,
	type CredentialInfo,
	type CredentialStore,
	createModels,
	deepSeekFlashAliasTarget,
	type DeferredCancelOptions,
	type DeferredFetchOptions,
	type DeferredHandle,
	lazyStream,
	isRetiredCatalogModel,
	type LoginOptions,
	type Model,
	type Models,
	type ModelsApiStreamOptions,
	type ModelsDeferredCancelOptions,
	type ModelsDeferredFetchOptions,
	ModelsError,
	type ModelsRefreshOptions,
	type ModelsRefreshResult,
	type ModelsRequestTransforms,
	type ModelsSimpleStreamOptions,
	type ModelsStore,
	mergeProviderHeaders,
	type MutableModels,
	type Provider,
	type ProviderHeaders,
	type ProviderRequestOptions,
	type SimpleStreamOptions,
	type StreamOptions,
	conservativeModelCapabilities,
	withModelProfile,
} from "@super-pi/ai";
import { classify as classifyApi, validateClassifierInput } from "@super-pi/ai/compat";
import * as builtinProviderCatalog from "@super-pi/ai/providers/all";
import { COPILOT_DEFAULT_URL, isCopilotAccountEndpoint } from "@super-pi/ai/providers/github-copilot-endpoint";
import { getAgentDir, getModelsPath } from "../config.ts";
import { operationSignal, raceWithAbortSignal } from "../utils/abort.ts";
import { AuthStorage as DefaultAuthStorage } from "./auth-storage.ts";
import { ModelConfig } from "./model-config.ts";
import { FileModelsStore, InMemoryCodingAgentModelsStore } from "./models-store.ts";
import {
	type AuthStatus,
	type CompatibilityRequestConfig,
	composeModelProvider,
	configuredRequestAuthStatus,
	type ProviderConfigInput,
	resolveCompatibilityRequestConfig,
	resolveConfiguredModelHeaders,
	validateExtensionProvider,
} from "./provider-composer.ts";
import { OpenRouterAccountCatalog } from "./openrouter-account-catalog.ts";
import { withRemoteCatalog } from "./remote-catalog-provider.ts";
import { RuntimeCredentials } from "./runtime-credentials.ts";
import type { OpenAICodexDispatch, OpenAIResponsesDispatch, ProviderRequestAuthSnapshot } from "./extensions/types.ts";

/** Internal logical-request context; never forwarded to a Provider's options or telemetry. */
export interface ProviderRequestContext {
	readonly auth: ProviderRequestAuthSnapshot;
	readonly assertCurrent: () => void;
	readonly onStreamSettled?: (failed: boolean, error?: unknown) => void;
}

interface ModelRuntimeSnapshot {
	available: readonly Model<Api>[];
	configuredProviders: ReadonlySet<string>;
	storedProviders: ReadonlySet<string>;
	auth: ReadonlyMap<string, AuthCheck | undefined>;
}

function indexAvailable(ids: Map<string, Set<string>>, models: readonly Model<Api>[], except?: string): void {
	for (const model of models) {
		if (model.provider === except) continue;
		let group = ids.get(model.provider);
		if (!group) {
			group = new Set();
			ids.set(model.provider, group);
		}
		group.add(model.id);
	}
}

export interface CreateModelRuntimeOptions {
	/** Credential storage. Defaults to the file at authPath. */
	credentials?: CredentialStore;
	authPath?: string;
	modelsPath?: string | null;
	modelsStore?: ModelsStore;
	modelsStorePath?: string;
	/** Allow create() to refresh model catalogs over the network. Defaults to false. */
	allowModelNetwork?: boolean;
	/** Timeout for the create-time network model refresh. */
	modelRefreshTimeoutMs?: number;
	catalogBaseUrl?: string;
	/** Optional caller cancellation for initial cache restoration and availability checks. */
	signal?: AbortSignal;
	/** Skip initial catalog and availability refresh. Static models remain available. */
	refreshOnCreate?: boolean;
}

export interface ModelRuntimeAuthOverrides extends AuthOperationOptions {
	apiKey?: string;
	env?: Record<string, string>;
	/** Require this much remaining OAuth-token validity; defaults to five minutes. */
	minOAuthValidityMs?: number;
}

export type CredentialSynchronizationOperation = "login" | "logout" | "setRuntimeApiKey" | "removeRuntimeApiKey";

/** Credentials changed successfully, but the local model/auth snapshot could not be synchronized. */
export class CredentialSynchronizationError extends Error {
	readonly providerId: string;
	readonly operation: CredentialSynchronizationOperation;
	readonly credential: Credential | undefined;

	constructor(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		options: ErrorOptions,
	) {
		super(`Credential ${operation} committed for ${providerId}, but local synchronization failed`, options);
		this.name = "CredentialSynchronizationError";
		this.providerId = providerId;
		this.operation = operation;
		this.credential = credential;
	}
}

/** Configured pi-ai Models collection used by coding-agent and SDK consumers. */
export class ModelRuntime implements Models {
	private readonly models: MutableModels;
	private readonly credentials: RuntimeCredentials;
	private readonly defaultBuiltins: ReadonlyMap<string, Provider>;
	private readonly builtins = new Map<string, Provider>();
	private readonly nativeExtensionProviders = new Map<string, Provider>();
	private readonly openRouterCatalog = new OpenRouterAccountCatalog();
	private readonly images: MutableImagesModels;
	private readonly extensionProviders = new Map<string, ProviderConfigInput>();
	private readonly compositionErrors = new Map<string, string>();
	private readonly modelsPath: string | undefined;
	private readonly modelNetworkEnabled: boolean;
	private config: ModelConfig;
	private snapshot: ModelRuntimeSnapshot = {
		available: [],
		configuredProviders: new Set(),
		storedProviders: new Set(),
		auth: new Map(),
	};
	private availabilityRefreshSeq = 0;
	private availabilityErrorSeq = 0;
	private readonly providerAvailabilitySeq = new Map<string, number>();
	private availabilityError: string | undefined;
	private readonly lifetime = new AbortController();
	private readonly credentialOperations = new Map<string, Promise<unknown>>();
	private readonly credentialGenerations = new Map<string, number>();
	private credentialSignals?: Map<string, AbortController>;

	private constructor(
		credentials: RuntimeCredentials,
		config: ModelConfig,
		modelsPath: string | undefined,
		modelsStore: ModelsStore,
		providers: readonly Provider[],
		modelNetworkEnabled: boolean,
	) {
		this.credentials = credentials;
		this.config = config;
		this.modelsPath = modelsPath;
		this.modelNetworkEnabled = modelNetworkEnabled;
		this.defaultBuiltins = new Map(providers.map((provider) => [provider.id, provider]));
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		this.images = createImagesModels({ credentials });
		this.models = createModels({ credentials, modelsStore });
		this.rebuildProviders();
	}

	static async create(options: CreateModelRuntimeOptions = {}): Promise<ModelRuntime> {
		const credentials = new RuntimeCredentials(options.credentials ?? DefaultAuthStorage.create(options.authPath));
		const modelsPath =
			options.modelsPath === null ? undefined : (options.modelsPath ?? getModelsPath());
		const config = await ModelConfig.load(modelsPath);
		const modelsStore =
			options.modelsStore ??
			(modelsPath
				? new FileModelsStore(options.modelsStorePath ?? join(getAgentDir(), "models-store.json"))
				: new InMemoryCodingAgentModelsStore());
		const providers = builtinProviderCatalog
			.builtinProviders()
			.map((provider) =>
				provider.id === "radius"
					? provider
					: withRemoteCatalog(provider, options.catalogBaseUrl, builtinProviderCatalog.getBuiltinModelDataGeneratedAt(provider.id)),
			);
		const runtime = new ModelRuntime(
			credentials,
			config,
			modelsPath,
			modelsStore,
			providers,
			process.env.SP_OFFLINE === undefined,
		);
		runtime.configureRadiusProviders();
		runtime.rebuildProviders();
		const refreshFromNetwork = runtime.modelNetworkEnabled && options.allowModelNetwork === true;
		const controller =
			refreshFromNetwork && options.modelRefreshTimeoutMs !== undefined ? new AbortController() : undefined;
		const timeout = controller ? setTimeout(() => controller.abort(), options.modelRefreshTimeoutMs) : undefined;
		const signal = controller
			? options.signal
				? AbortSignal.any([options.signal, controller.signal])
				: controller.signal
			: options.signal;
		try {
			if (options.refreshOnCreate !== false) {
				await runtime.refresh({ allowNetwork: refreshFromNetwork, signal });
			}
		} finally {
			if (timeout) clearTimeout(timeout);
		}
		return runtime;
	}

	private configureRadiusProviders(): void {
		this.builtins.clear();
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		for (const providerId of this.config.getProviderIds()) {
			const config = this.config.getProvider(providerId);
			if (config?.oauth !== "radius" || !config.baseUrl) continue;
			this.builtins.set(
				providerId,
				builtinProviderCatalog.radiusProvider({
					id: providerId,
					name: config.name ?? providerId,
					gateway: config.baseUrl.replace(/\/v1\/?$/u, ""),
				}),
			);
		}
	}

	private providerIds(): Set<string> {
		return new Set([
			...this.builtins.keys(),
			...this.nativeExtensionProviders.keys(),
			...this.config.getProviderIds(),
			...this.extensionProviders.keys(),
		]);
	}

	private withProfiledModels(provider: Provider, defaultSource: NonNullable<Model<Api>["profileSource"]>): Provider {
		let previousModels: readonly Model<Api>[] | undefined;
		let profiledModels: readonly Model<Api>[] | undefined;
		return {
			...provider,
			getModels: () => {
				const models = provider.getModels();
				if (models === previousModels && profiledModels) return profiledModels;
				previousModels = models;
				profiledModels = models.map((model) =>
					withModelProfile(model, model.profileSource ?? defaultSource, {
						costKnown: model.costKnown ?? model.profileSource !== "conservative-fallback",
						diagnostics: model.profileDiagnostics,
						capabilities: model.capabilities,
					}),
				);
				return profiledModels;
			},
		};
	}

	private recomposeProvider(providerId: string): void {
		this.composeProvider(providerId);
		const provider = this.models.getProvider(providerId);
		if (!provider?.getImageModels || !provider.generateImages) {
			this.images.deleteProvider(providerId);
			return;
		}
		this.images.setProvider({
			id: providerId, name: provider.name, auth: provider.auth,
			resolveTypedHeaders: provider.resolveTypedHeaders?.bind(provider),
			getModels: provider.getImageModels.bind(provider),
			generateImages: provider.generateImages.bind(provider),
		});
	}

	private composeProvider(providerId: string): void {
		let base = this.nativeExtensionProviders.get(providerId) ?? this.builtins.get(providerId);
		const extension = this.extensionProviders.get(providerId);
		if (providerId === "openrouter" && base && base === this.defaultBuiltins.get(providerId)) {
			const config = this.config.getProvider(providerId);
			base = this.openRouterCatalog.wrap(base, extension?.baseUrl ?? config?.baseUrl, extension?.apiKey ?? config?.apiKey);
		}
		if (!base && !this.config.getProvider(providerId) && !extension) {
			this.models.deleteProvider(providerId);
			this.compositionErrors.delete(providerId);
			return;
		}
		if (base && !this.config.getProvider(providerId) && !extension) {
			// Built-in factories and remote-catalog wrappers already publish profiled models.
			// Native extension providers still need the explicit-custom runtime boundary.
			this.models.setProvider(
				this.nativeExtensionProviders.has(providerId)
					? this.withProfiledModels(base, "explicit-custom")
					: base,
			);
			this.compositionErrors.delete(providerId);
			return;
		}
		try {
			this.models.setProvider(
				this.withProfiledModels(composeModelProvider(providerId, base, this.config, extension), "built-in"),
			);
			this.compositionErrors.delete(providerId);
		} catch (error) {
			this.compositionErrors.set(providerId, error instanceof Error ? error.message : String(error));
			if (base) {
				const source = this.nativeExtensionProviders.has(providerId) ? "explicit-custom" : "built-in";
				this.models.setProvider(this.withProfiledModels(base, source));
			}
			else this.models.deleteProvider(providerId);
		}
	}

	private rebuildProviders(): void {
		this.images.clearProviders();
		this.models.clearProviders();
		this.compositionErrors.clear();
		for (const providerId of this.providerIds()) this.recomposeProvider(providerId);
	}

	// Eligibility belongs to provider/ID. Catalog publication can replace the object,
	// even if cancellation prevents the subsequent availability check.
	private currentAvailable(
		approved: readonly Model<Api>[],
		replaceProvider?: string,
		includeConfigured = false,
	): Model<Api>[] {
		const ids = new Map<string, Set<string>>();
		if (replaceProvider !== undefined) indexAvailable(ids, this.snapshot.available, replaceProvider);
		indexAvailable(ids, approved);
		const available: Model<Api>[] = [];
		for (const model of this.models.getModels()) {
			if (ids.get(model.provider)?.has(model.id) ||
				(includeConfigured && this.snapshot.configuredProviders.has(model.provider) &&
					!this.models.getProvider(model.provider)?.filterModels)) {
				available.push(model);
			}
		}
		return available;
	}

	private updateModelSnapshot(includeConfigured = false): void {
		this.snapshot = { ...this.snapshot, available: this.currentAvailable(this.snapshot.available, undefined, includeConfigured) };
	}

	private async runAvailabilityRefresh(seq: number, errorSeq: number, signal: AbortSignal): Promise<void> {
		const providers = this.models.getProviders();
		const [available, checks, credentials] = await Promise.all([
			this.models.getAvailable(undefined, { signal }),
			Promise.all(
				providers.map(
					async (provider): Promise<[string, AuthCheck | undefined]> => [
						provider.id,
						await this.models.checkAuth(provider.id, { signal }),
					],
				),
			),
			this.credentials.list({ signal }),
		]);
		if (seq !== this.availabilityRefreshSeq || signal.aborted) return;
		const auth = new Map(checks);
		const configuredProviders = new Set(
			checks
				.filter((entry): entry is [string, AuthCheck] => entry[1] !== undefined)
				.map(([providerId]) => providerId),
		);
		this.snapshot = {
			available: this.currentAvailable(available),
			configuredProviders,
			storedProviders: new Set(credentials.map((entry) => entry.providerId)),
			auth,
		};
		if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
	}

	private queueAvailabilityRefresh(signal?: AbortSignal): Promise<void> {
		const seq = ++this.availabilityRefreshSeq;
		for (const [providerId, providerSeq] of this.providerAvailabilitySeq) {
			this.providerAvailabilitySeq.set(providerId, providerSeq + 1);
		}
		const errorSeq = ++this.availabilityErrorSeq;
		const effectiveSignal = operationSignal(signal);
		return this.runAvailabilityRefresh(seq, errorSeq, effectiveSignal).catch((error) => {
			if (errorSeq === this.availabilityErrorSeq && !effectiveSignal.aborted) {
				this.availabilityError = error instanceof Error ? error.message : String(error);
			}
			throw error;
		});
	}

	private async refreshProviderAvailability(providerId: string, signal: AbortSignal): Promise<void> {
		// Invalidate any full availability pass that started before this credential change.
		++this.availabilityRefreshSeq;
		const providerSeq = (this.providerAvailabilitySeq.get(providerId) ?? 0) + 1;
		this.providerAvailabilitySeq.set(providerId, providerSeq);
		const errorSeq = ++this.availabilityErrorSeq;
		try {
			const [available, auth, credential] = await Promise.all([
				this.models.getAvailable(providerId, { signal }),
				this.models.checkAuth(providerId, { signal }),
				this.credentials.read(providerId, { signal }),
			]);
			signal.throwIfAborted();
			if (this.providerAvailabilitySeq.get(providerId) !== providerSeq) return;
			const configuredProviders = new Set(this.snapshot.configuredProviders);
			const storedProviders = new Set(this.snapshot.storedProviders);
			const authByProvider = new Map(this.snapshot.auth);
			if (auth) {
				configuredProviders.add(providerId);
				authByProvider.set(providerId, auth);
			} else {
				configuredProviders.delete(providerId);
				authByProvider.delete(providerId);
			}
			if (credential) storedProviders.add(providerId);
			else storedProviders.delete(providerId);
			this.snapshot = {
				available: this.currentAvailable(available, providerId),
				configuredProviders,
				storedProviders,
				auth: authByProvider,
			};
			if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
		} catch (error) {
			if (
				this.providerAvailabilitySeq.get(providerId) === providerSeq &&
				errorSeq === this.availabilityErrorSeq &&
				!signal.aborted
			) {
				this.availabilityError = error instanceof Error ? error.message : String(error);
			}
			throw error;
		}
	}

	getProviders(): readonly Provider[] {
		return this.models.getProviders();
	}

	getProvider(providerId: string): Provider | undefined {
		return this.models.getProvider(providerId);
	}

	getImageModels(providerId?: string): readonly ImagesModel<ImagesApi>[] {
		return this.images.getModels(providerId);
	}

	getImageModel(providerId: string, id: string): ImagesModel<ImagesApi> | undefined {
		return this.images.getModel(providerId, id);
	}

	getClassifierModels(providerId?: string): readonly ClassifierModel[] {
		if (providerId !== undefined) return this.getProvider(providerId)?.getClassifierModels?.() ?? [];
		const all: ClassifierModel[] = [];
		for (const provider of this.getProviders()) {
			for (const model of provider.getClassifierModels?.() ?? []) all.push(model);
		}
		return all;
	}

	getClassifierModel(providerId: string, id: string): ClassifierModel | undefined {
		return this.getClassifierModels(providerId).find(model => model.id === id);
	}

	async generateImages(model: ImagesModel<ImagesApi>, context: ImagesContext, options?: ImagesOptions): Promise<AssistantImages> {
		const signal = this.withLifetime(options?.signal);
		try {
			signal.throwIfAborted();
			const current = this.getImageModel(model.provider, model.id);
			if (!current || current.api !== model.api) throw new Error("Unknown image model " + model.id);
			let count = 0;
			for (const input of context.input) {
				if (!current.input.includes(input.type)) throw new Error("Unsupported image model input " + input.type);
				if (input.type === "image") count++;
			}
			const max = current.inputLimits?.images?.maxPerRequest;
			if (max !== undefined && count > max) throw new Error("Image model accepts at most " + max + " images");
			return await this.images.generateImages(current, context, { ...options, signal });
		} catch (error) {
			return {
				api: model.api, provider: model.provider, model: model.id, output: [],
				stopReason: signal.aborted ? "aborted" : "error",
				errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now(),
			};
		}
	}

	async classify(model: ClassifierModel, context: ClassifierContext, options?: ClassifierOptions): Promise<ClassifierResult> {
		const signal = this.withLifetime(options?.signal);
		try {
			signal.throwIfAborted();
			const provider = this.getProvider(model.provider);
			const current = this.getClassifierModel(model.provider, model.id);
			if (!provider || !current || current.api !== model.api) throw new Error("Unknown classifier " + model.id);
			validateClassifierInput(current, context);
			const resolved = await this.getAuth(provider.id, { apiKey: options?.apiKey, env: options?.env, signal });
			signal.throwIfAborted();
			if (provider !== this.getProvider(model.provider)) throw new Error("Classifier provider changed");
			const auth = resolved?.auth;
			const env = { ...resolved?.env, ...options?.env };
			const configured = provider.resolveTypedHeaders?.(current, env) ?? current.headers;
			const request = {
				...options, signal,
				apiKey: options?.apiKey ?? auth?.apiKey,
				headers: mergeProviderHeaders(mergeProviderHeaders(auth?.headers, configured), options?.headers),
				env,
			};
			const target = auth?.baseUrl ? { ...current, baseUrl: auth.baseUrl } : current;
			return await (provider.classify ? provider.classify(target, context, request) : classifyApi(target, context, request));
		} catch (error) {
			return {
				api: model.api, provider: model.provider, model: model.id, answers: {},
				stopReason: signal.aborted ? "aborted" : "error",
				errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now(),
			};
		}
	}

	getModels(providerId?: string): readonly Model<Api>[] {
		return this.models.getModels(providerId);
	}

	getModel(providerId: string, modelId: string): Model<Api> | undefined {
		const exact = this.models.getModel(providerId, modelId);
		if (exact) return exact;
		// DeepSeek still accepts these aliases for the same Flash deployment.
		if (providerId === "deepseek") {
			const canonicalId = deepSeekFlashAliasTarget(modelId);
			if (canonicalId) return this.models.getModel(providerId, canonicalId);
		}
		return undefined;
	}

	/**
	 * Build an unknown-model profile from provider transport identity only.
	 * Catalog siblings may identify an unambiguous API adapter, but none of their
	 * limits, pricing, modalities, reasoning, cache, or compatibility fields are copied.
	 */
	createConservativeFallbackModel(providerId: string, modelId: string): Model<Api> | undefined {
		if (providerId === "openai-codex" && isRetiredCatalogModel(providerId, modelId.toLowerCase())) return undefined;
		const provider = this.models.getProvider(providerId);
		if (!provider) return undefined;
		const configured = this.config.getProvider(providerId);
		const extension = this.extensionProviders.get(providerId);
		const catalogApis = new Set(provider.getModels().map((model) => model.api));
		const api = extension?.api ?? configured?.api ?? (catalogApis.size === 1 ? [...catalogApis][0] : undefined);
		if (!api) return undefined;

		const contextWindow = 32_768;
		const maxTokens = 4_096;
		return withModelProfile(
			{
				id: modelId,
				name: modelId,
				api,
				provider: providerId,
				baseUrl: extension?.baseUrl ?? configured?.baseUrl ?? provider.baseUrl ?? "",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens,
			},
			"conservative-fallback",
			{
				costKnown: false,
				capabilities: conservativeModelCapabilities(contextWindow, maxTokens),
				diagnostics: [
					{
						code: "CONSERVATIVE_FALLBACK",
						message: `Unknown model ${providerId}/${modelId} uses conservative capabilities; pricing is unknown.`,
					},
				],
			},
		);
	}

	async checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined> {
		return this.models.checkAuth(providerId, options);
	}

	async getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> {
		if (providerId) {
			const errorSeq = ++this.availabilityErrorSeq;
			try {
				const available = await this.models.getAvailable(providerId, options);
				if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
				return available;
			} catch (error) {
				if (errorSeq === this.availabilityErrorSeq && !options?.signal?.aborted) {
					this.availabilityError = error instanceof Error ? error.message : String(error);
				}
				throw error;
			}
		}
		await this.queueAvailabilityRefresh(options?.signal);
		return this.snapshot.available;
	}

	getAvailableSnapshot(): readonly Model<Api>[] {
		return this.snapshot.available;
	}

	getError(): string | undefined {
		const errors: string[] = [];
		const configError = this.config.getError();
		if (configError) errors.push(configError);
		for (const [providerId, error] of this.compositionErrors) {
			errors.push(`Provider "${providerId}": ${error}`);
		}
		if (this.availabilityError) errors.push(`Availability refresh: ${this.availabilityError}`);
		return errors.length > 0 ? errors.join("\n\n") : undefined;
	}

	getRegisteredProviderConfig(providerId: string): ProviderConfigInput | undefined {
		return this.extensionProviders.get(providerId);
	}

	getRegisteredProviderIds(): readonly string[] {
		return [...new Set([...this.extensionProviders.keys(), ...this.nativeExtensionProviders.keys()])];
	}

	getRegisteredNativeProvider(providerId: string): Provider | undefined {
		return this.nativeExtensionProviders.get(providerId);
	}

	/** @internal Compatibility fallback for ModelRegistry when provider auth is unconfigured. */
	getCompatibilityRequestConfig(model: Model<Api>): CompatibilityRequestConfig {
		return resolveCompatibilityRequestConfig(
			model,
			this.config.getProvider(model.provider),
			this.extensionProviders.get(model.provider),
		);
	}

	isUsingOAuth(providerId: string): boolean {
		return this.snapshot.auth.get(providerId)?.type === "oauth";
	}

	isUsingSubscription(providerId: string): boolean {
		return this.isUsingOAuth(providerId) && this.models.getProvider(providerId)?.auth.oauth?.isSubscription === true;
	}

	hasConfiguredAuth(providerId: string): boolean {
		return this.snapshot.configuredProviders.has(providerId);
	}

	/** Drain in-flight commits without closing a caller-owned runtime. */
	settleCredentialWrites(): Promise<void> {
		return this.credentials.settled();
	}

	/** Stop new rotations. An already-started OAuth transaction has its own deadline and must finish. */
	dispose(): Promise<void> {
		this.lifetime.abort();
		if (this.credentialSignals) {
			for (const controller of this.credentialSignals.values()) controller.abort();
			this.credentialSignals.clear();
		}
		this.openRouterCatalog.clear();
		return this.settleCredentialWrites();
	}

	private withLifetime(signal?: AbortSignal): AbortSignal {
		return signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
	}

	/** Only a built-in Copilot login can replace the catalog's individual endpoint for delegation. */
	async matchesCopilotEndpoint(model: Model<Api>, baseUrl: string, apiKey: string, signal: AbortSignal): Promise<boolean> {
		const provider = model.provider;
		const oauth = this.defaultBuiltins.get(provider)?.auth.oauth;
		if (provider !== "github-copilot" || model.baseUrl !== COPILOT_DEFAULT_URL ||
			!oauth || this.models.getProvider(provider)?.auth.oauth !== oauth) return false;
		const credential = await this.credentials.read(provider, { signal: this.withLifetime(signal) });
		return credential?.type === "oauth" && credential.access === apiKey && isCopilotAccountEndpoint(baseUrl, credential);
	}

	getAuth(providerId: string, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	getAuth(model: Model<Api>, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	async getAuth(
		providerOrModel: string | Model<Api>,
		overrides: ModelRuntimeAuthOverrides = {},
	): Promise<AuthResult | undefined> {
		const signal = this.withLifetime(overrides.signal);
		signal.throwIfAborted();
		const authOptions = { ...overrides, signal };
		if (typeof providerOrModel === "string") return this.models.getAuth(providerOrModel, authOptions);
		const resolution = await this.models.getAuth(providerOrModel, authOptions);
		if (!resolution) return undefined;
		const configuredHeaders = resolveConfiguredModelHeaders(
			providerOrModel,
			this.config.getProvider(providerOrModel.provider),
			this.extensionProviders.get(providerOrModel.provider),
			{ ...(resolution.env ?? {}), ...(overrides.env ?? {}) },
		);
		return {
			...resolution,
			auth: {
				...resolution.auth,
				headers: mergeProviderHeaders(resolution.auth.headers, configuredHeaders),
			},
		};
	}

	private enqueueCredentialOperation<T>(providerId: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
		const previous = this.credentialOperations.get(providerId) ?? Promise.resolve();
		let markStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const operation = (async () => {
			await previous.catch(() => {});
			signal.throwIfAborted();
			markStarted?.();
			return task();
		})();
		const tail = operation.catch(() => {});
		this.credentialOperations.set(providerId, tail);
		void tail.then(() => {
			if (this.credentialOperations.get(providerId) === tail) this.credentialOperations.delete(providerId);
		});
		return raceWithAbortSignal(started, signal).then(() => operation);
	}

	/** Explicit credential changes revoke pending logical requests; OAuth refresh does not. */
	getCredentialGeneration(providerId: string): number {
		return this.credentialGenerations.get(providerId) ?? 0;
	}

	/** A resident transport must retire on rotation, including while a request is already in flight. */
	credentialSignal(providerId: string): AbortSignal {
		this.lifetime.signal.throwIfAborted();
		const signals = this.credentialSignals ??= new Map();
		let current = signals.get(providerId);
		if (!current) signals.set(providerId, current = new AbortController());
		return current.signal;
	}

	private async synchronizeCredentialState(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		signal: AbortSignal,
	): Promise<void> {
		// The credential mutation has committed, even if local synchronization fails.
		this.credentialGenerations.set(providerId, this.getCredentialGeneration(providerId) + 1);
		const previous = this.credentialSignals?.get(providerId);
		this.credentialSignals?.delete(providerId);
		previous?.abort();
		if (providerId === "openrouter") this.openRouterCatalog.clear();
		try {
			signal.throwIfAborted();
			this.recomposeProvider(providerId);
			const compositionError = this.compositionErrors.get(providerId);
			if (compositionError) throw new Error(compositionError);
			const result = await this.models.refresh({ allowNetwork: false, providers: [providerId], signal });
			this.updateModelSnapshot();
			if (result.aborted) signal.throwIfAborted();
			const refreshError = result.errors.get(providerId);
			if (refreshError) throw refreshError;
			await this.refreshProviderAvailability(providerId, signal);
		} catch (cause) {
			throw new CredentialSynchronizationError(providerId, operation, credential, { cause });
		}
	}

	setRuntimeApiKey(providerId: string, apiKey: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = this.withLifetime(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.setRuntimeApiKey(providerId, apiKey);
			await this.synchronizeCredentialState(
				providerId,
				"setRuntimeApiKey",
				{ type: "api_key", key: apiKey },
				signal,
			);
		});
	}

	removeRuntimeApiKey(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = this.withLifetime(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.removeRuntimeApiKey(providerId);
			await this.synchronizeCredentialState(providerId, "removeRuntimeApiKey", undefined, signal);
		});
	}

	listCredentials(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		return this.credentials.list(options);
	}

	getProviderAuthStatus(providerId: string): AuthStatus {
		if (this.credentials.hasRuntimeApiKey(providerId)) return { configured: true, source: "runtime" };
		if (this.snapshot.storedProviders.has(providerId)) return { configured: true, source: "stored" };
		const configured = configuredRequestAuthStatus(
			this.config.getProvider(providerId),
			this.extensionProviders.get(providerId),
		);
		if (configured) return configured;
		const check = this.snapshot.auth.get(providerId);
		return check ? { configured: true, source: "environment", label: check.source } : { configured: false };
	}

	usesBuiltinOpenAIResponses(model: Model<Api>): boolean {
		const extension = this.extensionProviders.get(model.provider);
		return model.provider === "openai" && model.api === "openai-responses" &&
			this.builtins.has(model.provider) && !this.nativeExtensionProviders.has(model.provider) &&
			!(extension?.api === model.api && extension.streamSimple);
	}

	usesBuiltinOpenAICodex(model: Model<Api>): boolean {
		const extension = this.extensionProviders.get(model.provider);
		return model.provider === "openai-codex" && model.api === "openai-codex-responses" &&
			this.builtins.has(model.provider) && !this.nativeExtensionProviders.has(model.provider) &&
			!(extension?.api === model.api && extension.streamSimple);
	}

	async prepareRequest<TOptions extends ProviderRequestOptions & ModelsRequestTransforms>(
		model: Model<Api>,
		options: TOptions | undefined,
		request?: ProviderRequestContext,
	): Promise<{
		provider: Provider;
		builtinOpenAIResponses: boolean;
		builtinOpenAICodex: boolean;
		model: Model<Api>;
		options: Omit<TOptions, "transformHeaders"> & ProviderRequestOptions;
	}> {
		const provider = this.models.getProvider(model.provider);
		if (!provider) throw new ModelsError("provider", `Unknown provider: ${model.provider}`);
		// Capture source alongside the Provider, before auth/header hooks can mutate registrations.
		const builtinOpenAIResponses = this.usesBuiltinOpenAIResponses(model);
		const builtinOpenAICodex = this.usesBuiltinOpenAICodex(model);
		request?.assertCurrent();
		const snapshot = request?.auth;
		if (snapshot && (snapshot.model.provider !== model.provider || snapshot.model.id !== model.id || snapshot.model.api !== model.api)) {
			throw new ModelsError("auth", "Request authentication snapshot does not match the model");
		}
		if (snapshot && !snapshot.apiKey && !snapshot.headers) throw new ModelsError("auth", "Captured request authentication is unavailable");
		const resolution = snapshot ? undefined : await this.getAuth(model, {
			apiKey: options?.apiKey,
			env: options?.env,
			signal: options?.signal,
		});
		if (!snapshot && !resolution) throw new ModelsError("auth", `Provider is not configured: ${model.provider}`);

		const { transformHeaders, ...rawProviderOptions } = options ?? {};
		const providerOptions = rawProviderOptions as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions;
		let headers = mergeProviderHeaders(snapshot ? snapshot.headers : resolution!.auth.headers, snapshot ? undefined : providerOptions.headers);
		if (transformHeaders) headers = await transformHeaders(headers ?? {});
		request?.assertCurrent();
		if (request) options?.signal?.throwIfAborted();
		const authEnv = snapshot ? snapshot.env : resolution!.env;
		const optionEnv = snapshot ? undefined : providerOptions.env;
		const env = authEnv || optionEnv ? { ...(authEnv ?? {}), ...(optionEnv ?? {}) } : undefined;
		return {
			provider,
			builtinOpenAIResponses,
			builtinOpenAICodex,
			model: snapshot ? snapshot.model : resolution!.auth.baseUrl ? { ...model, baseUrl: resolution!.auth.baseUrl } : model,
			options: {
				...providerOptions,
				apiKey: snapshot ? snapshot.apiKey : providerOptions.apiKey ?? resolution!.auth.apiKey,
				headers,
				env,
			} as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions,
		};
	}

	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): AssistantMessageEventStream {
		return lazyStream(model, async () => {
			const prepared = await this.prepareRequest(
				model,
				options as (StreamOptions & ModelsRequestTransforms) | undefined,
			);
			return prepared.provider.stream(
				prepared.model as Model<TApi>,
				context,
				prepared.options as ApiStreamOptions<TApi>,
			);
		});
	}

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): Promise<AssistantMessage> {
		return this.stream(model, context, options).result();
	}

	streamSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions, request?: ProviderRequestContext, dispatch?: OpenAIResponsesDispatch,
		codex?: OpenAICodexDispatch, codexGeneration = codex?.owner.generation,
		customStream?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
		resolved?: Awaited<ReturnType<ModelRuntime["prepareRequest"]>>): AssistantMessageEventStream {
		return lazyStream(model, async () => {
			const prepared = resolved
				? { ...resolved, options: { ...options, ...resolved.options, transformHeaders: undefined } }
				: await this.prepareRequest(model, options, request);
			request?.assertCurrent();
			if (request) options?.signal?.throwIfAborted();
			if (customStream) return customStream(prepared.model, context, prepared.options as SimpleStreamOptions);
			if (dispatch && prepared.builtinOpenAIResponses) {
				dispatch.assertCurrent();
				return dispatch.streamSimple(prepared.model, context, prepared.options as SimpleStreamOptions);
			}
			if (codex && prepared.builtinOpenAICodex) {
				codex.assertCurrent();
				codex.owner.resume(codexGeneration);
				return codex.owner.streamSimple(prepared.model as Model<"openai-codex-responses">, context, prepared.options as SimpleStreamOptions);
			}
			return prepared.provider.streamSimple(prepared.model, context, prepared.options as SimpleStreamOptions);
		}, request?.onStreamSettled);
	}

	completeSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage> {
		return this.streamSimple(model, context, options).result();
	}

	async fetchDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): Promise<AssistantMessage> {
		return lazyStream(model, async () => {
			const prepared = await this.prepareRequest(model, options);
			if (!prepared.provider.fetchDeferred) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
			}
			return prepared.provider.fetchDeferred(prepared.model, handle, prepared.options as DeferredFetchOptions);
		}).result();
	}

	async cancelDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredCancelOptions,
	): Promise<void> {
		const prepared = await this.prepareRequest(model, options);
		if (!prepared.provider.cancelDeferred) {
			throw new ModelsError("provider", `Provider ${model.provider} does not support deferred responses`);
		}
		await prepared.provider.cancelDeferred(prepared.model, handle, prepared.options as DeferredCancelOptions);
	}

	login(providerId: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential> {
		const signal = this.withLifetime(interaction.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			const credential = await this.models.login(providerId, type, { ...interaction, signal }, options);
			await this.synchronizeCredentialState(providerId, "login", credential, signal);
			return credential;
		});
	}

	logout(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		const signal = this.withLifetime(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			await this.models.logout(providerId, { signal });
			await this.synchronizeCredentialState(providerId, "logout", undefined, signal);
		});
	}

	async refresh(options: ModelsRefreshOptions = {}): Promise<ModelsRefreshResult> {
		const signal = this.withLifetime(options.signal);
		if (signal.aborted) return { aborted: true, errors: new Map() };
		const config = await ModelConfig.load(this.modelsPath);
		if (signal.aborted) return { aborted: true, errors: new Map() };
		this.config = config;
		this.configureRadiusProviders();
		if (options.providers) {
			for (const providerId of new Set(options.providers)) this.recomposeProvider(providerId);
		} else {
			this.rebuildProviders();
		}
		const refreshOptions = {
			...options,
			signal,
			allowNetwork: options.allowNetwork ?? this.modelNetworkEnabled,
		};
		// Published pi-ai builds before ModelsStore returned void and accepted a provider ID.
		// The fallback keeps source-mode CLI tests working without rebuilding workspace dependencies.
		const result = ((await this.models.refresh(refreshOptions)) as ModelsRefreshResult | undefined) ?? {
			aborted: signal.aborted,
			errors: new Map(),
		};
		const errors = new Map(result.errors);
		// Network-only refreshes discover new models without rechecking every account.
		// Providers with a credential-specific filter still need an explicit check.
		this.updateModelSnapshot(!options.providers && refreshOptions.allowNetwork && !signal.aborted && !result.aborted);
		if (signal.aborted) return { aborted: true, errors };
		if (options.providers) {
			await Promise.all(
				[...new Set(options.providers)].map(async (providerId) => {
					try {
						await this.refreshProviderAvailability(providerId, signal);
					} catch (error) {
						if (!signal.aborted) {
							errors.set(providerId, error instanceof Error ? error : new Error(String(error)));
						}
					}
				}),
			);
		} else if (!refreshOptions.allowNetwork) {
			try {
				await this.queueAvailabilityRefresh(signal);
			} catch {
				// Availability errors are recorded by the latest pass; refreshed models remain usable.
			}
		}
		return { aborted: result.aborted || signal.aborted, errors };
	}

	registerNativeProvider(provider: Provider): void {
		if (!provider.id.trim()) throw new Error("Provider id must not be empty.");
		this.extensionProviders.delete(provider.id);
		this.nativeExtensionProviders.set(provider.id, provider);
		this.recomposeProvider(provider.id);
		this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}

	registerProvider(providerId: string, config: ProviderConfigInput): void {
		// Validate the incoming registration on its own, like the legacy registry:
		// a broken re-registration must throw without touching the stored config.
		validateExtensionProvider(providerId, this.builtins.get(providerId), this.config.getProvider(providerId), config);
		this.nativeExtensionProviders.delete(providerId);
		// Re-registration merges defined values over the previous registration and
		// preserves undefined ones, matching the legacy ModelRegistry contract.
		const previous = this.extensionProviders.get(providerId);
		const effective: ProviderConfigInput = { ...previous };
		for (const [key, value] of Object.entries(config)) {
			if (value !== undefined) (effective as Record<string, unknown>)[key] = value;
		}
		this.extensionProviders.set(providerId, effective);
		this.recomposeProvider(providerId);
		if (
			this.snapshot.storedProviders.has(providerId) ||
			configuredRequestAuthStatus(this.config.getProvider(providerId), effective)?.configured
		) {
			const configuredProviders = new Set(this.snapshot.configuredProviders).add(providerId);
			const auth = new Map(this.snapshot.auth);
			// Provisional entry until the async refresh lands; never clobber a real check result.
			if (!auth.get(providerId)) {
				auth.set(providerId, {
					type: effective.oauth && !effective.apiKey ? "oauth" : "api_key",
					source: "configured provider",
				});
			}
			this.snapshot = {
				...this.snapshot,
				auth,
				configuredProviders,
				available: this.models.getProvider(providerId)?.filterModels
					? this.currentAvailable(this.snapshot.available)
					: this.currentAvailable(this.models.getModels(providerId), providerId),
			};
		} else this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}

	unregisterProvider(providerId: string): void {
		this.extensionProviders.delete(providerId);
		this.nativeExtensionProviders.delete(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}
}
