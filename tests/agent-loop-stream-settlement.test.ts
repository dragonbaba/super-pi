import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { agentLoop, agentLoopContinue, type AgentStreamEvent } from "../packages/agent/src/agent-loop.ts";
import type { AgentContext, AgentLoopConfig, StreamFn } from "../packages/agent/src/types.ts";
import type { AssistantMessage, AssistantMessageEvent, UserMessage } from "../packages/ai/src/types.ts";
import { AssistantMessageEventStream, type EventStream } from "../packages/ai/src/utils/event-stream.ts";

const prompt: UserMessage = { role: "user", content: "fixture", timestamp: 0 };
const assistant: AssistantMessage = {
	role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture", timestamp: 0,
	content: [{ type: "text", text: "ok" }], stopReason: "stop",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((complete) => { resolve = complete; });
	return { promise, resolve };
}

async function collect(stream: AsyncIterable<AgentStreamEvent>) {
	const events: AgentStreamEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

test("agentLoopContinue pairs a blocked tool on abort without changing completed results or replaying", { timeout: 2000 }, async () => {
	const entered = deferred<void>();
	const release = deferred<void>();
	const controller = new AbortController();
	const cause = new Error("blocked tool canceled");
	const dispatched: string[] = [];
	const context: AgentContext = { systemPrompt: "fixture", messages: [prompt], tools: ["complete", "blocked"].map((name) => ({
		name, label: name, description: "fixture", parameters: { type: "object", properties: {} } as never,
		executionMode: "sequential" as const,
		async execute() {
			dispatched.push(name);
			if (name === "blocked") { entered.resolve(); await release.promise; }
			return { content: [{ type: "text" as const, text: `${name} succeeded` }], details: {} };
		},
	})) };
	const config: AgentLoopConfig = { model: { provider: "fixture" } as AgentLoopConfig["model"], convertToLlm: () => [prompt] };
	const calls: AssistantMessage = { ...assistant, stopReason: "toolUse", content: [
		{ type: "toolCall", id: "complete", name: "complete", arguments: {} },
		{ type: "toolCall", id: "blocked", name: "blocked", arguments: {} },
	] };
	let sends = 0;
	const streamFn: StreamFn = () => {
		const response = new AssistantMessageEventStream();
		response.push(++sends === 1 ? { type: "done", reason: "toolUse", message: calls } :
			{ type: "done", reason: "stop", message: assistant });
		return response;
	};
	const run = agentLoopContinue(context, config, controller.signal, streamFn);
	const iteration = collect(run);
	const result = assert.rejects(run.result(), (error) => error === cause);
	await entered.promise;
	try {
		controller.abort(cause);
		const [events] = await Promise.all([iteration, result]);
		assert.equal(events.filter((event) => event.type === "agent_end").length, 1);
		const [completed, blocked] = context.messages.slice(2);
		assert.equal(completed?.role, "toolResult");
		assert.equal(blocked?.role, "toolResult");
		assert.equal(completed.toolCallId, "complete");
		assert.equal(completed.isError, false);
		assert.deepEqual(completed.content, [{ type: "text", text: "complete succeeded" }]);
		assert.equal(blocked.toolCallId, "blocked");
		assert.equal(blocked.isError, true);
		assert.match(JSON.stringify(blocked.content), /unknown.*do not replay/i);
		assert.deepEqual(await agentLoopContinue(context, config, undefined, streamFn).result(), [assistant]);
		assert.deepEqual(context.messages, [prompt, calls, completed, blocked, assistant]);
		release.resolve();
		await nextTurn();
		assert.deepEqual(context.messages, [prompt, calls, completed, blocked, assistant]);
		assert.deepEqual(dispatched, ["complete", "blocked"]);
		assert.equal(sends, 2);
	} finally {
		release.resolve();
	}
});

for (const failure of ["rejected", "aborted"] as const) {
	test(`agentLoopContinue: ${failure} after provider start leaves the same context reusable`, { timeout: 2000 }, async () => {
		const withTool = failure === "rejected";
		let executions = 0;
		const toolCall: AssistantMessage = { ...assistant, stopReason: "toolUse", content: [
			{ type: "toolCall", id: "once", name: "probe", arguments: {} },
		] };
		const context: AgentContext = { systemPrompt: "fixture", messages: [prompt], tools: [{
			name: "probe", label: "probe", description: "fixture", parameters: { type: "object", properties: {} } as never,
			async execute() {
				executions++;
				return { content: [{ type: "text", text: "executed" }], details: {} };
			},
		}] };
		const config: AgentLoopConfig = { model: { provider: "fixture" } as AgentLoopConfig["model"],
			convertToLlm: (messages) => messages as (UserMessage | AssistantMessage)[] };
		const controller = new AbortController();
		const cause = new Error(failure);
		const entered = deferred<void>();
		const release = deferred<void>();
		let sends = 0;
		const streamFn: StreamFn = () => {
			sends++;
			const failedSend = withTool ? 2 : 1;
			if (sends !== failedSend) {
				const response = new AssistantMessageEventStream();
				response.push(sends < failedSend ? { type: "done", reason: "toolUse", message: toolCall } :
					{ type: "done", reason: "stop", message: assistant });
				return response;
			}
			return {
				async *[Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
					yield { type: "start", partial: { ...assistant, content: [] } };
					entered.resolve();
					await release.promise;
					throw cause;
				},
			} as EventStream<AssistantMessageEvent, AssistantMessage>;
		};
		const first = agentLoopContinue(context, config, controller.signal, streamFn);
		const events = collect(first);
		const result = assert.rejects(first.result(), (error) => error === cause);
		await entered.promise;
		if (failure === "aborted") controller.abort(cause);
		else release.resolve();
		try {
			const [delivered] = await Promise.all([events, result]);
			assert.equal(delivered.filter((event) => event.type === "agent_end").length, 1);
			assert.equal(context.messages.length, withTool ? 3 : 1);
			assert.equal(context.messages[0], prompt);
			if (withTool) {
				assert.equal(context.messages[1], toolCall);
				assert.equal(context.messages[2].role, "toolResult");
				assert.equal(context.messages[2].toolCallId, "once");
			}
			const committed = [...context.messages];
			const next = agentLoopContinue(context, config, undefined, streamFn);
			assert.deepEqual(await next.result(), [assistant]);
			assert.deepEqual(context.messages, [...committed, assistant]);
		} finally {
			release.resolve();
		}
		await nextTurn();
		assert.equal(context.messages.at(-1), assistant);
		assert.equal(context.messages.length, withTool ? 4 : 2);
		assert.equal(sends, withTool ? 3 : 2);
		assert.equal(executions, withTool ? 1 : 0);
	});
}

for (const entry of ["agentLoop", "agentLoopContinue"] as const) {
	const start = (config: AgentLoopConfig, context: AgentContext, streamFn: StreamFn, signal?: AbortSignal) =>
		entry === "agentLoop" ? agentLoop([prompt], context, config, signal, streamFn) :
			agentLoopContinue(context, config, signal, streamFn);
	const context = (): AgentContext => ({ systemPrompt: "fixture", messages: entry === "agentLoop" ? [] : [prompt] });
	const config: AgentLoopConfig = { model: { provider: "fixture" } as AgentLoopConfig["model"], convertToLlm: () => [prompt] };
	const deadline = { timeout: 2000 };

	for (const status of ["success", "pre-aborted", "preparing", "rejected"] as const) {
		test(`${entry}: ${status} settles result and iteration without replay`, deadline, async () => {
			const input = context();
			const controller = new AbortController();
			const reason = new Error(`${entry}:${status}`);
			const entered = deferred<void>();
			const release = deferred<string | undefined>();
			let preparations = 0;
			let sends = 0;
			const streamFn: StreamFn = async () => {
				sends++;
				if (status === "rejected" && sends === 1) throw reason;
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: assistant });
				return stream;
			};
			const requestConfig: AgentLoopConfig = { ...config, getApiKey: () => {
				preparations++;
				entered.resolve();
				if (status === "preparing" && preparations === 1) return release.promise;
			} };
			if (status === "pre-aborted") controller.abort(reason);
			const stream = start(requestConfig, input, streamFn, controller.signal);
			const observed: unknown[] = [];
			stream.observeResult({ onResult: (messages) => { observed.push(messages); } });
			const eventsPromise = collect(stream);
			const resultPromise = status === "success" ? stream.result() :
				assert.rejects(stream.result(), (error) => error === reason);
			if (status === "preparing") {
				await entered.promise;
				controller.abort(reason);
			}
			try {
				const [events, result] = await Promise.all([eventsPromise, resultPromise]);
				const terminals = events.filter((event) => event.type === "agent_end");
				assert.equal(terminals.length, 1);
				assert.equal(events.at(-1), terminals[0]);
				if (status === "success") {
					assert.equal(result, terminals[0].messages);
					assert.deepEqual(result, entry === "agentLoop" ? [prompt, assistant] : [assistant]);
				} else {
					assert.equal(terminals[0].error, reason);
					assert.equal(terminals[0].aborted, status !== "rejected");
					await assert.rejects(stream.result(), (error) => error === reason);
				}
				assert.deepEqual(observed, [result]);
				assert.equal(getEventListeners(controller.signal, "abort").length, 0);
			} finally {
				release.resolve(undefined);
			}
			await nextTurn();
			const expectedSends = status === "success" || status === "rejected" ? 1 : 0;
			assert.equal(sends, expectedSends);
			assert.equal(preparations, status === "pre-aborted" ? 0 : 1);
			if (status !== "success") assert.deepEqual(input.messages, context().messages);
			if (status !== "success") {
				const next = start(requestConfig, input, streamFn);
				const [events, result] = await Promise.all([collect(next), next.result()]);
				assert.equal(events.filter((event) => event.type === "agent_end").length, 1);
				assert.deepEqual(result, entry === "agentLoop" ? [prompt, assistant] : [assistant]);
				assert.equal(sends, expectedSends + 1);
			}
		});
	}
}
