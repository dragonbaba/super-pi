import type { ClassifierApi, ClassifierFunction, ClassifierModel, ClassifierResult, ClassifierContext, ClassifierOptions } from "./types.ts";

export interface ClassifierApiProvider {
	api: ClassifierApi;
	classify: ClassifierFunction;
}

const providers = new Map<string, ClassifierApiProvider>();

export function registerClassifierApiProvider(provider: ClassifierApiProvider): void {
	const { api, classify } = provider;
	providers.set(api, { api, classify(model, context, options) {
		if (model.api !== api) throw new Error("Mismatched classifier API: " + model.api);
		return classify(model, context, options);
	} });
}

export function getClassifierApiProvider(api: string): ClassifierApiProvider | undefined {
	return providers.get(api);
}

registerClassifierApiProvider({ api: "typesafe-system-one", classify: async (model, context, options) =>
	(await import("./api/typesafe-system-one.ts")).classify(model, context, options) });
registerClassifierApiProvider({ api: "cloudflare-workers-ai-system-one", classify: async (model, context, options) =>
	(await import("./api/cloudflare-workers-ai-system-one.ts")).classify(model, context, options) });
registerClassifierApiProvider({ api: "openai-decisions", classify: async (model, context, options) =>
	(await import("./api/openai-decisions.ts")).classify(model, context, options) });
registerClassifierApiProvider({ api: "llama-cpp-classify", classify: async (model, context, options) =>
	(await import("./api/llama-cpp-classify.ts")).classify(model, context, options) });

export async function classify(model: ClassifierModel, context: ClassifierContext, options?: ClassifierOptions): Promise<ClassifierResult> {
	const implementation = getClassifierApiProvider(model.api);
	if (!implementation) throw new Error("No classifier implementation for API: " + model.api);
	options?.signal?.throwIfAborted();
	validateClassifierInput(model, context);
	if (model.api === "cloudflare-workers-ai-system-one" && model.baseUrl.includes("{CLOUDFLARE_ACCOUNT_ID}")) {
		const account = options?.env?.CLOUDFLARE_ACCOUNT_ID;
		if (!account) throw new Error("Cloudflare Workers AI requires CLOUDFLARE_ACCOUNT_ID");
		model = { ...model, baseUrl: model.baseUrl.replaceAll("{CLOUDFLARE_ACCOUNT_ID}", encodeURIComponent(account)) };
	}
	return implementation.classify(model, context, options);
}

export function validateClassifierInput(model: ClassifierModel, context: ClassifierContext): void {
	if (context.images?.length) {
		if (!model.input.includes("image")) throw new Error("Classifier does not accept images");
		const limit = model.inputLimits?.images?.maxPerRequest;
		if (limit !== undefined && context.images.length > limit) throw new Error("Classifier accepts at most " + limit + " images");
	}
}
