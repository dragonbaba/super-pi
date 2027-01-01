import assert from "node:assert/strict";
import test from "node:test";
import { estimateContextTokensFromParts, estimateMessageTokens, type Tool } from "@super-pi/ai";
import type { Message, ToolResultMessage } from "@super-pi/ai/compat";
import { estimateToolOutputTokens } from "../packages/coding-agent/src/core/tool-output-budget.ts";
import {
	createToolResultPresentationOwner,
	getToolResultModelContent,
	type ToolResultPresentationContent,
	type ToolResultPresentationOwner,
} from "../packages/coding-agent/src/core/tool-result-presentation.ts";

interface ContextualBudgetFixture {
	systemPrompt?: string;
	tools?: [];
	contextWindow: number;
	maxOutputTokens: number;
}

type ContextualProject = (
	messages: Message[],
	imagePolicy: undefined,
	systemPrompt: string | undefined,
	tools: [] | undefined,
	contextWindow: number,
	maxOutputTokens: number,
) => Message[];

const SESSION_ID = "contextual-budget-session";

function toolResult(toolCallId: string, repetitions = 160): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "fixture",
		content: [{ type: "text", text: "abcdefgh ".repeat(repetitions) }],
		isError: false,
		timestamp: 2,
	};
}

function assistantToolTurn(toolCallIds: readonly string[]): Message {
	return {
		role: "assistant",
		content: toolCallIds.map((id) => ({ type: "toolCall", id, name: "fixture", arguments: {} })),
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: 1,
	};
}

function projectContextually(
	owner: ToolResultPresentationOwner,
	messages: Message[],
	context: ContextualBudgetFixture,
): Message[] {
	return (owner.projectMessagesForModel as ContextualProject)(
		messages,
		undefined,
		context.systemPrompt,
		context.tools,
		context.contextWindow,
		context.maxOutputTokens,
	);
}

function totalToolResultTokens(messages: readonly Message[]): number {
	let total = 0;
	for (const message of messages) {
		if (message.role === "toolResult") total += estimateToolOutputTokens(message.content).estimatedTokens;
	}
	return total;
}

function continuationCursor(message: ToolResultMessage): string | undefined {
	for (const block of message.content) {
		if (block.type !== "text") continue;
		const start = block.text.indexOf("tr1.");
		if (start < 0) continue;
		const end = block.text.indexOf(".]", start);
		if (end > start) return block.text.substring(start, end);
	}
	return undefined;
}

test("truncated Swarm reports direct the model to smaller pages without exposing an SDK cursor", () => {
	const owner = createToolResultPresentationOwner({ enabled: true, budgetTokens: 1_024 }, SESSION_ID)!;
	const report = { ...toolResult("member"), toolName: "swarm",
		content: [{ type: "text" as const, text: JSON.stringify({ name: "review", text: "检查报告🧪".repeat(450) }) }] };
	const other = { ...report, toolName: "fixture" };
	const context = { contextWindow: 32_768, maxOutputTokens: 4_096 };
	const source = [assistantToolTurn(["member"]), report];
	// A UI admission can precede provider projection. Do not reuse the wrong tool's notice.
	owner.create(other.content, other.toolCallId);
	owner.release();
	for (const view of [owner.projectMessagesForModel(source.slice()), projectContextually(owner, source.slice(), context)]) {
		const message = view[1] as ToolResultMessage;
		assert.equal(continuationCursor(message), undefined);
		assert.match(JSON.stringify(message.content), /read.*name.*offset.*limit/i);
		assert.doesNotMatch(JSON.stringify(message.content), /tr1\./);
		assert.ok(totalToolResultTokens(view) <= 1_024);
	}
	const sdk = owner.create(report.content, report.toolCallId, undefined, report.toolName);
	assert.ok(sdk?.version === 2);
	assert.ok(owner.readContinuation(sdk.continuation.cursor, source).content.length);
	assert.equal(sdk.uiContent?.[0], report.content[0]);
	const copy = structuredClone(sdk);
	assert.equal(getToolResultModelContent(copy, report.content), copy.modelContent);
	owner.release();
	assert.ok(continuationCursor(owner.projectMessagesForModel([other])[0] as ToolResultMessage));
	owner.dispose();
});

test("per-turn budget deterministically bounds 2/4/8 source-ordered results and retries", () => {
	for (const resultCount of [2, 4, 8]) {
		const ids = Array.from({ length: resultCount }, (_, index) => `call-${resultCount}-${index}`);
		const canonical = ids.map((id) => toolResult(id));
		const owner = createToolResultPresentationOwner(
			{ enabled: true, budgetTokens: 1_024 },
			`${SESSION_ID}-${resultCount}`,
		)!;
		for (let index = 0; index < canonical.length; index++) {
			const presentation = owner.create(canonical[index]!.content, canonical[index]!.toolCallId);
			assert.equal(presentation?.version, 1, "each source remains below the per-tool cap");
		}
		const source = [assistantToolTurn(ids), ...canonical];
		const first = projectContextually(owner, source.slice(), {
			contextWindow: 32_768,
			maxOutputTokens: 4_096,
		});
		assert.ok(totalToolResultTokens(first) <= 1_024, `${resultCount} results exceed the turn envelope`);
		for (let index = 1; index < first.length; index++) {
			const cursor = continuationCursor(first[index] as ToolResultMessage);
			assert.ok(cursor, `result ${index} is missing a continuation`);
			const chunk = owner.readContinuation(cursor, source, 128);
			assert.ok(chunk.content.length > 0);
		}
		const scansAfterFirst = owner.counters.fullSourceEstimatorScans;
		const retry = projectContextually(owner, source.slice(), {
			contextWindow: 32_768,
			maxOutputTokens: 4_096,
		});
		assert.deepEqual(retry, first, "retry must not cumulatively deduct the turn budget");
		assert.equal(owner.counters.fullSourceEstimatorScans, scansAfterFirst, "retry must use resident source scans");
		assert.equal(owner.counters.providerReadMisses, 0);
		assert.equal(owner.counters.residentReadHits, resultCount * 2);
		owner.dispose();
	}
});

test("single small results stay byte-for-byte unchanged while one large result keeps both recovery paths", () => {
	const small = toolResult("single-small", 1);
	const smallSource = [assistantToolTurn([small.toolCallId]), small];
	const smallOwner = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 1_024 },
		"single-small-session",
	)!;
	smallOwner.create(small.content, small.toolCallId);
	const smallProjected = projectContextually(smallOwner, smallSource.slice(), {
		contextWindow: 32_768,
		maxOutputTokens: 4_096,
	});
	assert.equal(smallProjected[1], small);
	assert.deepEqual(smallProjected, smallSource);
	smallOwner.dispose();

	const large = toolResult("single-large", 1_000);
	const largeSource = [assistantToolTurn([large.toolCallId]), large];
	const largeOwner = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 1_024 },
		"single-large-session",
	)!;
	const presentation = largeOwner.create(large.content, large.toolCallId);
	assert.ok(presentation);
	assert.equal(presentation.version, 2);
	const largeProjected = projectContextually(largeOwner, largeSource.slice(), {
		contextWindow: 32_768,
		maxOutputTokens: 4_096,
	});
	const cursor = continuationCursor(largeProjected[1] as ToolResultMessage);
	assert.ok(cursor);
	assert.ok(largeOwner.readContinuation(cursor, largeSource, 128).content.length > 0);
	if (presentation.version !== 2) throw new Error("expected a bounded V2 presentation");
	assert.ok(presentation.artifact);
	const artifact = largeOwner.readArtifact(presentation.artifact.id, largeSource);
	assert.equal(artifact.content, large.content);
	largeOwner.dispose();
});

test("context remaining constrains the turn and fails explicitly below the fixed notice", () => {
	const canonical = toolResult("context-call", 40);
	const source = [assistantToolTurn([canonical.toolCallId]), canonical];
	assert.ok(estimateContextTokensFromParts(undefined, source, undefined).tokens + 64 > 150, "the actual request must require projection");
	const owner = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 256 },
		SESSION_ID,
	)!;
	owner.create(canonical.content as ToolResultPresentationContent[], canonical.toolCallId);
	const bounded = projectContextually(owner, source.slice(), {
		contextWindow: 150,
		maxOutputTokens: 64,
	});
	assert.ok(totalToolResultTokens(bounded) < 156);
	assert.ok(continuationCursor(bounded[1] as ToolResultMessage));
	assert.throws(
		() => projectContextually(owner, source.slice(), { contextWindow: 65, maxOutputTokens: 64 }),
		(error: unknown) => error instanceof Error && error.name === "ToolResultContinuationError" && "code" in error && error.code === "budget-too-small",
	);
	assert.equal(owner.counters.activeContextualCoordinators, 0);
	assert.equal(owner.counters.contextualBudgetFailures, 1);
	owner.dispose();
});

test("completion order cannot change source-ordered allocation", () => {
	const ids = ["ordered-a", "ordered-b", "ordered-c", "ordered-d"];
	const canonical = ids.map((id) => toolResult(id));
	const source = [assistantToolTurn(ids), ...canonical];
	const natural = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 1_024 },
		"deterministic-completion-order",
	)!;
	const reversed = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 1_024 },
		"deterministic-completion-order",
	)!;
	for (let index = 0; index < canonical.length; index++) {
		natural.create(canonical[index]!.content, canonical[index]!.toolCallId);
	}
	for (let index = canonical.length - 1; index >= 0; index--) {
		reversed.create(canonical[index]!.content, canonical[index]!.toolCallId);
	}
	const context = { contextWindow: 32_768, maxOutputTokens: 4_096 };
	assert.deepEqual(
		projectContextually(reversed, source.slice(), context),
		projectContextually(natural, source.slice(), context),
	);
	natural.dispose();
	reversed.dispose();
});

test("a later assistant response closes the prior tool turn", () => {
	const first = toolResult("closed-turn-a");
	const second = toolResult("closed-turn-b");
	const completedAssistant: Message = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 4,
	};
	const source: Message[] = [
		assistantToolTurn([first.toolCallId, second.toolCallId]),
		first,
		second,
		completedAssistant,
		{ role: "user", content: "next turn", timestamp: 5 },
	];
	const owner = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 1_024 },
		"closed-turn-budget",
	)!;
	owner.create(first.content, first.toolCallId);
	owner.create(second.content, second.toolCallId);
	const projected = projectContextually(owner, source.slice(), {
		contextWindow: 32_768,
		maxOutputTokens: 4_096,
	});
	assert.equal(projected[1], first);
	assert.equal(projected[2], second);
	assert.equal(owner.counters.contextualBudgetCalls, 0);
	owner.dispose();
});

test("historical projections are charged before current headroom when provider usage is absent", () => {
	const historical = toolResult("historical-no-usage", 4_000);
	const current = toolResult("current-no-usage", 160);
	const completedAssistant: Message = {
		role: "assistant",
		content: [{ type: "text", text: "prior turn complete" }],
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 4,
	};
	const source: Message[] = [
		assistantToolTurn([historical.toolCallId]),
		historical,
		completedAssistant,
		{ role: "user", content: "run the next tool", timestamp: 5 },
		{ ...assistantToolTurn([current.toolCallId]), timestamp: 6 },
		{ ...current, timestamp: 7 },
	];
	const owner = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 256 },
		"historical-no-usage-budget",
	)!;
	owner.create(historical.content, historical.toolCallId);
	owner.create(current.content, current.toolCallId);

	const projected = projectContextually(owner, source.slice(), {
		contextWindow: 1_200,
		maxOutputTokens: 128,
	});
	assert.notEqual(projected[1], historical, "historical result must use its configured projection");
	assert.ok(continuationCursor(projected[1] as ToolResultMessage));
	assert.ok(continuationCursor(projected[5] as ToolResultMessage));
	assert.ok(estimateToolOutputTokens((projected[5] as ToolResultMessage).content).estimatedTokens <= 256);
	assert.equal(owner.counters.contextualBudgetFailures, 0);
	owner.dispose();
});

test("usage-based context estimates count only tools added after the applicable response", () => {
	const assistant = assistantToolTurn(["add-tools"]);
	if (assistant.role !== "assistant") throw new Error("expected assistant fixture");
	assistant.usage.totalTokens = 100;
	const added = toolResult("add-tools", 1);
	added.addedToolNames = ["selected", "selected"];
	added.timestamp = 3;
	const tools: Tool[] = [
		{ name: "ignored", description: "not added", parameters: { type: "object", properties: {} } },
		{ name: "selected", description: "added later", parameters: { type: "object", properties: {} } },
	];
	const estimate = estimateContextTokensFromParts("already included in usage", [assistant, added], tools);
	const selectedToolTokens = Math.ceil(JSON.stringify([tools[1]]).length / 3.5);
	assert.equal(estimate.usageTokens, 100);
	assert.equal(estimate.trailingTokens, estimateMessageTokens(added) + selectedToolTokens);
	assert.equal(estimate.tokens, 100 + estimate.trailingTokens);
});

test("usage-based added-tool estimation scans each trailing result once", () => {
	const assistant = assistantToolTurn(["scan-tools"]);
	if (assistant.role !== "assistant") throw new Error("expected assistant fixture");
	assistant.usage.totalTokens = 100;
	let addedToolNameReads = 0;
	const messages: Message[] = [assistant];
	for (let index = 0; index < 32; index++) {
		const result = toolResult(`scan-${index}`, 1);
		Object.defineProperty(result, "addedToolNames", {
			configurable: true,
			get: () => {
				addedToolNameReads++;
				return undefined;
			},
		});
		messages.push(result);
	}
	const tools: Tool[] = [];
	for (let index = 0; index < 16; index++) {
		tools.push({ name: `tool-${index}`, description: "fixture", parameters: { type: "object", properties: {} } });
	}
	estimateContextTokensFromParts(undefined, messages, tools);
	assert.equal(addedToolNameReads, 32, "trailing messages must not be rescanned for every tool");
});

test("context clone rebinding accepts canonical content once and rejects modification", () => {
	const canonical = toolResult("clone-call");
	const source = [assistantToolTurn([canonical.toolCallId]), canonical];
	assert.ok(estimateContextTokensFromParts(undefined, source, undefined).tokens + 256 > 550, "the clone fixture must actually require a cursor");
	const owner = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 1_024 },
		"contextual-clone",
	)!;
	owner.create(canonical.content, canonical.toolCallId);
	owner.clearProjectionRecords();
	const clone = structuredClone(source);
	const projected = projectContextually(owner, clone, { contextWindow: 550, maxOutputTokens: 256 });
	const cursor = continuationCursor(projected[1] as ToolResultMessage);
	assert.ok(cursor);
	assert.ok(owner.readContinuation(cursor, source, 128).content.length > 0);

	owner.clearProjectionRecords();
	const modified = structuredClone(source);
	const modifiedResult = modified[1] as ToolResultMessage;
	modifiedResult.content[0] = { type: "text", text: `changed-${(modifiedResult.content[0] as { text: string }).text}` };
	const rejected = projectContextually(owner, modified, { contextWindow: 550, maxOutputTokens: 256 });
	const rejectedCursor = continuationCursor(rejected[1] as ToolResultMessage);
	assert.ok(rejectedCursor);
	assert.throws(
		() => owner.readContinuation(rejectedCursor, source, 128),
		(error: unknown) => error instanceof Error && "code" in error && error.code === "stale-cursor",
	);
	owner.dispose();
});

test("model/context changes recompute envelopes without retaining a prior turn deduction", () => {
	const canonical = toolResult("model-switch-call");
	const source = [assistantToolTurn([canonical.toolCallId]), canonical];
	assert.ok(estimateContextTokensFromParts(undefined, source, undefined).tokens + 256 > 550, "the smaller window must genuinely constrain the source");
	const owner = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 1_024 },
		"model-switch-budget",
	)!;
	owner.create(canonical.content, canonical.toolCallId);
	const largeWindow = projectContextually(owner, source.slice(), {
		contextWindow: 32_768,
		maxOutputTokens: 4_096,
	});
	const smallWindow = projectContextually(owner, source.slice(), {
		contextWindow: 550,
		maxOutputTokens: 256,
	});
	assert.ok(totalToolResultTokens(smallWindow) < totalToolResultTokens(largeWindow));
	assert.deepEqual(
		projectContextually(owner, source.slice(), { contextWindow: 32_768, maxOutputTokens: 4_096 }),
		largeWindow,
	);
	assert.equal(owner.counters.activeContextualCoordinators, 0);
	assert.equal(owner.counters.contextualCoordinatorsHighWaterMark, 1);
	owner.dispose();
});

test("blocked images and error results remain bounded without exposing base64", () => {
	const result = toolResult("image-error-call");
	result.isError = true;
	result.content.push({ type: "image", data: "QUJD".repeat(10_000), mimeType: "image/png" });
	const source = [assistantToolTurn([result.toolCallId]), result];
	const owner = createToolResultPresentationOwner(
		{ enabled: true, budgetTokens: 256 },
		"contextual-image-error",
	)!;
	owner.create(result.content, result.toolCallId);
	const imagePolicy = (message: Message): Message => {
		if (message.role !== "toolResult") return message;
		const content: ToolResultMessage["content"] = [];
		for (const block of message.content) {
			content.push(block.type === "image" ? { type: "text", text: "[Image blocked]" } : block);
		}
		return { ...message, content };
	};
	const projected = (owner.projectMessagesForModel as (
		messages: Message[],
		policy: (message: Message) => Message,
		systemPrompt: string | undefined,
		tools: [] | undefined,
		contextWindow: number,
		maxOutputTokens: number,
	) => Message[])(source.slice(), imagePolicy, undefined, undefined, 1_024, 256);
	const providerResult = projected[1] as ToolResultMessage;
	assert.equal(providerResult.isError, true);
	assert.equal(providerResult.content.some((block) => block.type === "image"), false);
	assert.equal(JSON.stringify(providerResult).includes("QUJD"), false);
	assert.ok(totalToolResultTokens(projected) <= 256);
	assert.ok(continuationCursor(providerResult));
	owner.dispose();
});
