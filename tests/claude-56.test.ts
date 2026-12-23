import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { ensureClaude56CatalogModels } from "../packages/ai/scripts/claude-56-catalog.ts";
import { streamSimple } from "../packages/ai/src/api/anthropic-messages.ts";
import { getSupportedThinkingLevels } from "../packages/ai/src/models.ts";
import { anthropicProvider } from "../packages/ai/src/providers/anthropic.ts";
import type { Context, Model, SimpleStreamOptions, Tool } from "../packages/ai/src/types.ts";
import { createAgentSession } from "../packages/coding-agent/src/core/sdk.ts";
import type { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import { DefaultResourceLoader } from "../packages/coding-agent/src/core/resource-loader.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";

const models = anthropicProvider().getModels();
const prefer = { type: "json_schema", strict: "prefer" } as const;
const requireStrict = { type: "json_schema", strict: "require" } as const;
const valid: Tool = { name: "record_effect", description: "fixture", constrainedSampling: prefer,
	parameters: Type.Object({ nullable: Type.String() }) };
const context: Context = { messages: [{ role: "user", content: "fixture", timestamp: 1 }] };

function response(stop: string, id?: string) {
	const events = [
		{ type: "message_start", message: { id: "fixture", usage: {} } },
		{ type: "content_block_start", index: 0, content_block: id
			? { type: "tool_use", id, name: "record_effect", input: {} } : { type: "text", text: "OK" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 17 } },
		{ type: "message_stop" },
	];
	return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
		{ headers: { "content-type": "text/event-stream" } });
}

async function request(model: Model<"anthropic-messages">, tools: Tool[], stop = "end_turn", options: SimpleStreamOptions = {}) {
	const wires: any[] = [];
	const result = await streamSimple(model, { ...context, tools }, {
		apiKey: "fixture", reasoning: "max", maxRetries: 0, ...options, fetch: async (url, init) => {
			wires.push(await new Request(url, init).json());
			return response(stop, stop === "schema_enforcement_failed" ? "abandoned" : undefined);
		},
	}).result();
	return { result, wires };
}

for (const series of ["opus", "sonnet"]) test(series + " 5.6 advertises five efforts and downgrades only incompatible optional schemas", async () => {
	const model = models.find(m => m.id === "claude-" + series + "-5-6");
	assert.ok(model);
	assert.deepEqual(getSupportedThinkingLevels(model), ["low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual([model.contextWindow, model.maxTokens], [1_000_000, 128_000]);
	assert.deepEqual(model.cost, series === "opus" ? { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }
		: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
	const invalid = { ...valid, name: "optional", parameters: Type.Object({ arg: Type.String({ nullable: true }) }) };
	const other = { ...valid, name: "custom", parameters: Type.Object({ value: Type.Number({ "x-example": 4 }) }) };
	const { result, wires } = await request(model, [invalid, valid, other]);
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.equal(wires[0].thinking.type, "adaptive");
	assert.equal(wires[0].messages.at(-1).output_config.effort, "max");
	assert.equal(result.providerThinkingLevel, "max");
	assert.equal(wires[0].tools[0].strict, undefined);
	assert.equal(wires[0].tools[0].input_schema.properties.arg.nullable, true);
	assert.equal(wires[0].tools[1].strict, true);
	assert.equal(wires[0].tools[2].strict, undefined);
	const required = await request(model, [{ ...invalid, constrainedSampling: requireStrict }]);
	assert.equal(required.wires.length, 0);
	assert.match(required.result.errorMessage!, /nullable/);
});

test("failed schema results are discarded and a retry never weakens required tools", async () => {
	const model = models.find(m => m.id === "claude-opus-5-6")!;
	const required = { ...valid, name: "must", constrainedSampling: requireStrict };
	const tools = [valid, required];
	const failed = await request(model, tools, "schema_enforcement_failed");
	assert.equal(failed.result.rawStopReason, "schema_enforcement_failed");
	assert.equal(failed.result.stopReason, "error");
	assert.deepEqual(failed.result.content, []);
	assert.equal(failed.result.usage.output, 17);
	assert.equal(failed.wires.length, 1);
	assert.equal(failed.result.diagnostics?.at(-1)?.type, "anthropic_strict_tools_fallback");
	const retry = await request(model, tools, "schema_enforcement_failed", { anthropicSchemaRetry: true });
	assert.equal(retry.wires[0].tools[0].strict, undefined);
	assert.equal(retry.wires[0].tools[1].strict, true);
	assert.equal(retry.result.diagnostics, undefined);
	assert.equal((await request(model, [required], "schema_enforcement_failed")).result.diagnostics, undefined);
	const overridden = await request(model, tools, "schema_enforcement_failed", {
		onPayload(payload: any) { payload.tools = payload.tools.filter((item: Tool) => item.name === "must"); },
	});
	assert.equal(overridden.result.diagnostics, undefined);
	const previous = await request(model, tools);
	const removed = await streamSimple(model, { tools: [required], messages: [...context.messages, previous.result,
		{ role: "user", content: "Continue.", timestamp: 3 }] }, {
		apiKey: "fixture", fetch: async () => response("schema_enforcement_failed"),
	}).result();
	assert.equal(removed.rawStopReason, "schema_enforcement_failed");
	assert.equal(removed.diagnostics, undefined);
});

test("catalog generation preserves upstream prices and does not add gateway deployments", async () => {
	const list: Model<"anthropic-messages">[] = [];
	ensureClaude56CatalogModels(list);
	list[0]!.cost.input = 42;
	ensureClaude56CatalogModels(list);
	assert.equal(list.length, 2);
	assert.equal(list[0]?.cost.input, 42);
	for (const entry of list) {
		assert.equal(entry.provider, "anthropic");
		const direct = await request(entry, [valid], "end_turn", { reasoning: undefined });
		assert.equal(direct.wires[0].messages.at(-1).output_config.effort, "medium");
		for (const reasoning of ["low", "medium", "high", "xhigh", "max"] as const) {
			const turn = await request(entry, [valid], "end_turn", { reasoning });
			assert.equal(turn.wires[0].messages.at(-1).output_config.effort, reasoning);
			assert.equal(turn.result.providerThinkingLevel, reasoning);
		}
		const gateway = await request({ ...entry, baseUrl: "https://proxy.example" }, [valid],
			"schema_enforcement_failed", { anthropicSchemaRetry: true });
		assert.equal(gateway.wires[0].tools[0].strict, true);
		assert.equal(gateway.result.diagnostics, undefined);
	}
});

for (const mode of ["recover", "disabled", "cancel", "abort", "failed-again"]) test("Claude schema retry in AgentSession " + mode, async t => {
	const model = models.find(m => m.id === "claude-sonnet-5-6")!;
	const root = mkdtempSync(join(tmpdir(), "sp-claude-56-"));
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	t.after(async () => { await session?.abort(); session?.dispose(); rmSync(root, { recursive: true, force: true }); });
	const settings = SettingsManager.inMemory({ compaction: { enabled: false },
		retry: { enabled: mode !== "disabled", maxRetries: 3, baseDelayMs: mode === "cancel" ? 1000 : 1 } });
	const resources = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
		noExtensions: true, noContextFiles: true, noPromptTemplates: true, noSkills: true, noThemes: true,
		systemPrompt: "Execute a synthetic action." });
	await resources.reload();
	const wires: any[] = [];
	let effects = 0;
	const runtime = {
		hasConfiguredAuth: () => true, checkAuth: async () => ({ type: "api_key" }),
		getCredentialGeneration: () => 0, getAuth: async () => undefined, isUsingOAuth: () => false, getModel: () => model,
		registerProvider() {}, registerNativeProvider() {}, unregisterProvider() {},
		streamSimple: (_model: unknown, ctx: Context, options: SimpleStreamOptions) => streamSimple(model, ctx, {
			...options, apiKey: "fixture", fetch: async (url, init) => {
				wires.push(await new Request(url, init).json());
				if (wires.length === 1) return response("tool_use", "effect001");
				if (wires.length === 2 || (wires.length === 3 && mode === "failed-again"))
					return response("schema_enforcement_failed", "abandoned");
				return response("end_turn");
			},
		}),
	} as unknown as ModelRuntime;
	session = (await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
		settingsManager: settings, sessionManager: SessionManager.inMemory(root), resourceLoader: resources, tools: ["record_effect"],
		customTools: [{ name: "record_effect", label: "Effect", description: "Record a synthetic effect", modelOnly: true,
			constrainedSampling: prefer, parameters: Type.Object({}), execute: async () => {
				effects++;
				return { content: [{ type: "text" as const, text: "EFFECT_ALREADY_COMPLETED" }], details: {} };
			},
		}],
	})).session;
	let cancelled = 0;
	session.subscribe(event => {
		if (event.type === "auto_retry_end" && event.cancelled) cancelled++;
		if (event.type !== "auto_retry_start") return;
		if (mode === "cancel") session?.abortRetry();
		if (mode === "abort") void session?.abort();
	});
	await session.prompt("Complete the action and summarize.");
	assert.equal(effects, 1);
	assert.equal(cancelled, mode === "cancel" || mode === "abort" ? 1 : 0);
	assert.equal(wires.length, mode === "disabled" || mode === "cancel" || mode === "abort" ? 2 : 3);
	assert.equal(wires[1].tools.find((tool: Tool) => tool.name === "record_effect").strict, true);
	assert.equal(session.anthropicSchemaRetryModel, undefined);
	assert.equal(session.retryAttempt, 0);
	assert.equal(session.isRetrying, false);
	if (wires.length === 3) {
		assert.equal(wires[2].tools.find((tool: Tool) => tool.name === "record_effect").strict, undefined);
		assert.match(JSON.stringify(wires[2].messages), /EFFECT_ALREADY_COMPLETED/);
		assert.doesNotMatch(JSON.stringify(wires[2].messages), /abandoned/);
	}
	const next = wires.length;
	await session.prompt("Next request.");
	assert.equal(wires.length, next + 1);
	assert.equal(wires[next].tools.find((tool: Tool) => tool.name === "record_effect").strict, true);
	assert.equal(effects, 1);
});
