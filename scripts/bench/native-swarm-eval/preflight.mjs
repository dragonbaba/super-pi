// Metadata only. Does not submit prompts, materialize credentials or update a user pool.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getSupportedThinkingLevels } from "@super-pi/ai";
import { ModelRuntime } from "../../../packages/coding-agent/src/core/model-runtime.ts";
import { bindPool, modelIdentity } from "../../../packages/coding-agent/src/core/swarm/pool.ts";
import { supportsWorkerApi } from "../../../packages/coding-agent/src/core/swarm/protocol.ts";
import { digest } from "./trees.mjs";

const source = readFileSync(new URL("pilot.json", import.meta.url));
const pilot = JSON.parse(source);
const { partner, perSample } = pilot;
const rates = partner.usdPerMillion;
const ceiling = partner.requests * (perSample.inputTokensPerRequest * Math.max(rates.input, rates.cacheRead, rates.cacheWrite)
	+ partner.maxTokens * rates.output) / 1_000_000;
assert.ok(ceiling <= partner.estimatedUsd && partner.estimatedUsd <= 2, "partner reservation exceeds pilot limit");
const registry = await ModelRuntime.create({ allowModelNetwork: false });
const available = registry.getAvailableSnapshot();
const choices = [];
for (const role of ["coordinator", "partner"]) {
	const route = pilot[role];
	const matches = available.filter(m => m.provider === route.provider && m.id === route.id && m.api === route.api);
	assert.equal(matches.length, 1, role + " unavailable or ambiguous");
	const [model] = matches;
	assert.equal(new URL(model.baseUrl).origin, role === "coordinator" ? "https://chatgpt.com" : "https://api.deepseek.com");
	assert.ok(!model.headers);
	assert.ok(registry.hasConfiguredAuth(model.provider) && supportsWorkerApi(model.api));
	assert.ok(!registry.getRegisteredNativeProvider(model.provider) && !registry.getRegisteredProviderConfig(model.provider)?.streamSimple);
	assert.ok(getSupportedThinkingLevels(model).includes(route.thinking));
	assert.equal(model.costKnown, true);
	for (const [key, rate] of Object.entries(route.usdPerMillion)) assert.equal(model.cost[key], rate, role + " rate changed");
	for (const tier of model.cost.tiers ?? []) assert.ok(tier.inputTokensAbove > pilot.perSample.inputTokensPerRequest);
	choices.push({ id: role, identity: modelIdentity(model), allowedThinking: [route.thinking], allowedUses: ["observer"], maxConcurrent: 2 });
}
// Explicit routes only. Do not use the implicit primary-model fallback.
const primary = available.find(m => modelIdentity(m) === choices[0].identity);
const pool = bindPool(primary, available, choices, 2);
assert.equal(pool.length, 2);
console.log(JSON.stringify({ pilot: digest(source), routes: pool.map(r => [r.model.id, r.allowedThinking[0]]), partnerCeilingUsd: ceiling, requests: 0 }));
