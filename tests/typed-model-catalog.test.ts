import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Provider } from "@super-pi/ai";
import { ModelRegistry } from "../packages/coding-agent/src/core/model-registry.ts";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";

async function fixture(t: TestContext, config: object) {
	const dir = mkdtempSync(join(tmpdir(), "typed-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const modelsPath = join(dir, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: config }));
	const runtime = await ModelRuntime.create({ modelsPath, authPath: join(dir, "auth.json"), refreshOnCreate: false });
	t.after(() => runtime.dispose());
	return runtime;
}

const provider = { baseUrl: "https://fixture.invalid/v1", api: "openai-completions", apiKey: "synthetic" };
const classifier = { id: "same", type: "classifier", api: "typesafe-system-one", contextWindow: 4096 };
const image = { id: "same", type: "image", api: "openrouter-images" };
const context = { state: { subject: "案内" }, questions: {
	ok: { type: "bool" as const, instructions: "valid", criteria: { true: "yes", false: "no" } },
} };

test("models.json isolates chat, classifier and image with identical IDs, headers and overrides", async t => {
	const runtime = await fixture(t, { local: { ...provider, headers: { "X-Kind": "provider", "x-special": "general" }, models: [
		{ ...classifier, headers: { "x-kind": "classifier" } },
		{ ...image, headers: { "x-kind": "image" } },
		{ type: "chat", id: "same", input: ["text", "image"], headers: { "x-kind": "chat" } },
	], modelOverrides: { same: { name: "chat" } },
	classifierModelOverrides: { same: { name: "classify", contextWindow: 8192, headers: { "x-special": "decision" } } },
	imageModelOverrides: { same: { name: "pictures", output: ["image", "text"], headers: { "x-special": "pictures" } } } } });
	assert.equal(runtime.getError(), undefined);
	const chat = runtime.getModel("local", "same")!;
	assert.deepEqual(runtime.getModels("local").map(m => m.name), ["chat"]);
	assert.equal((await runtime.getAuth(chat))?.auth.headers?.["x-kind"], "chat");
	const registry = new ModelRegistry(runtime);
	const decision = registry.getClassifierModel("local", "same")!;
	const picture = runtime.getImageModel("local", "same")!;
	assert.equal(decision.name, "classify");
	assert.equal(decision.contextWindow, 8192);
	assert.equal(picture.name, "pictures");
	assert.deepEqual(picture.output, ["image", "text"]);
	const sent: string[] = [];
	const result = await registry.classify(decision, context, { fetch: async (url, init) => {
		sent.push(String(url));
		const headers = new Headers(init?.headers);
		assert.equal(headers.get("x-kind"), "classifier");
		assert.equal(headers.get("x-special"), "decision");
		assert.equal(JSON.parse(String(init?.body)).questions.ok.type, "noul");
		return Response.json({ answers: { ok: { type: "noul", noul: 0.8 } } });
	} });
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.deepEqual(result.answers.ok, { type: "bool", probability: 0.8 });
	assert.equal(result.usage, undefined);
	const generated = await registry.generateImages(picture, { input: [{ type: "text", text: "draw" }] }, {
		fetch: async (url, init) => {
			sent.push(String(url));
			const headers = new Headers(init?.headers);
			assert.equal(headers.get("x-kind"), "image");
			assert.equal(headers.get("x-special"), "pictures");
			return Response.json({ choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,AA==" } }] } }] });
		},
	});
	assert.equal(generated.stopReason, "stop", generated.errorMessage);
	assert.equal(generated.output[0]?.type, "image");
	assert.deepEqual(sent, ["https://fixture.invalid/v1/systemone", "https://fixture.invalid/v1/chat/completions"]);
});

test("non-chat declarations never become selectable or inherit a chat API", async t => {
	const runtime = await fixture(t, { only: { ...provider, models: [classifier, image] } });
	assert.deepEqual(runtime.getModels("only"), []);
	assert.equal(runtime.getModel("only", "same"), undefined);
	for (const entry of [{ ...classifier, type: "chat" }, { ...classifier, api: "openai-completions" }, { ...image, api: "typesafe-system-one" },
		{ ...image, type: "unknown" }, { ...classifier, api: undefined }, { ...image, output: ["text"] }]) {
		const broken = await fixture(t, { bad: { ...provider, models: [entry] } });
		assert.ok(broken.getError(), JSON.stringify(entry));
		assert.deepEqual(broken.getModels("bad"), []);
	}
});

test("native typed models update through config overlays, retaining headers across redeclaration", async t => {
	const runtime = await fixture(t, {
		seed: { ...provider, models: [classifier, image] },
		native: { ...provider, models: [
			{ type: "classifier", id: "same", contextWindow: 4096, name: "custom" },
			{ type: "image", id: "same", name: "custom" },
		] },
	});
	const current = { provider: "native", headers: { "X-Required": "base" } };
	const decision = { ...runtime.getClassifierModel("seed", "same")!, ...current };
	const picture = { ...runtime.getImageModel("seed", "same")!, ...current };
	let id = "before";
	runtime.registerNativeProvider({
		...runtime.getProvider("openrouter")!, id: "native", getModels: () => [],
		getClassifierModels: () => [decision, { ...decision, id }],
		getImageModels: () => [picture, { ...picture, id }],
		async refreshModels(ctx) {
			await ctx.publish({ update() { id = "after"; } });
		},
	});
	await runtime.refresh({ providers: ["native"], allowNetwork: false });
	id = "before";
	await runtime.refresh({ providers: ["native"], allowNetwork: false });
	for (const list of [runtime.getClassifierModels("native"), runtime.getImageModels("native")]) {
		assert.deepEqual(list.map(model => model.id), ["same", "after"]);
		assert.equal(list[0]?.headers?.["X-Required"], "base");
	}
});

test("a broken response body retries once, malformed JSON and hook errors never retry", async t => {
	const runtime = await fixture(t, { local: { ...provider, models: [classifier] } });
	const model = runtime.getClassifierModel("local", "same")!;
	for (const mode of ["body", "json", "hook"]) {
		let calls = 0;
		const result = await runtime.classify(model, context, { maxRetries: 1,
			onResponse() { if (mode === "hook") throw new TypeError("hook"); },
			fetch: async () => {
				calls++;
				if (mode === "json") return new Response("{");
				if (calls === 1) return new Response(new ReadableStream({ start(ctrl) { ctrl.error(new TypeError("terminated")); } }));
				return Response.json({ answers: { ok: { type: "noul", noul: 1 } } });
			},
		});
		assert.equal(calls, mode === "body" ? 2 : 1);
		assert.equal(result.stopReason, mode === "body" ? "stop" : "error", result.errorMessage);
	}
});

test("chat overrides win before header expansion in the normal and compatibility paths", async t => {
	const runtime = await fixture(t, { custom: {
		...provider, headers: { "x-tenant": "provider" }, models: [{ id: "same", headers: { "X-Tenant": "config" } }],
		modelOverrides: { same: { headers: { "X-Tenant": "override", "X-Exact": "winner" } } },
	} });
	const model = runtime.getModel("custom", "same")!;
	runtime.registerProvider("custom", { ...provider, models: [{ ...model, headers: {
		"x-TENANT": "extension", "X-Exact": "loser", "X-Other": "untouched",
	} }] });
	const current = runtime.getModel("custom", "same")!;
	for (const headers of [(await runtime.getAuth(current))?.auth.headers, runtime.getCompatibilityRequestConfig(current).headers]) {
		assert.deepEqual(headers, { "X-Tenant": "override", "X-Exact": "winner", "X-Other": "untouched" });
	}
});

test("provider implementations handle custom models before, during and after catalog discovery", async t => {
	const runtime = await fixture(t, { native: { ...provider, models: [
		{ id: "same", api: "custom-chat" }, { ...classifier, api: "custom-classify" }, { ...image, api: "custom-image" },
	] } });
	const chat = runtime.getModel("native", "same")!;
	const decision = runtime.getClassifierModel("native", "same")!;
	const picture = runtime.getImageModel("native", "same")!;
	let listed = false;
	const calls: string[] = [];
	function called(kind: string): never { calls.push(kind); throw new Error(kind); }
	const native: Provider = {
		id: "native", name: "native", auth: runtime.getProvider("openai")!.auth,
		chatApis: [chat.api], classifierApis: [decision.api], imageApis: [picture.api],
		getModels: () => listed ? [chat] : [],
		getClassifierModels: () => listed ? [decision] : [],
		getImageModels: () => listed ? [picture] : [],
		stream: () => called("native full"), streamSimple: () => called("native simple"),
		classify: async () => called("native decision"), generateImages: async () => called("native image"),
	};
	runtime.registerNativeProvider(native);
	for (listed of [false, true, false]) {
		const composed = runtime.getProvider("native")!;
		assert.equal((await composed.stream(chat, { messages: [] }).result()).errorMessage, "native full");
		assert.equal((await composed.streamSimple(chat, { messages: [] }).result()).errorMessage, "native simple");
		await assert.rejects(composed.classify!(decision, context), /native decision/);
		await assert.rejects(composed.generateImages!(picture, { input: [] }), /native image/);
		const other: typeof chat = { ...chat, api: "unrelated-chat" };
		assert.match((await composed.stream(other, { messages: [] }).result()).errorMessage!, /No API provider/);
	}
	assert.equal(calls.length, 12);
});

test("typed headers retain case-insensitive layer order before expanding values", async t => {
	const runtime = await fixture(t, { custom: {
		...provider, models: [{ ...classifier, headers: { "X-Kind": "config" } }],
		classifierModelOverrides: { same: { headers: { "X-Kind": "override" } } },
	} });
	runtime.registerProvider("custom", { ...provider, models: [{ ...classifier, type: "classifier", headers: { "x-kind": "extension" } }] });
	await runtime.refresh({ providers: ["custom"], allowNetwork: false });
	const seen: (string | null)[] = [];
	for (const headers of [undefined, { "X-KIND": "request" }]) {
		const result = await runtime.classify(runtime.getClassifierModel("custom", "same")!, context, {
			headers, fetch: async (_, init) => {
				seen.push(new Headers(init?.headers).get("x-kind"));
				return Response.json({ answers: { ok: { type: "noul", noul: 1 } } });
			},
		});
		assert.equal(result.stopReason, "stop", result.errorMessage);
	}
	assert.deepEqual(seen, ["override", "request"]);
});

test("typed overrides supply prices even when the original definition was unpriced", async t => {
	const runtime = await fixture(t, { custom: { ...provider, models: [classifier, image],
		classifierModelOverrides: { same: { cost: { input: 2 } } },
		imageModelOverrides: { same: { cost: { output: 0 } } },
	} });
	const result = await runtime.classify(runtime.getClassifierModel("custom", "same")!, context, {
		fetch: async () => Response.json({ usage: { input_tokens: 1000 }, answers: { ok: { type: "noul", noul: 1 } } }),
	});
	assert.equal(result.usage?.cost.input, 0.002);
	assert.equal(runtime.getImageModel("custom", "same")!.costKnown, true);
});

test("transport failures can retry but caller cancellation never retries", async t => {
	const runtime = await fixture(t, { local: { ...provider, models: [classifier] } });
	const model = runtime.getClassifierModel("local", "same")!;
	let attempts = 0;
	const result = await runtime.classify(model, context, { maxRetries: 2, fetch: async () => {
		if (++attempts === 1) throw new TypeError("fetch failed");
		if (attempts === 2) throw new DOMException("time", "TimeoutError");
		return Response.json({ answers: { ok: { type: "noul", noul: 1 } } });
	} });
	assert.equal(attempts, 3);
	assert.equal(result.stopReason, "stop");
	const controller = new AbortController();
	const cancelled = await runtime.classify(model, context, { signal: controller.signal, maxRetries: 2, fetch: async () => {
		attempts++;
		controller.abort();
		throw new TypeError("fetch failed");
	} });
	assert.equal(attempts, 4);
	assert.equal(cancelled.stopReason, "aborted");
});

test("Clef 2 sends the Workers AI REST envelope, enforces limits before fetch and meters each attempt", async t => {
	const runtime = await fixture(t, {});
	const id = "@cf/cloudflare/clef-2";
	const model = runtime.getClassifierModel("cloudflare-workers-ai", id)!;
	assert.equal(model.contextWindow, 65536);
	assert.equal(runtime.getModel(model.provider, id), undefined);
	assert.ok(runtime.getImageModels("openrouter").length);
	const images = Array.from({ length: 32 }, () => ({ type: "image" as const, mimeType: "image/png", data: "AA==" }));
	const bytes: number[] = [];
	const statuses: number[] = [];
	let attempts = 0;
	const result = await runtime.classify({ ...model, baseUrl: "https://ignored.invalid" }, { ...context, images }, {
		apiKey: "synthetic", env: { CLOUDFLARE_ACCOUNT_ID: "account" },
		onRequestBodyBytes(size) { bytes.push(size); },
		onResponse(response) { statuses.push(response.status); },
		maxRetries: 1,
		fetch: async (url, init) => {
			attempts++;
			assert.equal(String(url), "https://api.cloudflare.com/client/v4/accounts/account/ai/run");
			assert.equal(new Headers(init?.headers).get("authorization"), "Bearer synthetic");
			const body = JSON.parse(String(init?.body));
			assert.equal(bytes.at(-1), Buffer.byteLength(String(init?.body)));
			assert.equal(body.model, id);
			assert.equal(body.input.questions.ok.type, "noul");
			assert.equal(body.input.images.length, 32);
			assert.equal(body.input.images[0], "data:image/png;base64,AA==");
			if (attempts === 1) return new Response(null, { status: 429, headers: { "retry-after-ms": "1" } });
			return Response.json({ success: true, result: { answers: { ok: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 100 } } });
		},
	});
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.ok(Math.abs(result.usage!.cost.input - 0.000024) < 1e-10);
	assert.deepEqual(statuses, [429, 200]);
	assert.equal(bytes.length, 2);
	const rejected = await runtime.classify(model, { ...context, images: [...images, images[0]!] }, {
		fetch: async () => { attempts++; throw new Error("unexpected fetch"); },
	});
	assert.match(rejected.errorMessage!, /32/);
	assert.equal(attempts, 2);
});

test("OpenAI decisions maps predicates, reports charged malformed responses and does not replay a 504", async t => {
	const runtime = await fixture(t, { local: { ...provider, models: [{ ...classifier, api: "openai-decisions" }] } });
	const model = runtime.getClassifierModel("local", "same")!;
	let calls = 0;
	for (const mode of ["ok", "refusal", "timeout"]) {
		const result = await runtime.classify(model, context, {
			maxRetries: 1,
			fetch: async (url, init) => {
				calls++;
				assert.equal(String(url), "https://fixture.invalid/v1/decisions");
				const body = JSON.parse(String(init?.body));
				assert.equal(body.questions[0].type, "predicate");
				if (mode === "timeout") return new Response(new ReadableStream({
					start(ctrl) { ctrl.error(new TypeError("truncated")); },
				}), { status: 504 });
				return Response.json({ answers: [{ name: "ok", type: mode === "ok" ? "predicate" : "refusal", probability: 1 }],
					usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 6, cache_write_tokens: 1 } } });
			},
		});
		assert.equal(result.stopReason, mode === "ok" ? "stop" : "error", result.errorMessage);
		if (mode !== "timeout") assert.equal(result.usage?.input, 3);
		if (mode !== "ok") assert.deepEqual(result.answers, {});
	}
	assert.equal(calls, 3);
});

test("llama.cpp reuses label tokens inside one classification and releases them between requests", async t => {
	const runtime = await fixture(t, { local: { ...provider, models: [{ ...classifier, api: "llama-cpp-classify" }] } });
	const model = runtime.getClassifierModel("local", "same")!;
	let tokenizations = 0;
	for (const offset of [0, 100]) {
		const result = await runtime.classify(model, { ...context, questions: { ...context.questions, two: context.questions.ok } }, {
			fetch: async (url, init) => {
				const path = new URL(String(url)).pathname;
				if (path === "/tokenize") {
					tokenizations++;
					const value = JSON.parse(String(init?.body)).content;
					return Response.json({ tokens: value === "\n" ? [1] : [1, offset + (value === "\nYes" ? 2 : 3)] });
				}
				if (path === "/apply-template") return Response.json({ prompt: "prompt" });
				assert.equal(path, "/completion");
				return Response.json({ completion_probabilities: [{ top_logprobs: [
					{ id: offset + 2, logprob: -1 }, { id: offset + 3, logprob: -1 },
				] }] });
			},
		});
		assert.equal(result.stopReason, "stop", result.errorMessage);
		assert.deepEqual(result.answers.two, { type: "bool", probability: 0.5 });
	}
	assert.equal(tokenizations, 6);
});

test("extension models are validated before replacement and stale handles cannot dispatch after unregister", async t => {
	const runtime = await fixture(t, {});
	const entry = { ...classifier, type: "classifier" as const, api: "local-classify" };
	let calls = 0;
	runtime.registerProvider("demo", { ...provider, models: [entry, { ...image, type: "image" }],
		classify: async model => {
			calls++;
			return { provider: model.provider, api: model.api, model: model.id, answers: {}, stopReason: "stop", timestamp: Date.now() };
		},
	});
	const model = runtime.getClassifierModel("demo", "same")!;
	const picture = runtime.getImageModel("demo", "same")!;
	assert.throws(() => runtime.registerProvider("demo", { ...provider, models: [{ ...entry, contextWindow: 0 }] }));
	assert.equal((await runtime.classify(model, context)).stopReason, "stop");
	const signal = AbortSignal.abort();
	assert.equal((await runtime.classify(model, context, { signal })).stopReason, "aborted");
	assert.equal((await runtime.generateImages(picture, { input: [] }, { signal })).stopReason, "aborted");
	runtime.unregisterProvider("demo");
	assert.equal(runtime.getClassifierModel("demo", "same"), undefined);
	assert.equal(runtime.getImageModel("demo", "same"), undefined);
	assert.equal((await runtime.classify(model, context)).stopReason, "error");
	assert.equal((await runtime.generateImages(picture, { input: [] })).stopReason, "error");
	assert.equal(calls, 1);
});

test("a dynamic extension publishes both typed lists together and drops removed models on refresh", async t => {
	const runtime = await fixture(t, {});
	let generation = 1;
	runtime.registerProvider("dynamic", {
		...provider, models: [],
		async refreshModels() {
			return [
				{ ...classifier, id: "v" + generation, type: "classifier" },
				{ ...image, id: "v" + generation, type: "image" },
			];
		},
	});
	for (generation of [1, 2]) {
		const result = await runtime.refresh({ allowNetwork: false, providers: ["dynamic"] });
		assert.deepEqual([...result.errors], []);
		assert.deepEqual(runtime.getModels("dynamic"), []);
		assert.deepEqual(runtime.getClassifierModels("dynamic").map(model => model.id), ["v" + generation]);
		assert.deepEqual(runtime.getImageModels("dynamic").map(model => model.id), ["v" + generation]);
	}
});
