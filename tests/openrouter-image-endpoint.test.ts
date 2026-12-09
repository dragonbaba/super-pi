import assert from "node:assert/strict";
import test from "node:test";
import { parseOpenRouterImageModels } from "../packages/ai/scripts/generate-image-models.ts";
import { IMAGE_MODELS } from "../packages/ai/src/image-models.generated.ts";
import { generateImages } from "../packages/ai/src/images.ts";
import { builtinImagesModels } from "../packages/ai/src/providers/all.ts";

const image = { type: "image", mimeType: "image/png", data: "YQ==" } as const;
const context = { input: [{ type: "text" as const, text: "first" }, image, { type: "text" as const, text: "second" }] };
const dedicated = IMAGE_MODELS.openrouter["recraft/recraft-v4.1"];
const dual = IMAGE_MODELS.openrouter["google/gemini-3.1-flash-image"];
const chat = "/api/v1/chat/completions";
const images = "/api/v1/images";

test("catalog metadata selects the dedicated route only when chat is unavailable", () => {
	const base = { id: "fixture", name: "Fixture", architecture: { output_modalities: ["image"] } };
	for (const [endpoints, expected] of [[[images], "images"], [[chat, images], undefined], [[chat], undefined], [undefined, undefined]] as const) {
		const [model] = parseOpenRouterImageModels({ data: [{ ...base, endpoints }] }, true);
		assert.equal(model.api, "openrouter-images");
		assert.equal(model.openRouterEndpoint, expected);
	}
});

test("dedicated model sends image references and reads image bytes and provider cost", async () => {
	const collection = builtinImagesModels();
	const model = collection.getModel("openrouter", dedicated.id)!;
	let calls = 0, responses = 0;
	const result = await collection.generateImages(model, context, {
		apiKey: "fixture", sessionId: "fixture-session", maxRetries: 0,
		onPayload: payload => ({ ...payload as object, n: 2 }),
		onResponse: r => { assert.equal(r.status, 200); responses++; },
		fetch: async (input, init) => {
			const request = new Request(input, init);
			calls++;
			assert.equal(new URL(request.url).pathname, images);
			assert.deepEqual(await request.json(), {
				model: dedicated.id, prompt: "first\n\nsecond", session_id: "fixture-session", n: 2,
				response_format: "b64_json", input_references: [{ type: "image_url", image_url: { url: "data:image/png;base64,YQ==" } }],
			});
			return Response.json({ created: 1, data: [
				{ b64_json: image.data, media_type: image.mimeType }, { b64_json: "data:image/png;base64,YQ==" },
			], usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9, cost: 0.04 } });
		},
	});
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.equal(calls, 1);
	assert.equal(responses, 1);
	assert.deepEqual(result.output, [image, image]);
	assert.equal(result.usage?.totalTokens, 9);
	assert.equal(result.usage?.cost.total, 0.04);
});

test("dual-route and legacy model records retain chat text and images", async () => {
	for (const model of [dual, JSON.parse(JSON.stringify(dual))]) {
		const result = await generateImages(model, context, { apiKey: "fixture", maxRetries: 0, fetch: async (input, init) => {
			const request = new Request(input, init);
			assert.equal(new URL(request.url).pathname, chat);
			const body = await request.json();
			assert.equal(body.messages[0].content.length, 3);
			assert.equal(body.session_id, undefined);
			return Response.json({ id: "fixture", choices: [{ message: { content: "caption", images: [
				{ image_url: { url: "data:image/png;base64,YQ==" } },
			] } }] });
		} });
		assert.equal(result.stopReason, "stop", result.errorMessage);
		assert.deepEqual(result.output, [{ type: "text", text: "caption" }, image]);
	}
});

test("malformed image output and HTTP rejection finish without route replay or partial images", async () => {
	for (const reply of [
		() => Response.json({ data: [{ b64_json: image.data, media_type: image.mimeType }, { b64_json: "Yg==" }] }),
		() => Response.json({ error: { message: "fixture rejected" } }, { status: 400 }),
	]) {
		let calls = 0;
		const result = await generateImages(dedicated, context, { apiKey: "fixture", fetch: async () => { calls++; return reply(); } });
		assert.equal(result.stopReason, "error");
		assert.deepEqual(result.output, []);
		assert.equal(calls, 1);
	}
	const result = await generateImages(dedicated, context, { apiKey: "fixture", signal: AbortSignal.abort(), fetch: async () => {
		assert.fail("an already aborted request reached the transport");
	} });
	assert.equal(result.stopReason, "aborted");
});
