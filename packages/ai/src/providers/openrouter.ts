import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth, lazyOAuth } from "../auth/helpers.ts";
import { loadOpenRouterOAuth } from "../auth/oauth/load.ts";
import { createProvider, type Provider } from "../models.ts";
import type { Model } from "../types.ts";
import { openrouterImagesProvider } from "./openrouter-images.ts";
import { OPENROUTER_BASE_URL } from "./openrouter-user-models.ts";
export { personalizeOpenRouterCatalog } from "./openrouter-user-models.ts";
import { OPENROUTER_MODELS } from "./openrouter.models.ts";

const UNKNOWN_COST_ROUTER_IDS = new Set([
	"auto",
	"openrouter/auto",
	"openrouter/auto-beta",
	"openrouter/fusion",
]);

function profileOpenRouterModel(model: Model<"openai-completions">): Model<"openai-completions"> {
	// OpenRouter uses negative prompt/completion rates when routing determines the price.
	return UNKNOWN_COST_ROUTER_IDS.has(model.id) || model.cost.input < 0 || model.cost.output < 0
		? {
				...model,
				costKnown: false,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			}
		: model;
}

export function openrouterProvider(): Provider<"openai-completions"> {
	const provider = createProvider({
		id: "openrouter",
		name: "OpenRouter",
		baseUrl: OPENROUTER_BASE_URL,
		auth: {
			apiKey: envApiKeyAuth("OpenRouter API key", ["OPENROUTER_API_KEY"]),
			oauth: lazyOAuth({
				name: "OpenRouter OAuth",
				loginLabel: "Sign in with OpenRouter",
				load: loadOpenRouterOAuth,
			}),
		},
		models: Object.values(OPENROUTER_MODELS),
		profileModel: profileOpenRouterModel,
		api: openAICompletionsApi(),
	});
	const images = openrouterImagesProvider();
	return { ...provider, imageApis: ["openrouter-images"], getImageModels: () => images.getModels(), generateImages: images.generateImages };
}
