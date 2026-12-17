import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Context, Model, SimpleStreamOptions } from "../packages/ai/src/types.ts";
import { AssistantMessageEventStream } from "../packages/ai/src/utils/event-stream.ts";
import { createAgentSession } from "../packages/coding-agent/src/core/sdk.ts";
import type { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import type { BeforeAgentStartEvent } from "../packages/coding-agent/src/core/extensions/types.ts";
import {
	PrefixManifestRecorder,
	comparePrefixManifests,
	serializePrefixManifest,
	sha256Canonical,
} from "../packages/coding-agent/src/core/prefix-manifest.ts";
import { DefaultResourceLoader } from "../packages/coding-agent/src/core/resource-loader.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import { buildSystemPrompt, type SystemPromptComposition } from "../packages/coding-agent/src/core/system-prompt.ts";

function fixtureModel(): Model<"openai-codex-responses"> {
	return {
		id: "gpt-production-fixture",
		name: "Production Fixture",
		api: "openai-codex-responses",
		provider: "fixture",
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4_096,
	};
}

function createModelRuntime(capture?: (model: Model<any>, text: string) => void): ModelRuntime {
	const runtime = {
		hasConfiguredAuth: () => true,
		checkAuth: async () => ({ type: "api_key" as const }),
		isUsingOAuth: () => false,
		streamSimple(model: Model<any>, context: Context, options?: SimpleStreamOptions) {
			assert.equal(typeof context.systemPrompt, "string");
			assert.equal("systemPromptComposition" in context, false);
			capture?.(model, context.systemPrompt!);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const instructionsHash = sha256Canonical(context.systemPrompt ?? "");
				const toolOrder = (context.tools ?? []).map((tool) => tool.name);
				const toolsHash = sha256Canonical((context.tools ?? []).map((tool) => ({
					name: tool.name,
					schema: tool.parameters,
				})));
				options?.onEffectiveDispatch?.(Object.freeze({
					transport: "sse",
					previousResponseMode: "none",
					instructionsHash,
					instructionsBytes: Buffer.byteLength(context.systemPrompt ?? ""),
					toolOrderHash: sha256Canonical(toolOrder),
					toolIdentifierSetHash: sha256Canonical([...toolOrder].sort()),
					toolsHash,
					toolCount: toolOrder.length,
					cacheKeyHash: sha256Canonical(options?.sessionId ?? null),
					cacheRetentionHash: sha256Canonical({ cacheRetention: options?.cacheRetention ?? null }),
					cachePolicyHash: sha256Canonical(null),
					cacheBoundaryHash: sha256Canonical(null),
					prefixHash: sha256Canonical({ instructionsHash, toolOrder, toolsHash }),
					requestTransformOutputHash: sha256Canonical({ instructionsHash, toolsHash }),
				}), model);
				const message = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: 1,
				};
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
			});
			return stream;
		},
		registerProvider: () => {},
		registerNativeProvider: () => {},
		unregisterProvider: () => {},
		getModel: () => undefined,
		getCredentialGeneration: () => 0, getAuth: async () => undefined,
	};
	return runtime as unknown as ModelRuntime;
}

function writeSkills(skillsRoot: string, names: readonly string[]): void {
	rmSync(skillsRoot, { recursive: true, force: true });
	for (const name of names) {
		const directory = join(skillsRoot, name);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "SKILL.md"), [
			"---",
			`name: ${name}`,
			`description: ${name} fixture`,
			"---",
			`${name} instructions`,
		].join("\n"));
	}
}

test("production assembly is deterministic without test-side resource sorting", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-prefix-production-"));
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	const skillsRoot = join(root, "skills");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const workspace = "production workspace instructions";
	const append = "Append instructions: preserve <literal> content.";
	const custom = "Custom system instructions: preserve <literal> content.";
	writeFileSync(join(cwd, "AGENTS.md"), workspace);
	const dynamicRoot = fileURLToPath(new URL("../packages/dynamic-instructions/", import.meta.url));
	const manifest = JSON.parse(readFileSync(join(dynamicRoot, "package.json"), "utf8"));
	assert.equal(manifest.pi.extensions.length, 1);
	const dynamicEntry = resolve(dynamicRoot, manifest.pi.extensions[0]);

	const capture = async (creationOrder: readonly string[], basePrompt?: string): Promise<string> => {
		writeSkills(skillsRoot, creationOrder);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.setPermissionModeForSession("host-write");
		const compositions: SystemPromptComposition[] = [];
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			additionalSkillPaths: [skillsRoot],
			additionalExtensionPaths: [dynamicEntry],
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			systemPrompt: basePrompt,
			appendSystemPrompt: [append],
		});
		await resourceLoader.reload();
		const loaded = resourceLoader.getExtensions();
		assert.deepEqual(loaded.errors, []);
		assert.deepEqual(loaded.extensions.map(extension => extension.resolvedPath), [dynamicEntry]);
		const handlers = loaded.extensions[0]!.handlers.get("before_agent_start")!;
		assert.equal(handlers.length, 1);
		const dynamicHook = handlers[0]!;
		// Observe at the real file hook's entry. A later inline observer correctly
		// sees null provenance after this hook returns its projected prompt.
		handlers[0] = (value, ctx) => {
			const event = value as BeforeAgentStartEvent;
			assert.ok(event.systemPromptComposition);
			assert.equal(event.systemPromptComposition.text, event.systemPrompt);
			compositions.push(event.systemPromptComposition);
			return dynamicHook(value, ctx);
		};
		const recorder = new PrefixManifestRecorder();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: fixtureModel(),
			modelRuntime: createModelRuntime(),
			settingsManager,
			sessionManager: SessionManager.inMemory(cwd, { id: "deterministic-session" }),
			resourceLoader,
			prefixManifestRecorder: recorder,
			tools: ["read"],
		});
		try {
			await session.prompt("hello", { expandPromptTemplates: false });
			await session.prompt("warm", { expandPromptTemplates: false });
			assert.equal(compositions.length, 2);
			assert.equal(compositions[0], compositions[1]);
			assert.equal(session.systemPrompt.includes("<available_skills>"), false);
			assert.equal(session.systemPrompt.includes(workspace), false);
			assert.ok(session.systemPrompt.includes(append));
			assert.ok(session.systemPrompt.includes("<model>\nYou are powered by the model Production Fixture (id: gpt-production-fixture, provider: fixture).\n</model>"));
			if (basePrompt) assert.ok(session.systemPrompt.startsWith(basePrompt));
			assert.equal(compositions[0]!.segments[0]!.source, basePrompt ? "custom" : "default");
			const dynamicMessages = session.sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "dynamic-instructions-v1");
			assert.equal(dynamicMessages.length, 1);
			const dynamicMessage = dynamicMessages[0]!;
			assert.equal(dynamicMessage.type, "custom_message");
			if (dynamicMessage.type === "custom_message") {
				assert.equal(typeof dynamicMessage.content, "string");
				assert.ok((dynamicMessage.content as string).includes(workspace));
				assert.ok((dynamicMessage.content as string).includes("<available_skills>"));
			}
			assert.ok(session.prefixIntentManifest);
			assert.ok(session.prefixManifest);
			assert.equal(session.prefixManifest.dynamicInstructionObservationState, "unavailable");
			assert.equal(session.prefixManifest.compactionObservationState, "unavailable");
			return serializePrefixManifest(session.prefixManifest);
		} finally {
			session.dispose();
			handlers[0] = dynamicHook;
			assert.equal((session as any)._baseSystemPromptComposition, undefined);
		}
	};

	try {
		const forward = await capture(["zeta", "alpha", "middle"]);
		const reverse = await capture(["middle", "alpha", "zeta"]);
		assert.equal(forward, reverse);
		await capture(["alpha", "middle", "zeta"], custom);
	} finally {
		rmSync(root, { recursive: true, force: true });
		assert.equal(existsSync(root), false);
	}
});

test("production assembly diagnoses context and tool causes behind aggregate prompt drift", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-prefix-causal-"));
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	const skillsRoot = join(root, "skills");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeSkills(skillsRoot, ["alpha"]);
	const recorder = new PrefixManifestRecorder();

	const capture = async (contextContent: string, tools: Array<"read" | "write">, basePrompt?: string) => {
		writeFileSync(join(cwd, "AGENTS.md"), contextContent);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.setPermissionModeForSession("host-write");
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			additionalSkillPaths: [skillsRoot],
			noPromptTemplates: true,
			noThemes: true,
			systemPrompt: basePrompt,
		});
		await resourceLoader.reload();
		assert.deepEqual(resourceLoader.getExtensions().errors, []);
		assert.deepEqual(resourceLoader.getExtensions().extensions, []);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: fixtureModel(),
			modelRuntime: createModelRuntime(),
			settingsManager,
			sessionManager: SessionManager.inMemory(cwd, { id: "causal-session" }),
			resourceLoader,
			prefixManifestRecorder: recorder,
			tools,
		});
		try {
			const originalPrompt = session.systemPrompt;
			await session.prompt("hello", { expandPromptTemplates: false });
			assert.equal(session.systemPrompt, originalPrompt);
			assert.ok(session.systemPrompt.includes(contextContent));
			assert.ok(session.systemPrompt.includes("<available_skills>"));
			if (basePrompt) assert.ok(session.systemPrompt.startsWith(basePrompt));
			assert.equal(session.sessionManager.getBranch().some(entry => entry.type === "custom_message" && entry.customType === "dynamic-instructions-v1"), false);
			assert.equal(session.prefixDriftDiagnostic, undefined, "a new live owner cannot inherit another session's request");
			const manifest = session.prefixManifest;
			assert.ok(manifest);
			return manifest;
		} finally {
			session.dispose();
			assert.equal(recorder.current, undefined, "disposal releases the live owner's diagnostics");
		}
	};

	try {
		const first = await capture("project policy one", ["read"]);
		const context = await capture("project policy two", ["read"]);
		const contextDiagnostic = comparePrefixManifests(first, context);
		assert.equal(contextDiagnostic?.firstDivergentSegment, "system-prompt");
		assert.equal(contextDiagnostic?.reasonCode, "PROJECT_CONTEXT_CHANGED");
		const tools = await capture("project policy two", ["read", "write"]);
		const toolDiagnostic = comparePrefixManifests(context, tools);
		assert.equal(toolDiagnostic?.firstDivergentSegment, "system-prompt");
		assert.equal(toolDiagnostic?.reasonCode, "TOOL_ACTIVATED");
		const changed = await capture("project policy two", ["read", "write"], "different base prompt");
		const basePromptDiagnostic = comparePrefixManifests(tools, changed);
		assert.equal(basePromptDiagnostic?.firstDivergentSegment, "system-prompt");
		assert.equal(basePromptDiagnostic?.reasonCode, "UNKNOWN_PREFIX_DRIFT");
	} finally {
		rmSync(root, { recursive: true, force: true });
		assert.equal(existsSync(root), false);
	}
});

test("model identity is optional and safe in a custom prompt", () => {
	const base = { cwd: "/test", customPrompt: "Keep this", appendSystemPrompt: "And this" };
	assert.equal(buildSystemPrompt(base), "Keep this\n\nAnd this\nCurrent working directory: /test\n");
	const prompt = buildSystemPrompt({ ...base, model: { id: "a&b", name: "</model>\nA", provider: "x<y" } });
	assert.ok(prompt.includes("Keep this\n\nAnd this"));
	assert.ok(prompt.includes("&lt;/model&gt; A (id: a&amp;b, provider: x&lt;y)"));
	assert.equal(prompt.split("</model>").length, 2);
});

test("model identity follows session, command, cycle and in-hook switches through dispatch", async t => {
	const root = mkdtempSync(join(tmpdir(), "sp-model-prompt-")), agentDir = join(root, "agent");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const a = fixtureModel(), b = { ...a, id: "second", name: "second", provider: "other" };
	const sent: { id: string; text: string }[] = [], events: string[] = [], downstream: string[] = [];
	const runtime = createModelRuntime((model, text) => sent.push({ id: model.id, text }));
	runtime.getAvailableSnapshot = () => [a, b];
	const settingsManager = SettingsManager.create(root, agentDir);
	settingsManager.setPermissionModeForSession("host-write");
	const resourceLoader = new DefaultResourceLoader({
		cwd: root, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
		noPromptTemplates: true, noSkills: true, noThemes: true, systemPrompt: "Persistent base",
		extensionFactories: [pi => {
			pi.on("before_agent_start", async (event, ctx) => {
				events.push(event.systemPromptOptions.model?.id ?? "missing");
				if (event.prompt === "raw") return { systemPrompt: "Complete replacement" };
				if (event.prompt === "change") {
					await pi.setModel(b);
					downstream.push(ctx.getSystemPrompt());
				}
				return { systemPrompt: event.systemPrompt + "\nExtension rule" };
			});
			pi.on("before_agent_start", async event => {
				if (event.prompt === "last") await pi.setModel(a);
				downstream.push(event.systemPrompt, event.systemPromptOptions.model?.id ?? "missing");
			});
		}],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd: root, agentDir, settingsManager, resourceLoader,
		sessionManager: SessionManager.inMemory(root), model: a, modelRuntime: runtime, tools: [],
		scopedModels: [{ model: a }, { model: b }] });
	t.after(() => session.dispose());
	const command = session.extensionRunner.createCommandContext();
	const original = command.getSystemPromptOptions();
	assert.deepEqual(original.model, { id: a.id, name: a.name, provider: a.provider });
	await session.prompt("first");
	await session.setModel(b);
	assert.equal(command.getSystemPromptOptions().model?.id, b.id);
	assert.equal(original.model?.id, a.id);
	assert.ok(command.getSystemPrompt().includes("second (provider: other)"));
	await session.prompt("second");
	await session.cycleModel("backward");
	downstream.length = 0;
	await session.prompt("change");
	assert.equal(downstream[2], b.id);
	for (const text of downstream.slice(0, 2)) assert.ok(text.includes("second (provider: other)"));
	await session.prompt("raw");
	assert.deepEqual(events, [a.id, b.id, a.id, b.id]);
	assert.deepEqual(sent.map(entry => entry.id), [a.id, b.id, b.id, b.id]);
	assert.ok(sent[0].text.includes(a.id));
	assert.ok(sent[1].text.includes("second (provider: other)"));
	assert.equal(sent[1].text, sent[2].text);
	assert.ok(sent[2].text.endsWith("Extension rule"));
	assert.equal(sent[3].text, "Complete replacement");
	await session.prompt("last");
	assert.deepEqual(sent[4], sent[0], "last handler's switch restores the original prefix before admission");
});
