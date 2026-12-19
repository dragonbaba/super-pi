import type { OwnedProviderStreams } from "../types.ts";
import { lazyApi } from "./lazy.ts";

/** Bundled transports share the adapter without loading the OpenAI SDK at startup. */
export function loadOpenAIResponsesProtocol() {
	return import("./openai-responses.ts");
}

export const openAIResponsesApi = (): OwnedProviderStreams =>
	lazyApi(() => import("./openai-responses.ts"), "mutation-with-generation");
