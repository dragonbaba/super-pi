import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { ALPHA_MODEL, alphaModelRuntime, alphaSession } from "./helpers/alpha-session.ts";
import { alphaMessage, finalStream } from "./helpers/alpha-stream.ts";
import { loadSwarmPool, modelIdentity, saveSwarmPool } from "../packages/coding-agent/src/core/swarm/pool.ts";
import { Pending } from "../packages/coding-agent/src/core/swarm/protocol.ts";

const settings = { compaction: { enabled: false }, retry: { enabled: false },
	executionPermissions: { rules: [{ tool: "*", decision: "allow" }] } };
function call(index: number, args: Record<string, unknown>, name = "swarm") {
	const msg = alphaMessage([{ type: "toolCall", name, id: "control-" + index, arguments: args }]);
	msg.stopReason = "toolUse";
	return finalStream(msg);
}
function response(text: string) {
	return finalStream(alphaMessage([{ type: "text", text }]));
}
test("Swarm TUI commands maintain a fixed tool schema, saved endpoint choices and one status slot", async t => {
	const second = { ...ALPHA_MODEL, id: "second-private-model" };
	const descriptions: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		descriptions.push(context.tools?.find(tool => tool.name === "swarm")?.description ?? "");
		return response("ok");
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, second];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const ui = f.internal, submit = ui.defaultEditor.onSubmit;
	const status = () => ui.footerDataProvider.getExtensionStatuses().get("swarm");
	const pool = await f.session.swarmModelSelection();
	assert.deepEqual(pool.enabledModelIds, ["fixture/alpha-fixture"]);
	pool.save(["fixture/second-private-model"]);
	assert.equal(loadSwarmPool(join(f.root, "agent"))?.[0].identity, modelIdentity(second));
	assert.throws(() => pool.save(null), /changed/);
	await submit("/swarm");
	assert.equal(status(), "Swarm · ready");
	const schema = JSON.stringify(f.session.getToolDefinition("swarm")!.parameters);
	assert.doesNotMatch(schema, /second-private-model|fixture|route-/);
	assert.match(schema, /verify/);
	await submit("/swarm explore example");
	await submit("/swarm verify");
	assert.equal(descriptions.length, 2);
	assert.equal(descriptions[0], descriptions[1]);
	const guidance = descriptions[0];
	assert.match(guidance, /^Top-level.*invoke swarm directly outside CodeMode.*tools.*ALL_TOOLS/i);
	assert.match(guidance, /explore.*blind.*facts.*scope.*acceptance criteria/i);
	assert.match(guidance, /hypothes.*different methods.*counterexample/i);
	assert.match(guidance, /reveal.*evidence.*caller.*assumption/i);
	assert.match(guidance, /verify.*shared verifier.*verification_request.*verify\(requestId,commands\)/i);
	assert.match(guidance, /unless.*user.*asks.*member names.*route-.*workerId.*blindGroup/i);
	assert.doesNotMatch(guidance, /second-private-model|fixture/);
	assert.equal(JSON.stringify(f.session.getToolDefinition("swarm")!.parameters), schema);
	await submit("/swarm stop");
	assert.equal(status(), undefined);
	assert.equal(f.session.getToolDefinition("swarm"), undefined);
	await submit("/swarm models");
	assert.equal(f.session.interactiveSwarm, undefined);
	assert.match(ui.editorContainer.render(140).join("\n"), /Swarm 模型池/);
});

test("only active Swarm advertises the direct call and a refused CodeMode call can recover at top level", async t => {
	const prompts: string[] = [], gateways: string[] = [], results: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		prompts.push(context.systemPrompt ?? "");
		gateways.push(context.tools?.find(tool => tool.name === "codemode")?.description ?? "");
		const last = context.messages.at(-1);
		if (last?.role === "toolResult") results.push(JSON.stringify(last.content));
		switch (prompts.length) {
			case 2: return call(2, { code: `
				text("nested=" + ("swarm" in tools) + ";listed=" + ALL_TOOLS.some(x => x.toolName === "swarm"));
				text(await describeTools(["swarm"]));
			` }, "codemode");
			case 3: return call(3, { code: 'await callTool("swarm", {action:"models"})' }, "codemode");
			case 4: return call(4, { action: "models" });
			default: return response("ok");
		}
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const submit = f.internal.defaultEditor.onSubmit;
	await f.session.prompt("before");
	await submit("/swarm explore example");
	await submit("/swarm stop");
	await f.session.prompt("after");
	assert.equal(prompts.length, 6);
	assert.ok(gateways[0] && gateways.every(text => text === gateways[0]));
	assert.doesNotMatch(gateways[0], /\bswarm\b/i);
	assert.doesNotMatch(prompts[0], /invoke swarm/i);
	assert.equal(prompts[5], prompts[0]);
	assert.match(results[0], /nested=false;listed=false.*TOOL_DIRECT_ONLY.*swarm/);
	assert.match(results[1], /not_executed.*TOOL_DIRECT_ONLY.*exit CodeMode.*top-level schema/i);
	assert.match(results[2], /routes/);
	assert.match(prompts[1], /invoke swarm directly outside CodeMode.*tools.*ALL_TOOLS/i);
	const receipts = f.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.swarmCallEntryId);
	assert.equal(receipts.length, 1);
});

test("Swarm controls explain action-specific fields and cursor recovery at the model boundary", async t => {
	const inputs = [{ action: "read", name: "a", cursor: "0" }, { action: "read", cursor: "0" },
		{ action: "reveal", name: "a" }, { action: "status", name: "a" }, { action: "status" }];
	const results: string[] = [];
	let turn = 0;
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.content[0]?.type === "text") results.push(last.content[0].text);
		return turn < inputs.length ? call(turn, inputs[turn++]) : response("ok");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm explore fields");
	assert.match(results[0], /read.*name.*requestId.*cursor/i);
	assert.match(results[1], /cursor.*without/i);
	assert.match(results[2], /reveal.*blindGroup/);
	assert.match(results[3], /status.*alone/);
	assert.deepEqual(JSON.parse(results[4]).blindGroups, []);
});

test("interruption holds a coalesced wake through inspection until an explicit task, after the tool pair", async t => {
	let turn = 0;
	const runtime = alphaModelRuntime(() => ++turn === 1 ? call(turn, { action: "status" }) : response("summary"));
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const submit = f.internal.defaultEditor.onSubmit;
	await submit("/swarm");
	const gate = f.session.interactiveSwarm!.wake;
	await f.session.abort();
	gate.raise("quiet", "1");
	gate.raise("route", "worker");
	await submit("/swarm");
	await tick();
	assert.equal(turn, 0);
	assert.equal(gate.snapshot().length, 2);
	await submit("/swarm verify check");
	await tick();
	await f.session.waitForIdle();
	assert.equal(turn, 2);
	assert.equal(gate.snapshot().length, 0);
	const roles = [];
	for (const entry of f.sessionManager.getBranch()) {
		if (entry.type === "message") roles.push(entry.message.role);
		if (entry.type === "custom_message" && entry.customType === "swarm-coordinator") {
			assert.equal(entry.display, false);
			assert.match(String(entry.content), /quiet.*route/);
			assert.match(String(entry.content), /evidence.*uncertaint.*unless.*user.*asks/i);
			roles.push("custom");
		}
	}
	assert.deepEqual(roles.slice(-5), ["user", "assistant", "toolResult", "custom", "assistant"]);
	assert.doesNotMatch(f.internal.chatContainer.render(150).join("\n"), /Private Swarm|worker/);
	await submit("/swarm stop");
});

test("explore waits for both isolated submissions, then delivers one private barrier and reveal", { timeout: 25_000 }, async t => {
	const second = new Pending<void>(), release = new Pending<void>(), revealed = new Pending<void>();
	const requests: string[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const data of req) body += data;
		const n = requests.push(body);
		if (n === 2) { second.resolve(); await release.promise; }
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "blind-" + n,
			choices: [{ index: 0, delta: { content: "sealed-answer-" + n }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { release.resolve(); server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "reader",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const members = ["layout", "render"].map(name => ({ name, capability: "observer", visibility: "blind",
		blindGroup: "first", route: "inspect", scope: "TUI", charter: "compare", brief: "inspect\n\t" + name,
		deliverable: "claim", stopCondition: "evidence" }));
	let turn = 0, receipt = "", wake = "";
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (turn === 1 && last?.role === "toolResult" && last.content[0]?.type === "text") receipt = last.content[0].text;
		if (turn === 2) wake = JSON.stringify(last?.content);
		switch (++turn) {
			case 1: return call(turn, { action: "spawn", members });
			case 2: return response("started");
			case 3: return call(turn, { action: "reveal", blindGroup: "first" });
			default: revealed.resolve(); return response("conclusion");
		}
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "inspect", identity: modelIdentity(model), allowedUses: ["observer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const submit = f.internal.defaultEditor.onSubmit;
	await submit("/swarm explore rendering");
	const team = f.session.interactiveSwarm!;
	await second.promise;
	assert.equal(turn, 2);
	const { accepted, guidance } = JSON.parse(receipt);
	assert.deepEqual(accepted.map((item: { name: string }) => item.name), ["layout", "render"]);
	assert.ok(accepted.every((item: { workerId: string }) => item.workerId));
	assert.match(guidance, /accepted.*completion.*end.*turn.*wake/i);
	assert.match(guidance, /do not poll.*announce.*member.*route.*group/i);
	assert.equal(team.outcome("layout"), undefined);
	assert.ok(requests.every(body => body.includes("inspect\\n\\t")));
	assert.throws(() => team.reveal("first"), /not ready/);
	assert.doesNotMatch(requests[1], /sealed-answer|board_post|board_read/);
	release.resolve();
	await team.waitForIdle();
	await revealed.promise;
	await f.session.waitForIdle();
	await tick();
	assert.equal(turn, 4);
	assert.match(wake, /evidence.*uncertaint.*unless.*user.*asks.*barrier/i);
	assert.equal(team.outcome("render")?.text, "sealed-answer-2");
	assert.doesNotMatch(f.internal.chatContainer.render(150).join("\n"), /sealed-answer|Private Swarm|workerId|do not poll/i);
	await submit("/swarm stop");
});

for (const scenario of ["stable", "changed", "prefix", "subdirectory"]) test("interactive verifier hands off once and keeps chat clean: " + scenario, { timeout: 25_000 }, async t => {
	const changed = scenario === "changed";
	const nested = scenario === "subdirectory";
	const commands = [{ tool: "bash", cwd: nested ? "agent" : ".", command: (changed ? "echo changed > candidate.txt && " : "") +
		"echo checked >> executions.txt && echo proof-from-parent" }];
	const spec = { requestId: "unit-check", commands, inputs: ["candidate.txt"], purpose: "measure", expectedCheck: "completion" };
	const requests: any[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const data of req) body += data;
		requests.push(JSON.parse(body));
		const n = requests.length;
		const tool = n === 1 ? ["board_post", { kind: "verification_request", to: "coordinator", text: "pending", verification: spec }] :
			n === 3 ? ["board_read", {}] : undefined;
		const delta = tool ? { tool_calls: [{ index: 0, id: "control" + n, type: "function",
			function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : { content: n === 2 ? "waiting" : "private-conclusion" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "turn-" + n, choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "worker",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const member = { name: "fact-check", capability: "verifier", visibility: "shared", route: "reviewer",
		scope: "candidate.txt", charter: "verify", brief: "inspect", deliverable: "report", stopCondition: "one check" };
	const verify = { action: "verify", requestId: spec.requestId, commands };
	let turn = 0;
	const awakened = new Pending<void>();
	const runtime = alphaModelRuntime(() => {
		switch (++turn) {
			case 1: return call(turn, { action: "spawn", members: [member] });
			case 2: return response("dispatched");
			case 3: return call(turn, { action: "read" });
			case 4: case 5: return call(turn, verify);
			case 6: awakened.resolve(); return response("checked");
			case 7: return call(turn, { action: "read", name: member.name });
			case 8: return call(turn, { action: "status" });
			default: return response("final report");
		}
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const config = scenario === "prefix" || nested ? { ...settings, shellCommandPrefix: "echo prefix-applied" } : settings;
	const f = await alphaSession({ settings: config, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	writeFileSync(join(f.root, "candidate.txt"), "candidate");
	saveSwarmPool(join(f.root, "agent"), [{ id: "reviewer", identity: modelIdentity(model), allowedUses: ["verifier"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const submit = f.internal.defaultEditor.onSubmit;
	await submit("/swarm verify candidate");
	const team = f.session.interactiveSwarm!;
	await team.waitForIdle();
	await tick();
	assert.ok(turn >= 3, JSON.stringify(team.summary()));
	await awakened.promise;
	await f.session.waitForIdle();
	await team.waitForIdle();
	await tick();
	await f.session.waitForIdle();
	assert.equal(turn, 9);
	const history = f.sessionManager.getBranch();
	const status = history.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "control-8");
	assert.ok(status?.type === "message" && status.message.role === "toolResult" && status.message.content[0].type === "text");
	const totals = JSON.parse(status.message.content[0].text).usage;
	assert.equal(totals.length, 1);
	assert.equal(totals[0].route, "reviewer");
	assert.equal(totals[0].totalTokens, 44);
	assert.equal(history.filter(e => e.type === "usage").length, 4);
	const { result } = team.checkStatus(spec.requestId);
	if (nested) {
		assert.equal(result?.status, "blocked");
		assert.equal(result.checks[0].exitCode, null);
		assert.match(result.checks[0].output, /SHELL_CWD_UNSUPPORTED/);
		assert.equal(existsSync(join(f.root, "executions.txt")), false);
		assert.equal(existsSync(join(f.root, "agent", "executions.txt")), false);
		assert.match(f.internal.chatContainer.render(150).join("\n"), /Verification was blocked/);
		await submit("/swarm stop");
		return;
	}
	assert.equal(result?.status, changed ? "stale" : "unverified", JSON.stringify(result));
	assert.equal(result?.inputDigest === result?.endDigest, !changed);
	assert.equal(result?.checks[0].exitCode, 0);
	if (scenario === "prefix") assert.match(result.checks[0].output, /prefix-applied/);
	assert.equal(result?.endEpoch, 1);
	assert.equal(readFileSync(join(f.root, "executions.txt"), "utf8").trim(), "checked");
	assert.equal(requests.length, 4);
	assert.doesNotMatch(JSON.stringify(requests[0].tools), /"name":"bash"|"name":"powershell"/);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /proof-from-parent/);
	assert.equal(team.outcome(member.name)?.text, "private-conclusion");
	assert.match(f.internal.footerDataProvider.getExtensionStatuses().get("swarm"), /1 done/);
	const rows = f.internal.chatContainer.render(150).join("\n");
	assert.doesNotMatch(rows, /private-conclusion|proof-from-parent|unit-check|Private Swarm|workerId|fact-check/);
	assert.match(rows, /final report/);
	await submit("/swarm stop");
	f.internal.chatContainer.clear();
	f.internal.renderSessionEntries(history);
	assert.doesNotMatch(f.internal.chatContainer.render(150).join("\n"), /private-conclusion|proof-from-parent|unit-check|Private Swarm|workerId|fact-check/);
});
