// Offline one-shot C only. Explicit local extension, no credentials or network.
import { stream } from "../../../packages/ai/dist/api/openai-completions.js";
import { answer, model } from "./workload.mjs";
export default function cliFixture(pi) {
	pi.registerProvider("swarm-fixture", {
		baseUrl: model.baseUrl, api: model.api, apiKey: "offline", models: [model],
		streamSimple(_chosen, context, options) {
			return stream(model, context, { signal: options?.signal, apiKey: "offline", fetch: async () => answer(), maxRetries: 0 });
		},
	});
}
