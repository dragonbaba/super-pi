import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { getAgentThinkingLevels } from "../packages/ai/src/codex-modes.ts";
import { createModels } from "../packages/ai/src/models.ts";
import { InMemoryModelsStore } from "../packages/ai/src/models-store.ts";
import type { ModelsStoreEntry, RefreshModelsContext, ThinkingLevel } from "../packages/ai/src/index.ts";
import { llamaContextWindow } from "../packages/coding-agent/src/extensions/llama/client.ts";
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

test("sleeping, unloaded and reloaded presets preserve only matching router metadata", async t => {
	let status = "sleeping", args = ["--hf-repo-draft", "vendor/small"];
	let props: unknown = reported("low", "xhigh"), probes = 0;
	const draft = { ...loaded("vendor/small:q4"), source: "hf-cache" };
	const entries = () => [draft, { id: "main", source: "preset", status: { value: status, args },
		...(status === "unloaded" ? { context_length: 32768 } : { meta: { n_ctx: 8192 } }) }];
	t.mock.method(globalThis, "fetch", async (request: RequestInfo | URL) => {
		const url = urlOf(request);
		if (url.pathname.endsWith("/models")) return Response.json({ data: entries() });
		const id = url.searchParams.get("model");
		if (id === null) return Response.json({ models_autoload: true });
		if (id !== "main") return Response.json({});
		probes++;
		assert.equal(url.searchParams.get("autoload"), "false");
		return props === null ? new Response("", { status: 503 }) : Response.json(props);
	});
	const c = catalog();
	const check = (levels: string[], context: number) => {
		const [small, main] = c.provider.getModels();
		assert.deepEqual(small.draftFor, ["main"]);
		assert.deepEqual(getAgentThinkingLevels(small), ["off"]);
		assert.deepEqual(getAgentThinkingLevels(main), levels);
		assert.equal(main.contextWindow, context);
		assert.equal(main.maxTokens, context);
	};
	await c.refresh();
	check(["off", "low", "xhigh"], 8192);
	props = null;
	await c.refresh();
	check(["off", "low", "xhigh"], 8192);
	status = "unloaded";
	await c.refresh();
	assert.equal(probes, 2);
	check(["off", "low", "xhigh"], 8192);
	args = [...args, "-c", "4096"];
	await c.refresh();
	check(["off", "low", "xhigh"], 4096);
	const foreign = { type: "api_key" as const, env: { LLAMA_BASE_URL: server + "-other" } };
	const other = catalog();
	await other.refresh({ stored: c.saved(), credential: foreign, allowNetwork: false });
	assert.deepEqual(other.provider.getModels(), []);
	args = args.slice(0, 2);
	await other.refresh({ stored: c.saved(), credential: foreign });
	const different = other.provider.getModels()[1];
	assert.deepEqual(getAgentThinkingLevels(different), ["off"]);
	assert.equal(different.contextWindow, 32768);
	assert.equal(probes, 2);
	status = "loaded";
	props = {};
	await c.refresh();
	check(["off"], 8192);
	assert.equal(probes, 3);
});

test("llama simple stream serializes the template contract before and after unload", async t => {
	let active = true;
	const responses = [reported("low", "xhigh"), reported("none", "medium"), { chat_template: "{{ enable_thinking }}" }, {}];
	t.mock.method(globalThis, "fetch", async (request: RequestInfo | URL) => {
		const url = urlOf(request);
		if (url.pathname.endsWith("/models")) return Response.json({ data: responses.map((_, i) => ({
			id: String(i), source: "preset", status: { value: active ? "loaded" : "unloaded" },
		})) });
		const id = url.searchParams.get("model");
		return Response.json(id === null ? { models_autoload: true } : responses[Number(id)]);
	});
	const c = catalog();
	async function wire(i: number, reasoning?: ThinkingLevel) {
		let sent: Record<string, unknown> | undefined;
		const result = await c.provider.streamSimple(c.provider.getModels()[i], {
			messages: [{ role: "user", content: "hello", timestamp: 0 }],
		}, {
			apiKey: "local", reasoning, maxTokens: 8,
			fetch: async (_url, init) => {
				sent = JSON.parse(String(init?.body));
				return new Response('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "content-type": "text/event-stream" } });
			},
		}).result();
		assert.equal(result.stopReason, "stop", result.errorMessage);
		assert.ok(sent);
		assert.equal(sent.reasoning_effort, undefined);
		assert.equal(sent.enable_thinking, undefined);
		return sent.chat_template_kwargs;
	}
	for (const loaded of [true, false]) {
		active = loaded;
		await c.refresh();
		assert.deepEqual(await wire(0, "xhigh"), { enable_thinking: true, reasoning_effort: "xhigh" });
		assert.deepEqual(await wire(0, "minimal"), { enable_thinking: true, reasoning_effort: "low" });
		assert.deepEqual(await wire(0), { enable_thinking: false });
		assert.deepEqual(await wire(1), { enable_thinking: false, reasoning_effort: "none" });
		assert.deepEqual(await wire(2, "medium"), { enable_thinking: true, preserve_thinking: true });
		assert.equal(await wire(3), undefined);
	}
});

test("router context precedence rejects invalid sizes and replaces legacy placeholder windows", () => {
	const preset = { id: "a", status: { value: "unloaded" as const, args: ["--ctx-size", "-1", "-ctx", "2048"] } };
	assert.equal(llamaContextWindow({ ...preset, meta: { n_ctx: 4096 } }, 1024), 4096);
	assert.equal(llamaContextWindow(preset, 1024), 2048);
	preset.status.args = ["--ctx-size", "0.5"];
	assert.equal(llamaContextWindow({ ...preset, context_length: 8192 }, 128000), 8192);
	assert.equal(llamaContextWindow({ ...preset, meta: { n_ctx_train: 65536 } }, 1024), 1024);
	assert.equal(llamaContextWindow({ ...preset, context_length: Infinity }), undefined);
});
