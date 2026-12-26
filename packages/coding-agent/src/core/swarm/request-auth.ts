import type { Api, Model } from "@super-pi/ai";
import { resolveAzureBaseUrl, resolveDeploymentName } from "@super-pi/ai/api/azure-openai-config";
import { resolveCloudflareModel } from "@super-pi/ai/providers/cloudflare-stream";
import { mergeProviderAttributionHeaders } from "../provider-attribution.ts";
import type { SwarmOptions } from "./host.ts";
import type { WorkerAuth } from "./protocol.ts";

/** Workers call one adapter directly. Project provider-specific routing here, without sharing ambient env or hooks. */
export async function prepareWorkerAuth(
	host: Pick<SwarmOptions, "runtime" | "settings" | "extensions">,
	model: Model<Api>, workerId: string, signal: AbortSignal, assertCurrent: () => void,
): Promise<WorkerAuth> {
	const { runtime } = host;
	const { provider } = model;
	const runner = host.extensions();
	function check() {
		signal.throwIfAborted();
		assertCurrent();
		if (host.extensions() !== runner) throw Error("Swarm extensions changed");
		if (runtime.getRegisteredNativeProvider?.(provider) || runtime.getRegisteredProviderConfig?.(provider)?.streamSimple)
			throw Error("Custom provider transports cannot be delegated");
	}
	check();
	const result = await runtime.getAuth(model, { signal });
	check();
	const auth = result?.auth;
	if (!auth || (!auth.apiKey && !auth.headers))
		throw Error("Swarm request needs a matching authorized endpoint");

	const grant: WorkerAuth = { apiKey: auth.apiKey };
	if (auth.baseUrl && auth.baseUrl !== model.baseUrl) {
		if (provider !== "github-copilot" || !auth.apiKey ||
			!(await runtime.matchesCopilotEndpoint(model, auth.baseUrl, auth.apiKey, signal)))
			throw Error("Swarm request needs a matching authorized endpoint");
		check();
		grant.baseUrl = auth.baseUrl;
	}
	if (provider === "cloudflare-workers-ai" || provider === "cloudflare-ai-gateway") {
		const { baseUrl } = resolveCloudflareModel(model, result.env);
		if (baseUrl.includes("{CLOUDFLARE_") || new URL(baseUrl).origin !== new URL(model.baseUrl).origin)
			throw Error("Swarm needs a resolved Cloudflare endpoint");
		if (baseUrl !== model.baseUrl) grant.baseUrl = baseUrl;
	} else if (provider === "azure-openai-responses" && model.api === "openai-completions") {
		const options = { env: result.env };
		const baseUrl = resolveAzureBaseUrl(model, options);
		// Catalog Azure routes have an empty URL. An explicitly bound endpoint must stay pinned.
		if (model.baseUrl && baseUrl !== resolveAzureBaseUrl(model, { azureBaseUrl: model.baseUrl }))
			throw Error("Swarm request needs a matching authorized endpoint");
		if (baseUrl !== model.baseUrl) grant.baseUrl = baseUrl;
		grant.azureDeploymentName = resolveDeploymentName(model, options);
	}

	const headers = mergeProviderAttributionHeaders(model, host.settings, workerId, auth.headers);
	if (runner.hasHandlers("before_provider_headers")) {
		grant.headers = await runner.emitBeforeProviderHeaders(headers ?? {}, {
			purpose: "swarm", model, signal, assertCurrent: check,
		});
		check();
	} else grant.headers = headers;
	return grant;
}
