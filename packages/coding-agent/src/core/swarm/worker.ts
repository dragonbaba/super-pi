import type { AgentEvent, AgentTool, StreamFn } from "@super-pi/agent-core";
import { Agent } from "@super-pi/agent-core/agent";
import { Type, type Api, type Model } from "@super-pi/ai";
import { SubagentParentClient } from "../files/subagent-parent-client.ts";
import { MAX_ADDRESS_CHARS } from "../tasks/assignment-limits.ts";
import { WORKER_REFRESH_MS } from "../tasks/worker-activity.ts";
import { requestIdSchema, verificationSchema } from "./verification-schema.ts";
import { conclusion } from "./reports.ts";
import { isContextOverflow } from "@super-pi/ai/utils/overflow";
import { assertCheckpointJson, CheckpointCapacityError } from "../tasks/checkpoints.ts";
import { Pending, POST_BYTES, REPAIR_BUSY, REPAIR_PAUSED, STALLED_WORK, boardRejectionMessage, workerMaxRetries, workerTransport,
	type BoardOperation, type ChildPacket, type ParentPacket, type Post, type Result, type WorkerAuth } from "./protocol.ts";

// A worker owns one Agent, one adapter and one sequential workspace proxy. No CLI bootstrap.
async function load(api: Api) {
	switch (api) {
		case "openai-completions": return import("@super-pi/ai/api/openai-completions");
		case "openai-responses": return import("@super-pi/ai/api/openai-responses");
		case "openai-codex-responses": return (await import("@super-pi/ai/api/openai-codex-responses"))
			.createOpenAICodexTransportOwner();
		case "anthropic-messages": return import("@super-pi/ai/api/anthropic-messages");
		case "google-generative-ai": return import("@super-pi/ai/api/google-generative-ai");
		default: throw Error("Unsupported worker provider");
	}
}

// One packet and one send gate per request. Opening the gate alone sends nothing.
let response: Extract<ChildPacket, { op: "progress" }> | undefined;
let progressGate: NodeJS.Timeout | undefined;
let progressDue = false;
let interrupted = false;
function allowProgress(): void { progressDue = true; }
function endResponse(): void {
	clearTimeout(progressGate);
	progressGate = undefined;
	progressDue = false;
	response = undefined;
}
function assistantEnd(event: AgentEvent): boolean {
	if (progressDue && response && event.type === "message_update") {
		const part = event.assistantMessageEvent;
		if ((part.type === "text_delta" || part.type === "thinking_delta" || part.type === "toolcall_delta") && part.delta) {
			progressDue = false;
			progressGate!.refresh();
			response.progress++;
			send(response);
		}
	}
	return event.type === "message_end" && event.message.role === "assistant";
}
function send(packet: ChildPacket): void {
	if (process.connected) process.send!(packet, sent);
}
function sent(error: Error | null): void { if (error) void close(); }
function failed(): void {
	if (!closing) send({ op: "error" });
	void close();
}
let client: SubagentParentClient | undefined;
let adapter: { streamSimple: StreamFn; dispose?(): Promise<void> } | undefined;
let agent: Agent | undefined;
let closing = false, working = false, waiting = false, blocked = false;
let repairing: typeof REPAIR_BUSY | typeof REPAIR_PAUSED | undefined;
let turn = 0, sequence = 0, usage = 0;
let auth: Pending<WorkerAuth> | undefined;
let board: Pending<string> | undefined;
let unsubscribe: (() => void) | undefined;

function report(event: AgentEvent): void {
	if (event.type !== "message_end" || event.message.role !== "assistant") return;
	endResponse();
	if (event.message.usage) send({ op: "usage", id: ++usage, usage: event.message.usage });
}

let shared = false;
let readyNote: string | undefined;
let readyNoteCall: string | undefined;
const stream: StreamFn = async (model: Model<Api>, context, options) => {
	if (closing || auth || !working || !adapter) throw Error("No active Swarm turn");
	options?.signal?.throwIfAborted();
	const pending = auth = new Pending<WorkerAuth>();
	send({ op: "auth", id: ++sequence });
	const grant = await pending.promise;
	options?.signal?.throwIfAborted();
	if (closing) throw Error("Worker stopped");
	response = { op: "progress", id: sequence, progress: 0 };
	progressDue = true;
	progressGate = setTimeout(allowProgress, WORKER_REFRESH_MS).unref();
	// No retries, global environment mutation or credential stored in the Agent's model/history.
	const target = grant.baseUrl ? { ...model, baseUrl: grant.baseUrl } : model;
	const request = { ...options, apiKey: grant.apiKey, headers: grant.headers,
		azureDeploymentName: grant.azureDeploymentName, maxRetries: workerMaxRetries, transport: workerTransport } as const;
	return adapter.streamSimple(target, context, request);
};

async function exchange(action: BoardOperation) {
	if (closing || board || !working) throw Error("No active board");
	const pending = board = new Pending<string>();
	send({ op: "board", id: ++sequence, action });
	const text = await pending.promise;
	return { content: [{ type: "text" as const, text }], details: undefined };
}
const exampleValue = Type.String({ maxLength: POST_BYTES });
const postParameters = Type.Object({
	to: Type.String({ minLength: 1, maxLength: MAX_ADDRESS_CHARS }), kind: Type.Union([Type.Literal("work"), Type.Literal("note"), Type.Literal("blocked"),
		Type.Literal("resolved"), Type.Literal("approval"), Type.Literal("dispute"), Type.Literal("verification_request"), Type.Literal("repair")]),
	text: Type.String({ minLength: 1, maxLength: POST_BYTES }), wait: Type.Optional(Type.Boolean()),
	evidence: Type.Optional(Type.String({ minLength: 1, maxLength: POST_BYTES })),
	counterexample: Type.Optional(Type.Object({ input: exampleValue, expected: exampleValue, actual: exampleValue },
		{ additionalProperties: false, description: "Repair only. Give literal input, expected and observed values. Keep the same spelling for the same facts." })),
	checkId: Type.Optional(Type.String({ ...requestIdSchema,
		description: "Repair only. Instead of counterexample, reference your current failed verification requestId with unchanged inputs." })),
	verification: Type.Optional(verificationSchema),
}, { additionalProperties: false });
const readParameters = Type.Object({ cursor: Type.Optional(Type.String({ maxLength: 36 })) }, { additionalProperties: false });
const postTool: AgentTool<typeof postParameters> = {
	name: "board_post", label: "Board", description: "Authors ready for review send a note to coordinator with wait:true, then end the turn. Notes inform without waking. Use work only for a new peer task. Send blockers to coordinator. If you clear your own blocked issue this turn, send resolved to coordinator explaining how in text before handoff. Notes cannot clear it. Verifiers: for a proven defect send one repair with text and evidence directly to the waiting author now. On recheck, add a new counterexample or checkId. Otherwise the coordinator decides. Use verification_request with verification to coordinator for missing evidence or final tests. End the turn immediately. Defer other findings until recheck. Do not retry or escalate REPAIR_BUSY.",
	parameters: postParameters,
	async execute(id, args) {
		readyNoteCall = undefined;
		// A provider can emit several calls at once. Pair every result, without changing an accepted handoff.
		if (repairing) return { content: [{ type: "text", text: repairing }], details: undefined, terminate: true };
		const post: Post = { to: args.to, kind: args.kind, text: args.text, verification: args.verification,
			evidence: args.evidence, counterexample: args.counterexample, checkId: args.checkId };
		const response = await exchange({ op: "post", post });
		if (response.content[0].text === STALLED_WORK) {
			blocked = true;
			return { ...response, terminate: true };
		}
		if (post.kind === "repair") {
			repairing = response.content[0].text === REPAIR_PAUSED ? REPAIR_PAUSED : REPAIR_BUSY;
			if (repairing === REPAIR_PAUSED) blocked = true;
			else waiting = true;
			return { ...response, terminate: true };
		}
		if (post.kind === "resolved") blocked = false;
		else if (post.kind !== "note" && post.kind !== "work") {
			const receipt = response.content[0].text;
			if (post.kind !== "verification_request" || !receipt.startsWith("{") || !JSON.parse(receipt).status) blocked = true;
		}
		if (args.wait) {
			waiting = true;
			if (post.kind === "note" && post.to === "coordinator") {
				readyNote = post.text;
				readyNoteCall = id;
			}
		}
		return response;
	},
};
const readTool: AgentTool<typeof readParameters> = {
	name: "board_read", label: "Inbox", description: "Read only your own inbox. Acknowledge each page by passing its cursor, even if remaining=0. Otherwise the same page repeats. When the empty response supplies nextVerificationId, use it as verification.requestId for new work only. Do not poll an empty inbox.",
	parameters: readParameters, execute: (_id, args) => exchange({ op: "read", cursor: args.cursor }),
};

async function start(packet: Extract<ParentPacket, { op: "start" }>) {
	if (client) throw Error("Duplicate start");
	const proxy = client = new SubagentParentClient(true);
	const [provider] = await Promise.all([load(packet.model.api), proxy.initialize()]);
	if (closing) { if ("dispose" in provider) await provider.dispose(); return; }
	// This process cannot switch models. The adapter was selected by this exact model's api.
	adapter = provider as typeof adapter;
	const tools: AgentTool[] = Object.values(proxy.definitions());
	shared = packet.shared;
	if (shared) tools.push(postTool, readTool);
	agent = new Agent({ initialState: { model: packet.model, tools, systemPrompt: packet.systemPrompt, thinkingLevel: packet.thinking },
		sessionId: packet.workerId, streamFn: stream, toolExecution: "sequential" });
	unsubscribe = agent.subscribe(report, { filter: assistantEnd });
	send({ op: "ready" });
}

function canRetainHistory(current: Agent): boolean {
	try {
		assertCheckpointJson(current.state.messages, undefined, true);
		return true;
	} catch (error) {
		if (!(error instanceof CheckpointCapacityError)) throw error;
		return false;
	}
}

// A successful handoff can outlive this process. Invalid protocol data must still fail closed.
function handoff(current: Agent, result: Extract<Result, { text: string }>): Result {
	if (shared && !canRetainHistory(current)) result.cold = true;
	return result;
}

function finish(current: Agent): Result {
	const last = current.state.messages.at(-1);
	// Only the provider response can establish overflow. A checkpoint size
	// affects idle retention, never the number of live tool exchanges.
	if (shared && last?.role === "assistant" && isContextOverflow(last, current.state.model?.contextWindow)) {
		return { status: waiting && !blocked ? "waiting" : "blocked", cold: true,
			contextLimit: !waiting && !blocked ? true : undefined,
			text: readyNote ?? "Context full before a final answer. Inspect the workspace and pending checks before continuing." };
	}
	if (repairing && last?.role === "toolResult") {
		if (repairing === REPAIR_PAUSED) return handoff(current, { status: "blocked", text: REPAIR_PAUSED });
		return handoff(current, { status: "waiting", text: "Awaiting repair" });
	}
	if (blocked && last?.role === "toolResult" && last.toolName === "board_post" &&
		last.content[0]?.type === "text" && last.content[0].text === STALLED_WORK) {
		return handoff(current, { status: "blocked", text: STALLED_WORK });
	}
	if (last?.role !== "assistant") return { status: "failed" };
	if (last.stopReason !== "stop") {
		if (last.stopReason !== "error") return { status: "failed" };
		const failure = last.providerFailure, code = last.providerErrorCode, httpStatus = last.providerHttpStatus;
		const prior = current.state.messages.at(-2);
		const afterTools = prior?.role === "toolResult";
		const delivered = afterTools && readyNoteCall !== undefined && prior.toolName === "board_post" &&
			!prior.isError && prior.toolCallId === readyNoteCall;
		const interruption = httpStatus === undefined
			? code === "ECONNRESET" || code === "UND_ERR_SOCKET" || code === "EPIPE"
			: httpStatus === 502 || httpStatus === 503 || httpStatus === 504;
		let resumable: true | undefined, historyLimit: true | undefined;
		// A new prompt inserts a user message. Only a follow-up to a tool in this turn
		// can offer a warm resume. Never replay a request or keep its partial output.
		if (shared && (!waiting || delivered) && !blocked && !repairing && afterTools && failure === "transient" && interruption) {
			current.state.messages.pop();
			if (canRetainHistory(current)) resumable = true;
			else historyLimit = true;
		}
		return { status: failure === "quota" || failure === "rate_limit" ? "quota" : "failed", failure, resumable,
			diagnostic: { transport: workerTransport, maxRetries: workerMaxRetries, httpStatus, code, historyLimit,
				phase: delivered ? "after-ready-note" : afterTools ? "after-tools" : "initial" } };
	}
	const report = conclusion(last.content);
	if (!report.text.trim()) return { status: "failed" };
	return handoff(current, { status: blocked ? "blocked" : waiting ? "waiting" : "done", ...report });
}

async function submit(id: number, prompt: string) {
	const current = agent;
	if (!current || working || id !== ++turn)
		throw Error("Invalid worker turn");
	working = true;
	interrupted = false;
	readyNoteCall = readyNote = undefined;
	waiting = blocked = false;
	repairing = undefined;
	await current.prompt(prompt);
	await current.waitForIdle();
	working = false;
	endResponse();
	if (!closing && interrupted) {
		// Keep completed assistant/tool pairs. A partial response must never become a future tool call.
		const messages = current.state.messages;
		const last = messages.at(-1);
		if (last?.role === "assistant" && (last.stopReason === "aborted" || last.stopReason === "error")) {
			messages.pop();
			readyNoteCall = readyNote = undefined;
			send({ op: "result", id, result: handoff(current, { status: "blocked", interrupted: true,
				text: "Model request interrupted. Check partial work before resuming." }) });
			return;
		}
	}
	if (!closing) send({ op: "result", id, result: finish(current) });
	readyNoteCall = readyNote = undefined;
}

async function close() {
	if (closing) return;
	closing = true;
	endResponse();
	agent?.abort();
	auth?.reject(Error("Stopped")); auth = undefined;
	board?.reject(Error("Stopped")); board = undefined;
	client?.dispose();
	try {
		await agent?.waitForIdle();
		await adapter?.dispose?.();
	} finally {
		unsubscribe?.();
		readyNoteCall = readyNote = undefined;
		agent = adapter = client = unsubscribe = undefined;
		if (process.connected) process.disconnect();
	}
}

function receive(packet: ParentPacket | string) {
	if (typeof packet === "string" || closing) return;
	switch (packet.op) {
		case "start": void start(packet).catch(failed); break;
		case "turn": void submit(packet.id, packet.prompt).catch(failed); break;
		case "interrupt":
			// A response can advance, finish or start a tool before this IPC message arrives.
			if (shared && response && response.id === packet.id && response.progress === packet.progress && !interrupted) {
				interrupted = true;
				agent?.abort();
			}
			break;
		case "auth":
			if (!auth || packet.id !== sequence) return failed();
			auth.resolve(packet.value); auth = undefined;
			break;
		case "board":
			if (!board || packet.id !== sequence) return failed();
			if (packet.rejected) board.reject(Error(boardRejectionMessage(packet.value)));
			else board.resolve(packet.value);
			board = undefined;
			break;
		case "stop": void close(); break;
		default: failed();
	}
}
process.on("message", receive);
process.once("disconnect", close);
