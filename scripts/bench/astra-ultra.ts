import { randomUUID } from "node:crypto";
import { printAstraEvidence } from "./astra-evidence.ts";
import { createOpenAICodexTransportOwner } from "../../packages/ai/src/api/openai-codex-responses.ts";
import { codexStepMode } from "../../packages/ai/src/codex-modes.ts";
import type { AssistantMessage, Context, Model, ProviderHeaders } from "../../packages/ai/src/types.ts";
import { validateToolCall } from "../../packages/ai/src/utils/validation.ts";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.ts";
import { subagentParameters } from "../../packages/extensions/subagent/index.ts";
import { assertAssignments, formatAssignment } from "../../packages/extensions/subagent/assignments.ts";

function text(reply: AssistantMessage): string {
	return reply.content.filter(item => item.type === "text").map(item => item.text).join("").trim();
}

function counts(reply: AssistantMessage) {
	return { effort: reply.providerThinkingLevel, delegation: reply.codexUltraDelegation === true,
		cacheRead: reply.usage.cacheReadReported ? reply.usage.cacheRead : null, input: reply.usage.input, output: reply.usage.output };
}

// Exercise the real schema and provider. Only a separate tool-free inference can execute in this probe.
// No project instructions, child process, workspace grant or local tool execution.
export async function probeUltra(model: Model<"openai-codex-responses">, auth: { apiKey: string; headers?: ProviderHeaders }) {
	const tools = [{ name: "subagent", description: "Ask the read-only scout to return its private test code. Supply agent, task, scope, deliverable, stopCondition and readOnly.",
		parameters: subagentParameters({ maxConcurrent: 1, maxTasks: 1 }) }];
	const context: Context = { tools, messages: [{ role: "user", timestamp: Date.now(),
		content: "Call subagent once in single mode with agent scout and readOnly true. Ask it to echo its test code without any tools. Return just that code after receiving the result." }] };
	const owner = createOpenAICodexTransportOwner();
	const options = { ...auth, transport: "websocket-cached" as const, maxRetries: 0, signal: AbortSignal.timeout(120000),
		fetch: async () => { throw Error("Unexpected HTTP fallback"); } };
	const parent = { ...options, sessionId: randomUUID(), codexMode: "ultra" as const,
		onPayload(payload: unknown) {
			const body = payload as { input: unknown[]; tool_choice?: unknown };
			if (codexStepMode(body.input.at(-1)) !== "ultra") throw Error("Missing guidance");
			body.tool_choice = { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name: "subagent" }] };
			if (context.messages.at(-1)?.role === "toolResult") {
				body.input.push({ role: "developer", content: "Return only the scout code." });
			}
		} };
	try {
		const request = await owner.streamSimple(model, context, parent).result();
		const calls = request.content.filter(item => item.type === "toolCall");
		const call = calls[0];
		if (request.stopReason !== "toolUse" || !request.codexUltraDelegation || request.providerThinkingLevel !== "xhigh" ||
			calls.length !== 1 || call?.name !== "subagent") throw Error("Expected one Ultra call");
		const assignment = validateToolCall(tools, call);
		assertAssignments(assignment);
		if (assignment.agent !== "scout" || assignment.readOnly !== true || assignment.background || assignment.tasks || assignment.chain ||
			assignment.cwd || assignment.resumeTaskId || assignment.checkpoint) throw Error("Expected one read-only scout");
		const code = randomUUID().slice(0, 8);
		const child = await owner.streamSimple(model, {
			systemPrompt: "Your private test code is " + code + ". Return just that code.",
			messages: [{ role: "user", content: formatAssignment(assignment, assignment.task), timestamp: Date.now() }],
		}, { ...options, sessionId: randomUUID(), reasoning: "xhigh" }).result();
		if (child.stopReason !== "stop" || child.providerThinkingLevel !== "xhigh" ||
			child.codexUltraDelegation !== undefined || text(child) !== code) throw Error("Invalid child result");
		context.messages.push(request, { role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: Date.now(),
			content: [{ type: "text", text: text(child) }], isError: false });
		const answer = await owner.streamSimple(model, context, parent).result();
		if (answer.stopReason !== "stop" || !answer.codexUltraDelegation || answer.providerThinkingLevel !== "xhigh" ||
			text(answer) !== code) throw Error("Parent did not return child result");
		return { model: model.id, calls: 1, echoed: true, request: counts(request), child: counts(child), answer: counts(answer) };
	} finally {
		await owner.dispose();
	}
}

async function live() {
	if (process.argv.length !== 3 || process.argv[2] !== "--live") throw Error("Explicit --live required");
	const runtime = await ModelRuntime.create({ modelsPath: null });
	const model = runtime.getModel("openai-codex", "gpt-6.3-astra");
	if (!model || model.baseUrl !== "https://chatgpt.com/backend-api" || !runtime.usesBuiltinOpenAICodex(model) ||
		!runtime.isUsingOAuth(model.provider)) throw Error("Expected built-in subscription");
	const auth = (await runtime.getAuth(model))?.auth;
	if (!auth?.apiKey || (auth.baseUrl && auth.baseUrl !== model.baseUrl)) throw Error("Unexpected route");
	printAstraEvidence(await probeUltra(model as Model<"openai-codex-responses">, { apiKey: auth.apiKey, headers: auth.headers }));
}

if (import.meta.main) live().catch(() => {
	console.error("Ultra probe failed. Requires --live, ChatGPT sign-in, a single scout request and an exact result.");
	process.exitCode = 1;
});
