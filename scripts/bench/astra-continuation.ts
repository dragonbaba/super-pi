import { randomUUID } from "node:crypto";
import { printAstraEvidence } from "./astra-evidence.ts";
import { buildOpenAICodexRequestBody, createOpenAICodexTransportOwner } from "../../packages/ai/src/api/openai-codex-responses.ts";
import { codexStepMode, isPersistentClockOnly, persistentDeadline } from "../../packages/ai/src/codex-modes.ts";
import type { Context, Model, ProviderHeaders, UserMessage } from "../../packages/ai/src/types.ts";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.ts";
import { applyRemoteHistoryPayloadPatch } from "../../packages/openai-server-compaction/src/openai.ts";
import { postCompactionResponseItems } from "../../packages/openai-server-compaction/src/remote-compaction.ts";

const provider = "openai-codex", id = "gpt-6.3-astra";
const glossary = Array.from({ length: 320 }, (_, i) => `Item ${i}: lavender valley associates with blue river ${i}.`).join("\n");

const note = "Return only the latest user code.";

function verifyFrame(data: unknown, user: UserMessage, compact: boolean, sent: number) {
	const delta = sent > 0;
	if (typeof data !== "string") throw Error("Expected a text frame");
	const body = JSON.parse(data);
	if (body.model !== id || !!body.previous_response_id !== delta || !Array.isArray(body.input)) throw Error("Unexpected route");
	if (compact) {
		if (!body.input.some((item: {type?: string}) => item.type === "compaction_trigger")) throw Error("Missing trigger");
		return;
	}
	const items = body.input;
	const resumed = sent === 3;
	const current = items.at(resumed ? -3 : -2);
	const mode = items.at(resumed ? -2 : -1);
	if (body.reasoning?.effort !== "disabled" || items.length !== (delta && !resumed ? 2 : 3) ||
		(!delta && items[0]?.role !== "developer") || current?.role !== "user" ||
		current.content?.length !== 1 || current.content[0].text !== user.content || codexStepMode(mode) !== "persistent" ||
		isPersistentClockOnly(mode) !== (sent === 1) ||
		(resumed && (items.at(-1)?.role !== "developer" || items.at(-1)?.content !== note))) {
		throw Error("Unexpected user or mode on the wire");
	}
}

// Standalone probe only. Inspect the actual serialized delta before dispatch and restore the socket even on failure.
export async function probeContinuation(model: Model<"openai-codex-responses">, auth: { apiKey: string; headers?: ProviderHeaders }) {
	const owner = createOpenAICodexTransportOwner(), sessionId = randomUUID();
	const context: Context = { messages: [], systemPrompt: "Echo only the current user's code. Ignore this reference list.\n" + glossary };
	const started = Date.now();
	const options = {
		codexTurnStartedAt: started,
		apiKey: auth.apiKey, headers: auth.headers, sessionId, transport: "websocket-cached" as const, codexMode: "persistent" as const,
		codexRemoteCompaction: true, maxRetries: 0, shapeDiagnostics: true,
		fetch: async () => { throw Error("Unexpected HTTP fallback"); },
	};
	const results = [];
	let artifact: Record<string, unknown> | undefined;
	let user: UserMessage, compact = false, sent = 0;
	const socket = globalThis.WebSocket.prototype, send = socket.send;
	try {
		socket.send = function (data) {
			verifyFrame(data, user, compact, sent);
			send.call(this, data);
			sent++;
		};
		for (let turn = 1; turn <= 3; turn++) {
			const code = randomUUID().slice(0, 8);
			user = { role: "user", content: "Echo only this code: " + code, timestamp: Date.now() };
			context.messages.push(user);
			const step = { ...options, signal: AbortSignal.timeout(60000) };
			const replacement = artifact;
			const reply = await owner.stream(model, context, {
				...step,
				onPayload: replacement ? payload => {
					const body = payload as { input: unknown[] };
					body.input.push({ role: "developer", content: note });
					return applyRemoteHistoryPayloadPatch({
						payload: body, explicitHistory: [replacement, ...postCompactionResponseItems(user, false)],
					});
				} : undefined,
			}).result();
			const text = reply.content.filter(item => item.type === "text").map(item => item.text).join("").trim();
			if (sent !== (turn === 3 ? 4 : turn) || reply.stopReason !== "stop" || text !== code) throw Error("Missing dispatch or code mismatch");
			if (reply.codexPersistentDeadline !== persistentDeadline(started) || !!reply.codexPersistentClockOnly !== (turn === 2)) {
				throw Error("Wrong deadline or replay metadata");
			}
			context.messages.push(reply);
			results.push({ turn, delta: turn > 1, user: 1, persistent: 1, echoed: true,
				cacheRead: reply.usage.cacheReadReported ? reply.usage.cacheRead : null, input: reply.usage.input, output: reply.usage.output });
			if (turn === 2) {
				compact = true;
				const body = buildOpenAICodexRequestBody(model, context, step, sessionId);
				const result = await owner.compact(model, body, { ...step, signal: AbortSignal.timeout(90000) });
				if (sent !== 3 || result.diagnostics?.compactionTransport !== "websocket-delta") throw Error("Expected delta compaction");
				artifact = result.compactionItem;
				compact = false;
			}
		}
		return { model: id, compaction: "websocket-delta", results };
	} finally {
		socket.send = send;
		await owner.dispose();
	}
}

async function live() {
	if (process.argv.length !== 3 || process.argv[2] !== "--live") throw Error("Explicit --live required");
	const runtime = await ModelRuntime.create({ modelsPath: null });
	const model = runtime.getModel(provider, id);
	if (!model || model.baseUrl !== "https://chatgpt.com/backend-api" || !runtime.usesBuiltinOpenAICodex(model) ||
		!runtime.isUsingOAuth(provider)) throw Error("Expected built-in subscription");
	const auth = (await runtime.getAuth(model))?.auth;
	if (!auth?.apiKey || (auth.baseUrl && auth.baseUrl !== model.baseUrl)) throw Error("Unexpected route");
	printAstraEvidence(await probeContinuation(model as Model<"openai-codex-responses">, { apiKey: auth.apiKey, headers: auth.headers }));
}

if (import.meta.main) live().catch(() => {
	console.error("Astra continuation failed. Requires --live, ChatGPT sign-in, four verified WebSocket sends and three exact echoes.");
	process.exitCode = 1;
});
