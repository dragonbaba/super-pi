// Provider API retirements confirmed in official notices. These IDs can still
// appear in cached catalogs or continue to route to a replacement model.
const retiredXiaomi = new Set([
	"mimo-v2-pro", "mimo-v2-omni", "mimo-v2-flash", "mimo-v2.5", "mimo-v2.5-pro", "mimo-v2.5-pro-ultraspeed",
]);
const retiredWorkers = new Set([
	"@cf/deepseek-ai/deepseek-r1-distill-qwen-32b", "@cf/deepseek-ai/deepseek-v4-flash-0731",
	"@cf/deepseek-ai/deepseek-v4-pro-0813", "@cf/nvidia/nemotron-3-120b-a12b",
	"@cf/moonshotai/kimi-k2.6", "@cf/moonshotai/kimi-k2.7-code", "@cf/qwen/qwq-32b",
	"@cf/qwen/qwen3-30b-a3b-fp8", "@cf/zai-org/glm-5.2", "@cf/zai-org/glm-5.3-flash",
	"@cf/meta-llama/llama-2-7b-chat-hf-lora", "@cf/meta-llama/llama-3.1-8b-instruct-fp8",
	"@cf/meta-llama/llama-3.2-1b-instruct", "@cf/meta-llama/llama-3.2-3b-instruct",
	"@cf/google/gemma-2b-it-lora", "@cf/google/gemma-7b-it-lora",
]);
const retired = new Map<string, ReadonlySet<string>>([
	["anthropic", new Set(["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"])],
	["cloudflare-workers-ai", retiredWorkers],
	["google", new Set(["gemini-2.5-computer-use-preview-10-2025", "gemini-2.5-flash", "gemini-2.5-pro"])],
	["groq", new Set(["llama-3.1-8b-instant", "llama-3.3-70b-versatile", "qwen/qwen3.6-27b"])],
	["mistral", new Set([
		"devstral-2512", "devstral-latest", "devstral-medium-latest", "glm-5-2", "zai-glm-5-2",
		"magistral-medium-latest", "magistral-small", "mistral-medium-2505", "mistral-medium-2508",
	])],
	["xiaomi", retiredXiaomi],
	["xiaomi-token-plan-ams", retiredXiaomi],
	["xiaomi-token-plan-cn", retiredXiaomi],
	["xiaomi-token-plan-sgp", retiredXiaomi],
]);

export function isRetiredCatalogModel(provider: string, id: string): boolean {
	if (provider === "cloudflare-ai-gateway" && id.startsWith("workers-ai/")) {
		return retiredWorkers.has(id.slice("workers-ai/".length));
	}
	return retired.get(provider)?.has(id) ?? false;
}

// These upstream feeds describe the whole supported chat offering. Other
// providers may expose only a subset or depend on region, deployment or plan.
const completeCatalogProviders = new Set([
	"anthropic", "deepseek", "groq", "opencode", "opencode-go",
	"xiaomi",
]);

export function replacesBundledCatalog(provider: string): boolean {
	return completeCatalogProviders.has(provider);
}
