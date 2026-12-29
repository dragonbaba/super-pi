import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { decode, encode } from "../packages/coding-agent/src/core/files/subagent-parent-client.ts";
import { workerEntry, workerEnvironment } from "../packages/coding-agent/src/core/swarm/worker-runtime.ts";
import { workerApis } from "../packages/coding-agent/src/core/swarm/protocol.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

test("Swarm progress forwards primitives without a roster walk or per-event closures", () => {
	const code = readFileSync(new URL("../packages/coding-agent/src/core/swarm/team.ts", import.meta.url), "utf8");
	const source = ts.createSourceFile("team.ts", code, ts.ScriptTarget.Latest, true);
	let publishers = 0;
	function check(node: ts.Node) {
		assert.ok(!ts.isIterationStatement(node, false) && !ts.isNewExpression(node) && !ts.isFunctionLike(node)
			&& !ts.isObjectLiteralExpression(node) && !ts.isArrayLiteralExpression(node));
		if (ts.isCallExpression(node)) assert.equal(node.expression.getText(), "this.activity.update");
		ts.forEachChild(node, check);
	}
	function visit(node: ts.Node) {
		if (ts.isMethodDeclaration(node) && node.name.getText() === "progress" && node.body) {
			check(node.body);
			publishers++;
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	assert.equal(publishers, 1);
});

test("worker event filtering only sends a rate-limited reused pulse without delta snapshots or listener allocation", () => {
	const code = readFileSync(new URL("../packages/coding-agent/src/core/swarm/worker.ts", import.meta.url), "utf8");
	const source = ts.createSourceFile("worker.ts", code, ts.ScriptTarget.Latest, true);
	let filters = 0, subscriptions = 0;
	function check(node: ts.Node) {
		assert.ok(!ts.isNewExpression(node) && !ts.isFunctionLike(node) && !ts.isAwaitExpression(node)
			&& !ts.isObjectLiteralExpression(node) && !ts.isArrayLiteralExpression(node));
		if (ts.isCallExpression(node)) assert.ok(["progressGate!.refresh()", "send(response)"].includes(node.getText()), node.getText());
		ts.forEachChild(node, check);
	}
	function visit(node: ts.Node) {
		if (ts.isFunctionDeclaration(node) && node.name?.text === "assistantEnd" && node.body) {
			check(node.body);
			assert.match(node.body.getText(), /if \(progressDue && response && event.type === "message_update"\)[^]*progressDue = false;[^]*progressGate!.refresh\(\);[^]*send\(response\)/);
			assert.match(node.body.getText(), /event\.type === "message_end" && event\.message\.role === "assistant"/);
			filters++;
		}
		if (ts.isCallExpression(node) && node.expression.getText().endsWith(".subscribe")) {
			assert.equal(node.arguments[0].getText(), "report");
			assert.equal(node.arguments[1].getText(), "{ filter: assistantEnd }");
			subscriptions++;
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	assert.equal(filters, 1);
	assert.equal(subscriptions, 1);
});

test("compiled worker boots with one lazy adapter, no CLI, extensions, local tools or inherited credentials", { timeout: 45_000 }, async t => {
	const owned = createOwnedTaskFixture("swarm-worker-");
	t.after(() => owned.cleanup());
	assert.deepEqual(Object.keys(workerEnvironment()).sort(), ["SystemRoot", "TEMP", "TMP", "TMPDIR"]);
	for (const api of workerApis) {
		const file = join(owned.root, api + ".json");
		const hook = [
			'import { registerHooks } from "node:module";',
			'import { writeFileSync } from "node:fs";',
			'const seen = []; registerHooks({load(url, ctx, next) {',
			'if (url.startsWith("file:")) seen.push(new URL(url).pathname); return next(url, ctx); }});',
			'process.on("exit", () => writeFileSync(' + JSON.stringify(file) + ', JSON.stringify(seen)));',
		].join("\n");
		const proc = fork(workerEntry, [], { env: workerEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: ["--import", "data:text/javascript," + encodeURIComponent(hook)] });
		const exit = once(proc, "close");
		const terminate = () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); };
		t.signal.addEventListener("abort", terminate, { once: true });
		try {
			let ready = false;
			proc.on("message", packet => {
				if (typeof packet === "string") {
					const { id } = decode(packet);
					proc.send(encode({ id, ok: true, profile: { mode: "host-write", cwd: owned.root }, tools: [] }));
				} else {
					ready = (packet as { op: string }).op === "ready";
					if (proc.connected) proc.send({ op: "stop" });
				}
			});
			proc.send({ op: "start", model: { api, id: "fixture", provider: "fixture" }, workerId: "test",
				shared: false, systemPrompt: "audit", thinking: "off" });
			assert.equal((await exit)[0], 0, api);
			assert.ok(ready, api);
			const loaded: string[] = JSON.parse(readFileSync(file, "utf8"));
			const adapters = workerApis.filter(name => loaded.some(url => url.endsWith("/api/" + name + ".js")));
			assert.deepEqual(adapters, [api]);
			assert.ok(loaded.some(url => url.endsWith("/files/subagent-parent-client.js")));
			const hostModules = /\/(?:tui|jiti|mcp|interactive|extensions|harness|core\/tools)\/|\/(?:cli|sdk|agent-session|subagent-execution)\.js$/i;
			assert.deepEqual(loaded.filter(url => hostModules.test(url)), []);
		} finally {
			t.signal.removeEventListener("abort", terminate);
			terminate();
		}
	}
});

test("compiled worker retains long UTF-8 reports and only releases oversized idle history", { timeout: 45_000 }, async t => {
	const owned = createOwnedTaskFixture("swarm-handoff-");
	t.after(() => owned.cleanup());
	for (const scenario of ["report", "bytes", "messages", "long", "approval", "resolved", "still-blocked"]) {
		const resolution = scenario === "resolved" || scenario === "still-blocked";
		const posts = resolution ? 2 : scenario === "report" ? 0 : scenario === "bytes" ? 58 : scenario === "messages" ? 63 : 65;
		const kind = resolution ? 'n === 1 ? "blocked" : "' + (scenario === "resolved" ? "resolved" : "note") + '"' :
			scenario === "approval" ? '"approval"' : '"note"';
		const hook = `
			let n = 0;
			globalThis.fetch = async () => {
				const posts = ${posts};
				const tool = n++ < posts;
				const delta = tool ? { content: "x".repeat(${scenario === "bytes" ? 19000 : 1}), tool_calls: [
					{ index: 0, id: "id"+n, type: "function", function: { name: "board_post",
						arguments: JSON.stringify({ to:"coordinator",kind:${kind},text:"ok",wait:${scenario === "messages" || scenario === "bytes"} }) } }
				] } : { content: "测".repeat(1735) + "!" };
				const data = { id: "offline", choices: [{index:0,delta,finish_reason:tool?"tool_calls":"stop"}],
					usage: {prompt_tokens:128,completion_tokens:4,total_tokens:132} };
				return new Response("data: " + JSON.stringify(data) + "\\n\\ndata: [DONE]\\n\\n",
					{ headers: {"content-type":"text/event-stream"} });
			};`;
		const result = await runWorker(t.signal, owned.root, hook, "openai-completions", posts);
		assert.ok("text" in result);
		assert.equal(result.contextLimit, undefined);
		assert.equal(result.status, scenario === "approval" || scenario === "still-blocked" ? "blocked" :
			scenario === "bytes" || scenario === "messages" ? "waiting" : "done");
		assert.equal(Buffer.byteLength(result.text), 5206);
		assert.equal(result.cold, scenario === "bytes" ? true : undefined);
	}
});

async function runWorker(signal: AbortSignal, root: string, hook: string, api = "openai-completions", expectedPosts?: number,
	pulses?: unknown[]) {
	const account = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64");
	const apiKey = api === "openai-codex-responses" ? "fixture." + account + ".fixture" : "offline-fixture";
	const proc = fork(workerEntry, [], { env: workerEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"],
		execArgv: ["--import", "data:text/javascript," + encodeURIComponent(hook)] });
	const exit = once(proc, "close");
	const terminate = () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); };
	signal.addEventListener("abort", terminate, { once: true });
	try {
		let result: import("../packages/coding-agent/src/core/swarm/protocol.ts").Result | undefined;
		let posts = 0;
		proc.on("message", packet => {
			if (typeof packet === "string") {
				const { id } = decode(packet);
				proc.send(encode({ id, ok: true, profile: { mode: "host-write", cwd: root }, tools: [] }));
				return;
			}
			const m = packet as import("../packages/coding-agent/src/core/swarm/protocol.ts").ChildPacket;
			if (m.op === "ready") proc.send({ op: "turn", id: 1, prompt: "check" });
			if (m.op === "auth") proc.send({ op: "auth", id: m.id, value: { apiKey } });
			if (m.op === "progress") pulses?.push(m);
			if (m.op === "board") {
				posts++;
				proc.send({ op: "board", id: m.id, value: "ok", rejected: false });
			}
			if (m.op === "result") { result = m.result; proc.send({ op: "stop" }); }
		});
		proc.send({ op: "start", model: { api, id: "fixture", provider: "fixture",
			baseUrl: "http://127.0.0.1:1", input: ["text"], maxTokens: 8192, contextWindow: 2_000_000,
			cost: {input:0,output:0,cacheRead:0,cacheWrite:0} }, workerId: "test", shared: true, systemPrompt: "audit", thinking: "off" });
		assert.equal((await exit)[0], 0);
		if (expectedPosts !== undefined) assert.equal(posts, expectedPosts);
		assert.ok(result);
		return result;
	} finally {
		signal.removeEventListener("abort", terminate);
		terminate();
	}
}

test("Codex SSE delivers all deltas with one content-free pulse per burst and no reset replay", async t => {
	const owned = createOwnedTaskFixture("swarm-pulse-");
	t.after(() => owned.cleanup());
	const pulses: unknown[] = [];
	const hook = `
		let requests = 0;
		globalThis.fetch = async () => {
			if (++requests !== 1) process.exit(90);
			const frame = value => 'data: ' + JSON.stringify(value) + '\\n\\n';
			const item = { type:"message", id:"output", role:"assistant", content:[] };
			const start = frame({type:"response.output_item.added",output_index:0,item});
			const chunk = frame({type:"response.output_text.delta",output_index:0,delta:"x"});
			item.content.push({type:"output_text",text:"x".repeat(1000),annotations:[]});
			const end = frame({type:"response.output_item.done",output_index:0,item}) +
				frame({type:"response.completed",response:{id:"test",status:"completed",output:[item]}});
			return new Response(start + chunk.repeat(1000) + end,{headers:{"content-type":"text/event-stream"}});
		};`;
	const result = await runWorker(t.signal, owned.root, hook, "openai-codex-responses", 0, pulses);
	assert.equal(result.status, "done");
	assert.equal(result.text, "x".repeat(1000));
	assert.deepEqual(pulses, [{ op: "progress", id: 1, progress: 1 }]);
	const reset = `
		let calls = 0;
		globalThis.fetch = async () => {
			if (++calls !== 1) process.exit(91);
			throw Object.assign(new Error("connection reset"), { code:"ECONNRESET" });
		};`;
	const failed = await runWorker(t.signal, owned.root, reset, "openai-codex-responses", 0, pulses);
	assert.equal(failed.status, "failed");
	assert.equal(failed.failure, "transient");
	assert.equal(failed.diagnostic?.code, "ECONNRESET");
	assert.equal(pulses.length, 1);
});

test("compiled workers classify structured HTTP and stream failures without retrying or returning raw errors", { timeout: 45_000 }, async t => {
	const owned = createOwnedTaskFixture("swarm-errors-");
	t.after(() => owned.cleanup());
	const cases = [
		["openai-completions", 400, { message: "private 14296" }, "request"],
		["openai-completions", 400, { type: "rate_limit", message: "private" }, "rate_limit"],
		["openai-completions", 429, { message: "private" }, "rate_limit"],
		["openai-completions", 429, { code: "insufficient_quota", message: "private" }, "quota"],
		["openai-completions", 503, { message: "private 429" }, "transient"],
		["openai-responses", 401, { message: "private" }, "auth"],
		["openai-responses", 200, { code: "rate_limit_exceeded", message: "private" }, "rate_limit"],
		["openai-codex-responses", 429, { type: "usage_limit_reached", message: "private" }, "quota"],
		["openai-codex-responses", 503, { code: "private-id", message: "private" }, "transient"],
		["anthropic-messages", 400, { type: "rate_limit_error", message: "private" }, "rate_limit"],
		["anthropic-messages", 200, { type: "overloaded_error", message: "private" }, "transient"],
		["google-generative-ai", 429, { code: 429, status: "RESOURCE_EXHAUSTED", message: "private" }, "rate_limit"],
	] as const;
	for (const [api, status, error, failure] of cases) {
		const body = status !== 200 ? JSON.stringify({ error }) : api === "anthropic-messages"
			? "event: error\ndata: " + JSON.stringify({ type: "error", error }) + "\n\n"
			: "data: " + JSON.stringify({ type: "response.failed", response: { status: "failed", error } }) + "\n\n";
		const hook = `
			let requests = 0;
			globalThis.fetch = async () => {
				if (++requests !== 1) process.exit(90);
				return new Response(${JSON.stringify(body)}, {status:${status},
					headers:{"content-type":"${status === 200 ? "text/event-stream" : "application/json"}"}});
			};`;
		const result = await runWorker(t.signal, owned.root, hook, api);
		assert.ok(result && (result.status === "failed" || result.status === "quota"));
		assert.equal(result.status, failure === "rate_limit" || failure === "quota" ? "quota" : "failed");
		assert.equal(result.failure, failure, api + " " + status);
		assert.equal(result.diagnostic?.transport, "sse");
		assert.equal(result.diagnostic.maxRetries, 0);
		assert.equal(result.diagnostic.phase, "initial");
		assert.equal(result.resumable, undefined);
		if (status >= 400) assert.equal(result.diagnostic.httpStatus, status, api);
		if (status === 200) assert.equal(result.diagnostic.code, "type" in error ? error.type : error.code);
		assert.doesNotMatch(JSON.stringify(result), /private/);
	}
});

for (const wait of [false, true]) test("Codex SSE reset after a note offers recovery without a third request, wait=" + wait, async t => {
	const owned = createOwnedTaskFixture("swarm-codex-reset-");
	t.after(() => owned.cleanup());
	const call = { id: "fc_test", type: "function_call", call_id: "completed-1", name: "board_post",
		arguments: JSON.stringify({ to: "coordinator", kind: "note", text: "sent once", wait }) };
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
		{ type: "response.function_call_arguments.delta", output_index: 0, delta: call.arguments },
		{ type: "response.output_item.done", output_index: 0, item: call },
		{ type: "response.completed", response: { id: "first", status: "completed", output: [call] } },
	];
	const hook = `
		let requests = 0;
		globalThis.fetch = async () => {
			if (++requests === 1) return new Response(${JSON.stringify(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""))},
				{headers:{"content-type":"text/event-stream"}});
			if (requests !== 2) process.exit(91);
			throw Object.assign(new Error("connection reset"), {code:"ECONNRESET"});
		};`;
	const result = await runWorker(t.signal, owned.root, hook, "openai-codex-responses", 1);
	assert.ok(result.status === "failed" && result.resumable);
	assert.equal(result.diagnostic?.code, "ECONNRESET");
	assert.equal(result.diagnostic.phase, wait ? "after-ready-note" : "after-tools");
});

test("a transient error cannot bypass pending decisions, a different last tool, or history capacity", async t => {
	const owned = createOwnedTaskFixture("swarm-guard-");
	t.after(() => owned.cleanup());
	for (const scenario of ["blocked", "other", "capacity"]) {
		const post = (index: number, kind: string, wait: boolean) => ({ index, id: "call" + index, type: "function",
			function: { name: "board_post", arguments: JSON.stringify({ to: "coordinator", kind, text: "done", wait }) } });
		const calls = [post(0, scenario === "blocked" ? "blocked" : "note", true)];
		if (scenario === "other") calls.push(post(1, "note", false));
		const hook = `
			let requests = 0;
			globalThis.fetch = async () => {
				if (++requests === 2) return new Response("unavailable", {status:503});
				if (requests !== 1) process.exit(91);
				const delta = {content:"x".repeat(${scenario === "capacity" ? 1100000 : 1}),tool_calls:${JSON.stringify(calls)}};
				return new Response("data: " + JSON.stringify({id:"fixture",choices:[{index:0,delta,finish_reason:"tool_calls"}]}) + "\\n\\ndata: [DONE]\\n\\n",
					{ headers:{"content-type":"text/event-stream"} });
			};`;
		const result = await runWorker(t.signal, owned.root, hook, "openai-completions", calls.length);
		assert.ok(result.status === "failed" && !result.resumable, scenario);
		assert.equal(result.diagnostic?.httpStatus, 503);
		assert.equal(result.diagnostic.historyLimit, scenario === "capacity" ? true : undefined);
		assert.equal(result.diagnostic.phase, scenario === "capacity" ? "after-ready-note" : "after-tools");
	}
});

test("a provider outage after a board post neither repeats the tool nor replays its follow-up", async t => {
	const owned = createOwnedTaskFixture("swarm-after-post-");
	t.after(() => owned.cleanup());
	const call = { index: 0, id: "first", type: "function", function: { name: "board_post",
		arguments: JSON.stringify({ to: "coordinator", kind: "note", text: "once" }) } };
	const data = { id: "offline", choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] };
	const hook = (status: number) => `
		let requests = 0;
		globalThis.fetch = async () => {
			if (++requests === 1) return new Response(${JSON.stringify("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n")},
				{headers:{"content-type":"text/event-stream"}});
			if (requests !== 2) process.exit(91);
			if (!${status}) throw Object.assign(new Error("local fixture"), {code:"ECONNRESET"});
			return new Response("unavailable", {status:${status}});
		};`;
	for (const httpStatus of [502, 503, 504]) {
		assert.deepEqual(await runWorker(t.signal, owned.root, hook(httpStatus), "openai-completions", 1),
			{ status: "failed", failure: "transient", resumable: true,
				diagnostic: { transport: "sse", maxRetries: 0, httpStatus, phase: "after-tools" } });
	}
	assert.deepEqual(await runWorker(t.signal, owned.root, hook(0), "openai-completions", 1),
		{ status: "failed", failure: "transient", diagnostic: { transport: "sse", maxRetries: 0, code: "ECONNRESET", phase: "after-tools" }, resumable: true });
	for (const status of [400, 429, 500]) {
		const result = await runWorker(t.signal, owned.root, hook(status), "openai-completions", 1);
		assert.ok(result.status === "failed" || result.status === "quota");
		assert.equal(result.resumable, undefined);
	}
});
