import {
	MODELS_STORE_PROFILE_REVISION,
	type Api,
	type ApiKeyCredential,
	type AuthContext,
	type AuthResult,
	type Model,
	type Provider,
	type ProviderStreamOptions,
	type RefreshModelsContext,
	type ThinkingLevelMap,
} from "@super-pi/ai";
import { stream, streamSimple } from "@super-pi/ai/compat";
import { LlamaClient, type LlamaModelInfo, type LlamaServerProps, llamaInferenceUrl, normalizeLlamaServerUrl } from "./client.ts";
import { llamaDraftOwners } from "./drafts.ts";

export const LLAMA_PROVIDER_ID = "llama.cpp";
export const DEFAULT_LLAMA_SERVER_URL = "http://127.0.0.1:8080";
function credentialServerUrl(credential: ApiKeyCredential | undefined): string | undefined {
	const value = credential?.env?.LLAMA_BASE_URL;
	return typeof value === "string" && value.trim() ? normalizeLlamaServerUrl(value) : undefined;
}

async function resolveServerUrl(
	ctx: AuthContext,
	credential: ApiKeyCredential | undefined,
): Promise<string | undefined> {
	const configured = credentialServerUrl(credential) ?? (await ctx.env("LLAMA_BASE_URL"))?.trim();
	return configured ? normalizeLlamaServerUrl(configured) : undefined;
}

function modelIsSelectable(model: LlamaModelInfo, routerAutoload: boolean): boolean {
	if (model.status.value === "loaded" || model.status.value === "sleeping") return true;
	return routerAutoload && model.status.value === "unloaded" && !model.status.failed && model.source === "preset";
}

async function routerAutoloadEnabled(
	client: LlamaClient,
	catalog: readonly LlamaModelInfo[],
	signal: AbortSignal,
): Promise<boolean> {
	let hasUnloadedPreset = false;
	for (const model of catalog) {
		if (model.status.value !== "unloaded" || model.source !== "preset") continue;
		hasUnloadedPreset = true;
		break;
	}
	if (!hasUnloadedPreset) return false;
	try {
		return (await client.props({ signal })).models_autoload === true;
	} catch {
		return false;
	}
}

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const PROPS_CONCURRENCY = 4;

function applyThinking(model: Model<"openai-completions">, props: LlamaServerProps): void {
	const levels = props.chat_template_caps?.reasoning_effort_levels;
	const compat = model.compat!;
	if (levels?.length) {
		const map: ThinkingLevelMap = {};
		for (const level of EFFORTS) {
			const present = levels.includes(level);
			map[level] = present ? level : null;
			if (present) model.reasoning = true;
		}
		if (model.reasoning) {
			if (levels.includes("none")) map.off = "none";
			model.thinkingLevelMap = map;
			// A top-level effort alone cannot enable a preset whose default is off.
			compat.thinkingFormat = "chat-template";
			compat.chatTemplateKwargs = {
				enable_thinking: { $var: "thinking.enabled" },
				reasoning_effort: { $var: "thinking.effort" },
			};
			return;
		}
	}
	if (props.chat_template?.includes("enable_thinking")) {
		model.reasoning = true;
		model.thinkingLevelMap = { off: "off", minimal: null, low: null, medium: "medium", high: null, xhigh: null, max: null };
		compat.thinkingFormat = "qwen-chat-template";
	}
}

/** Only mutate unpublished catalog entries. Keep concurrent requests bounded even for large routers. */
async function discoverThinking(
	client: LlamaClient, catalog: readonly LlamaModelInfo[], selected: Model<"openai-completions">[], signal: AbortSignal,
): Promise<void> {
	const loaded = new Set<string>();
	for (const entry of catalog) if (entry.status.value === "loaded") loaded.add(entry.id);
	let cursor = 0;
	async function probe(): Promise<void> {
		while (!signal.aborted && cursor < selected.length) {
			const model = selected[cursor++];
			if (!loaded.has(model.id)) continue;
			let props: LlamaServerProps;
			try {
				props = await client.props({ model: model.id, signal });
			} catch {
				// Optional metadata from one model must not hide the rest of the router.
				continue;
			}
			if (!signal.aborted) applyThinking(model, props);
		}
	}
	const workers: Promise<void>[] = [];
	for (let i = 0; i < Math.min(loaded.size, PROPS_CONCURRENCY); i++) workers.push(probe());
	await Promise.all(workers);
}

function toPiModel(model: LlamaModelInfo, serverUrl: string): Model<"openai-completions"> {
	const reportedContextWindow = model.meta?.n_ctx ?? model.meta?.n_ctx_train;
	const contextWindow = reportedContextWindow && reportedContextWindow > 0 ? reportedContextWindow : 128000;
	return {
		id: model.id,
		name: model.id,
		api: "openai-completions",
		provider: LLAMA_PROVIDER_ID,
		baseUrl: llamaInferenceUrl(serverUrl),
		reasoning: false,
		input: model.architecture?.input_modalities?.includes("image") ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: contextWindow,
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			supportsUsageInStreaming: true,
			supportsStrictMode: false,
			maxTokensField: "max_tokens",
		},
	};
}

function selectLlamaModels(
	catalog: readonly LlamaModelInfo[],
	serverUrl: string,
	routerAutoload: boolean,
): Model<"openai-completions">[] {
	const selected: Model<"openai-completions">[] = [];
	const drafts = llamaDraftOwners(catalog);
	for (const model of catalog) {
		if (!modelIsSelectable(model, routerAutoload)) continue;
		const entry = toPiModel(model, serverUrl);
		const owners = drafts.get(model.id);
		if (owners) entry.draftFor = owners;
		selected.push(entry);
	}
	return selected;
}

export interface LlamaProviderController {
	provider: Provider<"openai-completions">;
	setCatalog(models: readonly LlamaModelInfo[], serverUrl: string, options?: { routerAutoload?: boolean }): void;
}

export function createLlamaProvider(): LlamaProviderController {
	let models: readonly Model<"openai-completions">[] = [];

	const setCatalog = (
		catalog: readonly LlamaModelInfo[],
		serverUrl: string,
		options: { routerAutoload?: boolean } = {},
	): void => {
		models = selectLlamaModels(catalog, serverUrl, options.routerAutoload === true);
	};

	const provider: Provider<"openai-completions"> = {
		id: LLAMA_PROVIDER_ID,
		name: "llama.cpp",
		baseUrl: llamaInferenceUrl(DEFAULT_LLAMA_SERVER_URL),
		auth: {
			apiKey: {
				name: "llama.cpp server",
				login: async (interaction): Promise<ApiKeyCredential> => {
					const enteredUrl = await interaction.prompt({
						type: "text",
						message: "llama.cpp server URL",
						placeholder: process.env.LLAMA_BASE_URL ?? DEFAULT_LLAMA_SERVER_URL,
					});
					const serverUrl = normalizeLlamaServerUrl(
						enteredUrl.trim() || process.env.LLAMA_BASE_URL || DEFAULT_LLAMA_SERVER_URL,
					);
					const apiKey = (
						await interaction.prompt({
							type: "secret",
							message: "API key (optional)",
						})
					).trim();
					await new LlamaClient(serverUrl, apiKey || undefined).list({ signal: interaction.signal });
					return {
						type: "api_key",
						key: apiKey || undefined,
						env: { LLAMA_BASE_URL: serverUrl },
					};
				},
				check: async ({ ctx, credential }) => {
					const serverUrl = await resolveServerUrl(ctx, credential);
					return serverUrl
						? { type: "api_key", source: credential ? "stored credential" : "LLAMA_BASE_URL" }
						: undefined;
				},
				resolve: async ({ ctx, credential }): Promise<AuthResult | undefined> => {
					const serverUrl = await resolveServerUrl(ctx, credential);
					if (!serverUrl) return undefined;
					const apiKey = credential?.key ?? (await ctx.env("LLAMA_API_KEY")) ?? "local";
					return {
						auth: { apiKey, baseUrl: llamaInferenceUrl(serverUrl) },
						env: { ...credential?.env, LLAMA_BASE_URL: serverUrl },
						source: credential ? "stored credential" : "LLAMA_BASE_URL",
					};
				},
			},
		},
		getModels: () => models,
		refreshModels: async (context: RefreshModelsContext): Promise<void> => {
			if (context.stored) {
				const restored: Model<"openai-completions">[] = [];
				for (const model of context.stored.models) {
					if (model.provider === LLAMA_PROVIDER_ID && model.api === "openai-completions") {
						restored.push(model as Model<"openai-completions">);
					}
				}
				if (
					!(await context.publish({
						persist:
							context.stored.profileRevision === MODELS_STORE_PROFILE_REVISION
								? undefined
								: context.stored,
						migrateLegacyProfile:
							context.stored.profileRevision !== MODELS_STORE_PROFILE_REVISION,
						update: () => {
							models = restored;
						},
					}))
				) {
					return;
				}
			}

			if (!context.allowNetwork || context.signal.aborted || context.credential?.type !== "api_key") return;
			const serverUrl = credentialServerUrl(context.credential);
			if (!serverUrl) return;
			const client = new LlamaClient(serverUrl, context.credential.key);
			const catalog = await client.list({ signal: context.signal });
			if (context.signal.aborted) return;
			const routerAutoload = await routerAutoloadEnabled(client, catalog, context.signal);
			if (context.signal.aborted) return;
			const refreshed = selectLlamaModels(catalog, serverUrl, routerAutoload);
			await discoverThinking(client, catalog, refreshed, context.signal);
			if (context.signal.aborted) return;
			await context.publish({
				persist: {
					models: refreshed,
					checkedAt: Date.now(),
				},
				update: () => {
					models = refreshed;
				},
			});
		},
		stream: (model, context, options) => stream(model, context, options as ProviderStreamOptions | undefined),
		streamSimple: (model, context, options) => streamSimple(model, context, options),
	};

	return { provider, setCatalog };
}
