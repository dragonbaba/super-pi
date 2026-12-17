import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { getAgentThinkingLevels } from "../packages/ai/src/codex-modes.ts";
import { createModels } from "../packages/ai/src/models.ts";
import { InMemoryModelsStore } from "../packages/ai/src/models-store.ts";
import type { ModelsStoreEntry, RefreshModelsContext } from "../packages/ai/src/index.ts";
import { createLlamaProvider } from "../packages/coding-agent/src/extensions/llama/provider.ts";

const server = "http://fixture.invalid/path";
const reported = (...levels: unknown[]) => ({ chat_template_caps: { reasoning_effort_levels: levels } });
const loaded = (id: string) => ({ id, status: { value: "loaded" } });
const urlOf = (request: RequestInfo | URL) => new URL(request instanceof Request ? request.url : String(request));

function catalog() {
	const { provider, setCatalog } = createLlamaProvider();
	let stored: ModelsStoreEntry | undefined;
	async function refresh(options: Partial<RefreshModelsContext> = {}) {
		await provider.refreshModels!({
			stored, allowNetwork: true, signal: new AbortController().signal,
			credential: { type: "api_key", env: { LLAMA_BASE_URL: server } },
			async publish(publication) {
				if (publication.persist) stored = structuredClone(publication.persist);
				publication.update?.();
				return true;
			},
			...options,
		});
	}
	return { refresh, provider, setCatalog, saved: () => stored };
}

test("llama router offers only recognized template levels and isolates prop failures", async t => {
	const props = new Map<string, unknown>([
		["main /?#&+", reported("xhigh", "low", "medium", "low", "other", 5, null)],
		["enabled", { chat_template: "{% if enable_thinking %}", ...reported("none") }],
		["unreported", {}], ["failed", null], ["only-unknown", reported("future", "none")],
		["all", reported("none", "minimal", "low", "medium", "high", "xhigh", "max")],
		["older", { chat_template: "{{enable_thinking}}" }], ["broken", { chat_template_caps: { reasoning_effort_levels: "high" } }],
	]);
	const calls: URL[] = [];
	let pending = 0, peak = 0;
	t.mock.method(globalThis, "fetch", async (request: RequestInfo | URL) => {
		const url = urlOf(request);
		if (url.pathname === "/path/models") return Response.json({ data: Array.from(props.keys(), loaded) });
		calls.push(url);
		peak = Math.max(peak, ++pending);
		await tick();
		pending--;
		const body = props.get(url.searchParams.get("model")!);
		return body ? Response.json(body) : new Response("", { status: 502 });
	});
	const c = catalog();
	await c.refresh();
	assert.deepEqual(c.provider.getModels().map(getAgentThinkingLevels), [
		["off", "low", "medium", "xhigh"], ["off", "medium"], ["off"], ["off"], ["off"],
		["off", "minimal", "low", "medium", "high", "xhigh", "max"], ["off", "medium"], ["off"],
	]);
	assert.deepEqual(calls.map(url => url.searchParams.get("model")), [...props.keys()]);
	assert.ok(calls.every(url => url.pathname === "/path/props" && url.searchParams.get("autoload") === "false"));
	assert.ok(peak > 1 && peak < props.size);
	assert.equal(c.saved()?.models.length, props.size);
	assert.equal(JSON.stringify(c.saved()).includes("chat_template_caps"), false);
	const restored = catalog();
	await restored.refresh({ stored: c.saved(), allowNetwork: false });
	assert.deepEqual(restored.provider.getModels(), c.provider.getModels());
	assert.equal(calls.length, props.size);
});

test("cancellation during template discovery suppresses publication and further work", async t => {
	const c = catalog(), controller = new AbortController();
	let calls = 0;
	t.mock.method(globalThis, "fetch", async (request: RequestInfo | URL) => {
		if (urlOf(request).pathname.endsWith("/models")) {
			return Response.json({ data: Array.from({ length: 20 }, (_, i) => loaded(String(i))) });
		}
		calls++;
		controller.abort();
		return Response.json(reported("high"));
	});
	await c.refresh({ signal: controller.signal });
	assert.equal(calls, 1);
	assert.equal(c.saved(), undefined);
	assert.deepEqual(c.provider.getModels(), []);
});

test("a superseded router refresh cannot publish late levels into the new catalog or store", async t => {
	const { provider } = createLlamaProvider();
	const modelsStore = new InMemoryModelsStore();
	const registry = createModels({ modelsStore, authContext: {
		env: async name => name === "LLAMA_BASE_URL" ? server : undefined, fileExists: async () => false,
	} });
	registry.setProvider(provider);
	let release!: () => void, started!: () => void;
	const blocked = new Promise<void>(resolve => { release = resolve; });
	const pending = new Promise<void>(resolve => { started = resolve; });
	let probes = 0;
	t.mock.method(globalThis, "fetch", async (request: RequestInfo | URL) => {
		if (urlOf(request).pathname.endsWith("/models")) return Response.json({ data: [loaded("same")] });
		if (++probes === 1) {
			started();
			await blocked;
			return Response.json(reported("high"));
		}
		return Response.json(reported("low"));
	});
	const first = registry.refresh();
	try {
		await Promise.race([pending, first]);
		assert.equal(probes, 1);
		const second = await registry.refresh();
		assert.equal(second.errors.size, 0);
	} finally { release(); }
	await first;
	await tick();
	assert.deepEqual(registry.getModels().map(getAgentThinkingLevels), [["off", "low"]]);
	assert.deepEqual((await modelsStore.read(provider.id))?.models.map(getAgentThinkingLevels), [["off", "low"]]);
});
