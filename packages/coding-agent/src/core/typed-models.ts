import { mergeProviderHeaders, type ClassifierModel, type ImagesApi, type ImagesModel, type Provider, type ProviderEnv } from "@super-pi/ai";
import { classify, getApiProvider, getClassifierApiProvider, getImagesApiProvider } from "@super-pi/ai/compat";
import { validateNonChatEntry, type ModelsJsonProvider, type NonChatDefinition } from "./model-config.ts";
import type { ProviderConfigInput } from "./provider-composer.ts";
import { resolveHeadersOrThrow } from "./resolve-config-value.ts";

type Picture = ImagesModel<ImagesApi>;
type Entry = ClassifierModel | Picture;
type Kind = "chat" | "classifier" | "image";
type Layer = ModelsJsonProvider | ProviderConfigInput;

function checkApi(api: string | undefined, type: Kind): void {
	if (!api) return;
	const kind = getApiProvider(api) ? "chat" : getClassifierApiProvider(api) || api === "pi-decision" ? "classifier"
		: getImagesApiProvider(api) || api === "pi-image" ? "image" : undefined;
	if (kind && kind !== type) throw new Error(`API "${api}" requires type "${kind}", got "${type}"`);
}

function applyLayer(provider: string, layer: Layer | undefined, classifiers: Map<string, ClassifierModel>, images: Map<string, Picture>, extension: boolean): void {
	if (!layer) return;
	checkApi(layer.api, "chat");
	const nextClassifiers = extension && layer.models ? new Map<string, ClassifierModel>() : classifiers;
	const nextImages = extension && layer.models ? new Map<string, Picture>() : images;
	if (layer.baseUrl) {
		for (const [id, model] of classifiers) classifiers.set(id, { ...model, baseUrl: layer.baseUrl });
		for (const [id, model] of images) images.set(id, { ...model, baseUrl: layer.baseUrl });
	}
	for (const item of layer.models ?? []) {
		checkApi(item.api, item.type ?? "chat");
		if (item.type === undefined || item.type === "chat") continue;
		if (item.type !== "image" && item.type !== "classifier") throw new Error("Unknown model type for " + provider);
		if (extension && !validateNonChatEntry(item)) throw new Error("Invalid classifier or image definition for " + provider + "/" + item.id);
		if (item.type === "image" && item.output && !item.output.includes("image")) throw new Error("Image output must include image");
		const previous = item.type === "image" ? images.get(item.id) : classifiers.get(item.id);
		const api = item.api ?? previous?.api;
		const baseUrl = item.baseUrl ?? layer.baseUrl ?? previous?.baseUrl;
		if (!api || !baseUrl) throw new Error(`Provider ${provider}, ${item.type} ${item.id}: specify a model api and baseUrl`);
		const common = {
			id: item.id, name: item.name ?? previous?.name ?? item.id, provider, api, baseUrl,
			input: item.input ?? previous?.input ?? ["text" as const],
			headers: previous?.headers,
			inputLimits: item.inputLimits ?? previous?.inputLimits,
			cost: item.cost ?? previous?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			costKnown: item.cost ? true : previous ? previous.costKnown ?? true : false,
		};
		if (item.type === "classifier") {
			nextClassifiers.set(item.id, { ...common, type: "classifier", contextWindow: item.contextWindow,
				compat: item.compat ?? classifiers.get(item.id)?.compat });
		} else {
			nextImages.set(item.id, { ...common, type: "image", output: item.output ?? images.get(item.id)?.output ?? ["image"],
				openRouterEndpoint: item.openRouterEndpoint ?? images.get(item.id)?.openRouterEndpoint });
		}
	}
	if (nextClassifiers !== classifiers) {
		classifiers.clear();
		for (const [id, model] of nextClassifiers) classifiers.set(id, model);
		images.clear();
		for (const [id, model] of nextImages) images.set(id, model);
	}
}

function find(layer: Layer | undefined, type: NonChatDefinition["type"], id: string) {
	return layer?.models?.find(model => model.type === type && model.id === id);
}

function modelHeaders(model: Entry, config: ModelsJsonProvider | undefined, extension: ProviderConfigInput | undefined,
	env: ProviderEnv | undefined) {
	const type = model.type ?? "image";
	const override = type === "image" ? config?.imageModelOverrides?.[model.id] : config?.classifierModelOverrides?.[model.id];
	// These three configuration schemas accept only strings. Drop shadowed entries before resolving commands.
	const defined = mergeProviderHeaders(find(config, type, model.id)?.headers, find(extension, type, model.id)?.headers);
	const raw = mergeProviderHeaders(defined, override?.headers) as Record<string, string> | undefined;
	const headers = resolveHeadersOrThrow(raw, `${type} model "${model.provider}/${model.id}"`, env);
	return mergeProviderHeaders(model.headers, headers);
}

/** Built-in, config, extension replacement and overrides share an ID only within one kind. */
export function composeTypedModels(provider: string, base: Provider | undefined, config: ModelsJsonProvider | undefined, extension: ProviderConfigInput | undefined) {
	const classifiers = new Map<string, ClassifierModel>();
	const images = new Map<string, Picture>();
	for (const model of base?.getClassifierModels?.() ?? []) classifiers.set(model.id, model);
	for (const model of base?.getImageModels?.() ?? []) images.set(model.id, model);
	applyLayer(provider, config, classifiers, images, false);
	applyLayer(provider, extension, classifiers, images, true);
	for (const [id, model] of classifiers) {
		const override = config?.classifierModelOverrides?.[id];
		if (!override) continue;
		const { headers: _, cost, compat, ...fields } = override;
		classifiers.set(id, { ...model, ...fields, costKnown: cost && Object.keys(cost).length ? true : model.costKnown, cost: { ...model.cost, ...cost }, compat: { ...model.compat, ...compat } });
	}
	for (const [id, model] of images) {
		const override = config?.imageModelOverrides?.[id];
		if (!override) continue;
		const { headers: _, cost, ...fields } = override;
		if (fields.output && !fields.output.includes("image")) throw new Error("Image output must include image");
		images.set(id, { ...model, ...fields, costKnown: cost && Object.keys(cost).length ? true : model.costKnown, cost: { ...model.cost, ...cost } });
	}
	return { classifiers: [...classifiers.values()], images: [...images.values()], extension };
}

export function typedHandlers(base: Provider | undefined, config: ModelsJsonProvider | undefined,
	current: () => ReturnType<typeof composeTypedModels>): Pick<Provider, "resolveTypedHeaders" | "getClassifierModels" | "getImageModels" | "classify" | "generateImages"> {
	return {
		resolveTypedHeaders: (model, env) => modelHeaders(model, config, current().extension, env),
		getClassifierModels: () => current().classifiers,
		getImageModels: () => current().images,
		classify(model, context, options) {
			const { extension } = current();
			if (extension?.classify) return extension.classify(model, context, options);
			if (base?.classify && (base.classifierApis?.includes(model.api) ||
				base.getClassifierModels?.().some(entry => entry.api === model.api))) return base.classify(model, context, options);
			return classify(model, context, options);
		},
		generateImages(model, context, options) {
			const { extension } = current();
			if (extension?.generateImages) return extension.generateImages(model, context, options);
			if (base?.generateImages && (base.imageApis?.includes(model.api) ||
				base.getImageModels?.().some(entry => entry.api === model.api))) return base.generateImages(model, context, options);
			const api = getImagesApiProvider(model.api);
			if (!api) throw new Error("No image implementation for API: " + model.api);
			return api.generateImages(model, context, options);
		},
	};
}
