import type { ClassifierModel } from "../types.ts";
import { CLOUDFLARE_WORKERS_AI_REST_URL } from "../api/cloudflare.ts";
import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { createProvider, type Provider } from "../models.ts";
import { cloudflareWorkersAIAuth } from "./cloudflare-auth.ts";
import { cloudflareStreams } from "./cloudflare-stream.ts";
import { CLOUDFLARE_WORKERS_AI_MODELS } from "./cloudflare-workers-ai.models.ts";

export function cloudflareWorkersAIProvider(): Provider<"openai-completions"> {
	const provider = createProvider({
		id: "cloudflare-workers-ai",
		name: "Cloudflare Workers AI",
		auth: { apiKey: cloudflareWorkersAIAuth() },
		models: Object.values(CLOUDFLARE_WORKERS_AI_MODELS),
		api: cloudflareStreams(openAICompletionsApi()),
	});
	const clef: ClassifierModel = {
		type: "classifier", api: "cloudflare-workers-ai-system-one", provider: provider.id,
		id: "@cf/cloudflare/clef-2", name: "Clef 2", baseUrl: CLOUDFLARE_WORKERS_AI_REST_URL,
		input: ["text", "image"], contextWindow: 65536, inputLimits: { images: { maxPerRequest: 32 } },
		cost: { input: 0.24, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	return { ...provider, getClassifierModels: () => [clef] };
}
