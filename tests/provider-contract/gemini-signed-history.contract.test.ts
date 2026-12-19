import assert from "node:assert/strict";
import test from "node:test";
import type { Content, Part } from "@google/genai";
import { stream } from "../../packages/ai/src/api/google-generative-ai.ts";
import { GOOGLE_MODELS } from "../../packages/ai/src/providers/google.models.ts";
import type { Context } from "../../packages/ai/src/types.ts";

import { googleUsage } from "../../packages/ai/src/api/google-shared.ts";

test("both Gemini adapters split cached prompt, tool prompt and thoughts exactly once", () => {
	const reported = {promptTokenCount:100, cachedContentTokenCount:80, candidatesTokenCount:6, thoughtsTokenCount:4,
		toolUsePromptTokenCount:5, totalTokenCount:115};
	const usage = googleUsage(reported);
	assert.deepEqual([usage.input, usage.cacheRead, usage.output, usage.reasoning, usage.totalTokens], [25,80,10,4,115]);
	const anomaly = googleUsage({...reported, toolUsePromptTokenCount:0, cachedContentTokenCount:110});
	assert.equal(anomaly.input, 0);
	assert.equal(anomaly.inputUnverified, true);
	assert.equal(googleUsage({totalTokenCount:120}).inputUnverified, true);
});

const model = GOOGLE_MODELS["gemini-3-flash-preview"];
const cases = [
	{ name: "standard", signature: "+/8=", keep: true },
	{ name: "standard unpadded", signature: "+/8", keep: true },
	{ name: "URL-safe padded", signature: "-_8=", keep: true },
	{ name: "URL-safe unpadded", signature: "-_8", keep: true },
	{ name: "single byte", signature: "_w", keep: true },
	{ name: "bad padding", signature: "-_8==", keep: false },
	{ name: "missing data", signature: "=", keep: false },
	{ name: "invalid wire type", signature: 23 as unknown as string, keep: false },
	{ name: "truncated", signature: "abcde", keep: false },
	{ name: "embedded padding", signature: "a=b=", keep: false },
	{ name: "foreign characters", signature: "a b!", keep: false },
	{ name: "mixed alphabets", signature: "-/8=", keep: false },
	{ name: "other model", signature: "-_8", keep: false },
];

for (const { name, signature, keep } of cases) {
	test(`Gemini SDK replays part signatures in the next request: ${name}`, async t => {
		const history: Content[][] = [];
		const parts: Part[] = [
			{ text: "trace", thought: true, thoughtSignature: signature },
			{ text: "", thoughtSignature: signature },
			{ functionCall: { name: "inspect", id: "call", args: {} }, thoughtSignature: signature },
		];
		t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = await new Request(input, init).json() as { contents: Content[] };
			history.push(request.contents);
			const content = { role: "model", parts: history.length === 1 ? parts : [{ text: "ok" }] };
			const data = JSON.stringify({ candidates: [{ content, finishReason: "STOP" }] });
			return new Response("data: " + data + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
		});
		const ctx: Context = { messages: [{ role: "user", content: "start", timestamp: 1 }] };
		const opts = { apiKey: "fixture", maxRetries: 0 };
		const first = await stream(model, ctx, opts).result();
		assert.equal(first.stopReason, "toolUse", first.errorMessage);
		const call = first.content.find(b => b.type === "toolCall")!;
		ctx.messages.push(first, { role: "toolResult", toolCallId: call.id, toolName: call.name,
			content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 });
		const second = await stream(name === "other model" ? { ...model, id: "gemini-3-other" } : model, ctx, opts).result();
		assert.equal(second.stopReason, "stop", second.errorMessage);
		const replay = history[1].find(c => c.role === "model")!.parts!;
		assert.equal(replay.find(p => p.functionCall)?.thoughtSignature, keep ? signature : undefined);
		if (keep) assert.deepEqual(replay, parts);
		else {
			assert.ok(replay.every(p => p.thoughtSignature === undefined));
			assert.equal(replay.some(p => p.text === ""), false);
		}
		assert.equal(history[1].at(-1)?.parts?.[0]?.functionResponse?.id, call.id);
	});
}
