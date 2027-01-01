import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { ALPHA_MODEL, alphaModelRuntime, alphaSession } from "./helpers/alpha-session.ts";
import { alphaMessage, finalStream } from "./helpers/alpha-stream.ts";
import { AssistantMessageEventStream } from "../packages/ai/src/utils/event-stream.ts";
import { getModel } from "@super-pi/ai/compat";
import { buildOpenAICodexRequestBody } from "../packages/ai/src/api/openai-codex-responses.ts";
import toolClassification from "../packages/tool-classification/src/index.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { FILE_RESULT_ENTRY, parseFileResultEnvelope, parseFileResultPayload } from "../packages/coding-agent/src/core/files/file-result-protocol.ts";
import { AssistantMessageComponent } from "../packages/coding-agent/src/modes/interactive/components/assistant-message.ts";
import { loadSwarmPool, modelIdentity, saveSwarmPool } from "../packages/coding-agent/src/core/swarm/pool.ts";
import { IDLE_WORKER_MS, Pending, SLOW_RESPONSE_MS, VERIFICATION_RECEIPTS } from "../packages/coding-agent/src/core/swarm/protocol.ts";
import { SwarmTeam } from "../packages/coding-agent/src/core/swarm/team.ts";
import { VERIFICATION_START } from "../packages/coding-agent/src/core/swarm/delivery-history.ts";
import type { Context } from "@super-pi/ai";
import type { ExtensionAPI } from "../packages/coding-agent/src/core/extensions/types.ts";
import { prefixModels, prefixTransport } from "./helpers/provider-prefix-transport.ts";
import { sseFrames, textEvents } from "./helpers/responses-sse-fixture.ts";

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
async function startTeam(ui: any) {
	const pending = ui.defaultEditor.onSubmit("/swarm");
	await tick();
	assert.match(ui.extensionSelector.render(100).join("\n"), /配置成员模型/);
	ui.extensionSelector.handleInput("\r");
	await pending;
}
test("a delegated foreground shell rejects stale background calls without losing the worker", { timeout: 30000 }, async t => {
	const requests: any[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push(JSON.parse(body));
		const index = requests.length;
		const invalid = { command: "echo stale > should-never-exist.txt", background: true, cwd: "." };
		const action = index === 1 ? ["bash", invalid] : index === 2 ? ["codemode", {
			code: 'text(await callTool("bash",' + JSON.stringify(invalid) + ',{allowFailure:true}))',
		}] : index === 3 ? ["read", { path: "input.txt" }] : undefined;
		const delta = action ? { tool_calls: [{ index: 0, id: "shell-" + index, type: "function",
			function: { name: action[0], arguments: JSON.stringify(action[1]) } }] } : { content: "finished" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "test-" + index, choices: [{ index: 0, delta,
			finish_reason: action ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "foreground",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	let turn = 0;
	const runtime = alphaModelRuntime(() => ++turn === 1 ? call(turn, { action: "spawn", members: [
		{ name: "writer", route: "local", capability: "implementer", scope: "input.txt", brief: "check input" },
	] }) : response("done"));
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	writeFileSync(join(f.root, "input.txt"), "still connected");
	saveSwarmPool(join(f.root, "agent"), [{ id: "local", identity: modelIdentity(model), allowedUses: ["implementer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm check input");
	const team = f.session.interactiveSwarm!;
	await team.waitForIdle();
	assert.equal(requests.length, 4);
	assert.match(requests[0].messages[0].content, /find for file names.*grep for file contents.*Use only foreground shells/s);
	const shells = requests[0].tools.filter((t: any) => ["bash", "powershell"].includes(t.function.name));
	assert.ok(shells.length);
	for (const tool of shells) {
		assert.doesNotMatch(JSON.stringify(tool), /background/i);
		assert.match(tool.function.description, /foreground/);
		assert.ok(tool.function.parameters.properties.timeout);
	}
	for (const i of [1, 2]) assert.match(JSON.stringify(requests[i].messages.at(-1)), /foreground execution/);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /still connected/);
	assert.equal(team.status("writer").state, "completed");
	assert.equal(existsSync(join(f.root, "should-never-exist.txt")), false);
});

test("the coordinator stops only a current member shell and the same worker continues", { timeout: 30000 }, async t => {
	const requests: any[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push(JSON.parse(body));
		const step = requests.length;
		const command = 'node -e "require(\'fs\').writeFileSync(\'started\',\'ready\');setTimeout(()=>{},15000)"';
		const args = step === 1 ? { command } : { path: "proof.txt" };
		const delta = step < 3 ? { tool_calls: [{ index: 0, id: "call-" + step, type: "function",
			function: { name: step === 1 ? "bash" : "read", arguments: JSON.stringify(args) } }] } : { content: "finished" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "reply-" + step, choices: [{ index: 0, delta,
			finish_reason: step < 3 ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "control",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const seen: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		seen.push(JSON.stringify(context.messages.slice(-2)));
		const turn = seen.length;
		if (turn === 1) return call(turn, { action: "spawn", members: [
			{ name: "writer", route: "local", capability: "implementer", scope: "proof.txt", brief: "check input" },
		] });
		if (turn === 2) return call(turn, { code: 'text((await tools.read({path:"proof.txt"})).content)' }, "codemode");
		if (turn === 3) return call(turn, { action: "status" });
		if (turn === 4 && last?.role === "toolResult" && last.content[0]?.type === "text") {
			const owner = JSON.parse(last.content[0].text).exclusiveCommand;
			if (owner) return call(turn, { action: "stop_command", name: owner.name, requestId: owner.requestId });
		}
		return response("done");
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	writeFileSync(join(f.root, "proof.txt"), "member still active");
	saveSwarmPool(join(f.root, "agent"), [{ id: "local", identity: modelIdentity(model), allowedUses: ["implementer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm check input");
	const team = f.session.interactiveSwarm!;
	const deadline = performance.now() + 10000;
	while (!existsSync(join(f.root, "started")) && performance.now() < deadline && team.unfinished)
		await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(team.exclusiveCommand?.name, "writer");
	assert.equal(existsSync(join(f.root, "started")), true);
	await f.session.prompt("stop the current shell only");
	assert.match(seen[1], /Member shell.*writer.*stop the current shell/);
	assert.match(seen[2], /member still active/);
	assert.match(seen[3], /exclusiveCommand.*writer.*requestId/);
	assert.doesNotMatch(seen[3], /writeFileSync/);
	assert.match(seen[4], /stoppingCommand/);
	await team.waitForIdle();
	if (process.platform === "win32") assert.match(requests[0].messages[0].content, /Git Bash.*head.*sed/);
	assert.equal(requests.length, 3);
	assert.match(JSON.stringify(requests[1].messages.at(-1)), /SHELL_INTERRUPTED|aborted|cancelled/i);
	assert.match(JSON.stringify(requests[2].messages.at(-1)), /member still active/);
	assert.equal(team.status("writer").state, "completed");
	assert.equal(team.exclusiveCommand, undefined);
});

test("interactive four-member batch overlaps two compiled authors and a researcher before review", { timeout: 30000 }, async t => {
	const roster = ["melon", "service", "rosa", "audit"];
	const members = roster.map((name, i) => ({ name, brief: "fixture-" + name, route: "local", scope: i < 2 ? "new-module/" + name + ".txt" : name + ".txt",
		...(i === 3 ? { after: "melon,service" } : {}),
		capability: i < 2 ? "implementer" : i === 2 ? "observer-shell" : "verifier" }));
	const started = new Set<string>();
	const ready = new Pending<void>(), go = new Pending<void>();
	const replies = new Map<string, string>();
	let beforeAudit = 0;
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const request = JSON.parse(body);
		const name = roster.find(n => JSON.stringify(request.messages).includes("fixture-" + n))!;
		const first = !started.has(name);
		let delta;
		if (first) {
			if (name === "audit") beforeAudit = Number(replies.has("melon")) + Number(replies.has("service"));
			started.add(name);
			if (started.size === 3) ready.resolve();
			await go.promise;
			const tool = name === "melon" ? ["write", { path: "new-module/melon.txt", content: "first-output" }] :
				name === "service" ? ["codemode", { code: 'text(await tools.write({path:"new-module/service.txt", content:"second-output"}))' }] :
				name === "rosa" ? ["read", { path: "independent.txt" }] :
				["codemode", { code: 'for (const path of ["new-module/melon.txt", "new-module/service.txt"]) text((await tools.read({path})).content[0].text)' }];
			delta = { tool_calls: [{ index: 0, id: "tool-" + name, type: "function",
				function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] };
		} else {
			replies.set(name, JSON.stringify(request.messages.at(-1).content));
			delta = { content: "finished " + name };
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "turn-" + name, choices: [{ index: 0, delta,
			finish_reason: first ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { go.resolve(); server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "concurrent",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	let turn = 0;
	const runtime = alphaModelRuntime((_model, context) => {
		if (++turn !== 2) return response("final report");
		assert.match(context.systemPrompt ?? "", /local \(implementer, observer-shell, verifier, max concurrent 4\)/);
		const request = alphaMessage([{ type: "toolCall", name: "swarm", id: "long-spawn-".repeat(12),
			arguments: { action: "spawn", members: [members[2], members[0], members[3], members[1]] } }]);
		request.stopReason = "toolUse";
		return finalStream(request);
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	writeFileSync(join(f.root, "independent.txt"), "independent input");
	saveSwarmPool(join(f.root, "agent"), [{ id: "local", identity: modelIdentity(model),
		allowedUses: ["implementer", "observer-shell", "verifier"], allowedThinking: ["off"], maxConcurrent: 4 }]);
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm verify previous changes");
	await f.session.prompt("Implement two independent features and inspect data");
	const team = f.session.interactiveSwarm!;
	await ready.promise;
	assert.deepEqual(started, new Set(["melon", "service", "rosa"]));
	const calls = t.mock.method(team, "acquireTool");
	assert.match(f.internal.workerDock.render(120)[0], /3\/4 工作中.*驻留 3.*排队 1.*audit 等待前置任务/);
	await f.session.prompt("Which parts are still running?");
	assert.ok(!f.session.state.messages.some(m => m.role === "custom" && m.customType === "swarm-strategy"));
	go.resolve();
	await team.waitForIdle();
	assert.equal(beforeAudit, 2);
	const bound = calls.mock.calls.find(c => c.arguments[0] === "read" && typeof c.arguments[6] === "string" &&
		c.arguments[6].endsWith("independent.txt"));
	assert.ok(bound?.arguments[5], "native read carries its authorized target and the delegated worker identity");
	assert.equal(bound.arguments[3], "investigation");
	assert.equal(team.epoch, 2);
	assert.equal(team.status("audit").epoch, 2);
	assert.match(replies.get("rosa")!, /independent input/);
	assert.match(replies.get("audit")!, /first-output[\s\S]*second-output/);
	assert.equal(team.resident, 0);
	assert.equal(team.queued, 0);
	const history = f.sessionManager.getBranch();
	await f.internal.defaultEditor.onSubmit("/swarm stop");

	// The progress reply preceded both writes. Rebuild the same branch at the actual journal boundaries.
	const notices: string[] = [];
	t.mock.method(f.internal, "showWarning", (s: string) => notices.push(s));
	const intent = history.findIndex(e => e.type === "custom" && e.customType === FILE_RESULT_ENTRY &&
		parseFileResultPayload(parseFileResultEnvelope(e.data)).phase === "intent");
	assert.ok(intent > 0);
	f.internal.renderSessionEntries(history.slice(0, intent));
	assert.equal(notices.length, 0);
	f.internal.renderSessionEntries(history.slice(0, intent + 1));
	assert.match(notices[0], /文件.*副作用待查/);
	f.internal.renderSessionEntries(history);
	assert.match(notices[1], /已有文件变更记录/);
	assert.doesNotMatch(notices[1], /副作用待查/);
	assert.doesNotMatch(notices.join(""), /melon|service|first-output|second-output/);
	f.internal.renderSessionEntries(f.sessionManager.getBranch());
	assert.equal(notices.length, 2);
	// A later dispatch and reply do not settle an older author's write.
	f.sessionManager.branch(history[intent].id);
	appendArchivedSpawn(f.sessionManager);
	f.sessionManager.appendMessage(alphaMessage([{ type: "text", text: "progress" }]));
	f.internal.rebuildChatFromMessages();
	assert.match(notices[2], /文件.*副作用待查/);
	assert.doesNotMatch(notices[2], /没有最终答复/);
	f.sessionManager.branch(history.at(-1)!.id);
	appendArchivedSpawn(f.sessionManager);
	f.internal.rebuildChatFromMessages();
	assert.match(notices[3], /没有最终答复.*已有文件变更记录/);
});

for (const strategy of ["shared", "automatic", "build", "relay", "hibernation"]) test("compiled shared workers hand off under " + strategy, { timeout: 30_000 }, async t => {
	const cold = strategy === "hibernation";
	const build = strategy === "build" || strategy === "automatic";
	const relay = strategy === "relay";
	const script: (string | [string, object])[] = [
		["board_post", { kind: "note", to: "coordinator", text: "private-ready", wait: true }], "ready",
		["board_post", { kind: "repair", to: "author", text: "recover missing row", evidence: "source.txt:1",
			counterexample: { input: "empty row", expected: "preserved", actual: "missing" } }],
		["board_read", {}], ["write", { path: "source.txt", content: "restored-row" }], "private-repair-summary",
		["board_read", {}], ["read", { path: "source.txt" }], strategy === "shared" ?
			["board_post", { kind: "repair", to: "author", text: "try again", evidence: "source.txt:1 row still missing" }] : "private-recheck",
	];
	if (build) script.unshift(
		["write", { path: "formats.ts", content: "export const row = 'initial-row';" }],
		["board_post", { kind: "note", to: "coordinator", text: "interface supplied", wait: true }], "interface supplied",
		["read", { path: "formats.ts" }], ["write", { path: "source.txt", content: "initial-row" }],
		["board_post", { kind: "work", to: "coordinator", text: "ready" }],
		["board_post", { kind: "work", to: "review", text: "ready", evidence: "formats.ts:1" }],
		["board_post", { kind: "work", to: "provider", text: "ready" }],
		["board_post", { kind: "note", to: "missing-private-address", text: "ready" }],
	);
	if (relay) {
		const repeat: [string, object] = ["board_post", { kind: "work", to: "author", text: "check rows" }];
		script.splice(2, script.length - 2, repeat, repeat, "one peer reply");
	}
	const requests: any[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const data of req) body += data;
		const index = requests.push(JSON.parse(body)) - 1;
		const step = script[index] ?? "unexpected";
		const delta = typeof step === "string" ? { content: step } : { tool_calls: [{ index: 0, id: "step" + index,
			type: "function", function: { name: step[0], arguments: JSON.stringify(step[1]) } }] };
		if (build && delta.tool_calls && typeof step !== "string" && "kind" in step[1] && step[1].kind === "repair") {
			// A single assistant message tries to assign two authors and then escalate.
			for (const args of [{ kind: "repair", to: "provider", text: "later", evidence: "formats.ts:1" },
				{ kind: "blocked", to: "coordinator", text: "second repair denied" }]) {
				const next = delta.tool_calls.length;
				delta.tool_calls.push({ index: next, id: "extra" + next, type: "function",
					function: { name: "board_post", arguments: JSON.stringify(args) } });
			}
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "step-" + index, choices: [{ index: 0, delta,
			finish_reason: typeof step === "string" ? "stop" : "tool_calls" }],
			usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "pair",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const author = { name: "author", capability: relay ? "verifier" : "implementer", visibility: "shared", route: "pair",
		scope: "source.txt", charter: "implement", brief: "original-assignment", deliverable: "summary", stopCondition: "one change" };
	const verifier = { ...author, name: "review", charter: "check", capability: "verifier" };
	let turn = 0;
	let routes = "";
	let handoff = "";
	const runtime = alphaModelRuntime((_model, context) => {
		turn++;
		if (build && turn === 1) return call(turn, { action: "models" });
		if (build && turn === 2) {
			routes = JSON.stringify(context.messages.at(-1));
			const provider = { ...author, name: "provider", scope: "formats.ts" };
			if (strategy === "automatic") Reflect.deleteProperty(provider, "charter");
			return call(turn, { action: "spawn", members: [provider, { ...author, after: "provider" }, verifier] });
		}
		if (turn === 1) return call(turn, { action: "spawn", members: [author], continueTurn: true });
		if (turn === 2) return call(turn, { action: "spawn", members: [verifier] });
		handoff = JSON.stringify(context.messages.at(-1));
		return response("final report");
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "pair", identity: modelIdentity(model), allowedUses: ["implementer", "verifier"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const submit = f.internal.defaultEditor.onSubmit;
	let now = 123;
	if (cold) {
		t.mock.method(performance, "now", () => now);
		t.mock.timers.enable({ apis: ["setTimeout"] });
	}
	await submit(strategy === "automatic" ? "/swarm produce and consume a row" : build ? "/swarm build produce and consume a row" : "/swarm fix one missing row");
	const team = f.session.interactiveSwarm!;
	if (!build && !relay) {
		// The private wake dispatches the verifier only after the author relinquishes its lease.
		assert.equal(turn, 1);
		if (cold) team.wake.setBusy(true);
		await team.waitForIdle();
	}
	if (cold) {
		assert.equal(team.resident, 1);
		assert.equal(team.status("author").state, "waiting");
		now += IDLE_WORKER_MS;
		t.mock.timers.tick(IDLE_WORKER_MS);
		await team.waitForIdle();
		assert.equal(team.status("author").state, "hibernated");
		assert.equal(team.resident, 0);
		assert.equal(requests.length, 2);
		t.mock.reset();
		team.wake.setBusy(false);
	}
	if (!build && !relay) {
		await tick();
		await f.session.waitForIdle();
		assert.equal(turn, 2);
	}
	await team.waitForIdle();
	await tick();
	await f.session.waitForIdle();
	assert.equal(requests.length, script.length, f.internal.chatContainer.render(150).join("\n") + JSON.stringify(team.summary()));
	if (relay) {
		assert.equal(team.summary().stall, "repeated_work");
		assert.equal(team.status("review").reason, "blocked");
		assert.equal(team.outcome("author")?.text, "one peer reply");
		assert.doesNotMatch(f.internal.chatContainer.render(150).join("\n"), /repeated_work|Peer dispatch/);
		await submit("/swarm stop");
		assert.equal(team.resident, 0);
		return;
	}
	if (build) {
		assert.equal(team.ordered, true);
		assert.equal(team.build, strategy === "build");
		if (team.build) {
			assert.match(routes, /Build:.*interfaces.*parallel.*after.*cross-family/);
			assert.match(routes, /repair on first review.*recheck.*final checks/i);
			assert.match(routes, /one initial spawn.*all shared implementers.*shared verifier.*review waits for all authors/i);
			assert.match(routes, /board_post.*coordinator.*note.*wait:true/);
		}
		assert.match(handoff, /quiet.*read.*inbox.*wait only.*in flight.*quiet/i);
		assert.doesNotMatch(handoff, /Inspect status once for escalation|current blockerId/);
		assert.equal(team.status("provider").state, "waiting");
		assert.match(JSON.stringify(requests[4].messages.at(-1)), /initial-row/);
		const corrections = requests[9].messages;
		for (const [index, pattern] of [[5, /WORK_TO_COORDINATOR.*note.*wait/], [6, /REPAIR_EVIDENCE/],
			[7, /AUTHOR_WORK.*repair/], [8, /Board request denied/]] as const) {
			const value = JSON.stringify(corrections.find((m: any) => m.tool_call_id === "step" + index)?.content);
			assert.match(value, pattern);
			assert.doesNotMatch(value, /missing-private-address|Unknown Swarm address/);
		}
		const system = JSON.stringify(requests[3].messages[0]);
		assert.match(system, /auto.*board_post.*coordinator.*note.*wait.*true/i);
		const postTool = requests[3].tools.find((tool: any) => tool.function?.name === "board_post");
		assert.match(postTool.function.description, /ready.*note.*coordinator.*wait:true/i);
		const replies = requests.at(-3).messages.filter((m: any) => m.tool_call_id?.startsWith("extra"));
		assert.deepEqual(replies.map((m: any) => m.tool_call_id), ["extra1", "extra2"]);
		for (const reply of replies) assert.match(JSON.stringify(reply), /REPAIR_BUSY/);
	}
	const firstReview = requests.at(-7);
	assert.match(JSON.stringify(firstReview.messages[0]), /empty inbox.*code proves.*waiting author.*first review.*repair directly/i);
	assert.match(JSON.stringify(firstReview.messages[0]), /side-effecting checks.*verification_request/i);
	assert.match(firstReview.tools.find((tool: any) => tool.function.name === "board_read").function.description, /cursor.*remaining=0/);
	assert.match(JSON.stringify(requests.at(-5).messages.at(-1)), /source.txt:1.*empty row.*preserved.*missing/);
	assert.match(JSON.stringify(requests.at(-2).messages.at(-1)), /private-repair-summary/);
	assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /restored-row/);
	assert.doesNotMatch(JSON.stringify(requests.at(-2).tools), /"name":"write"/);
	assert.equal(readFileSync(join(f.root, "source.txt"), "utf8").trim(), "restored-row");
	if (strategy === "shared") {
		assert.equal(team.status("review").reason, "blocked");
		assert.equal(team.status("review").repairDecision?.prior.result, "private-repair-summary");
		assert.equal(team.epoch, 2);
	} else {
		assert.equal(team.outcome("review")?.epoch, build ? 3 : 2);
		assert.equal(team.outcome("review")?.epoch, team.epoch);
	}
	assert.equal(team.repairStatus().rounds, 1);
	if (cold) {
		assert.match(JSON.stringify(requests[0].messages), /original-assignment/);
		const resumed = JSON.stringify(requests[3].messages);
		assert.match(resumed, /Resume from idle.*ready/);
		assert.doesNotMatch(resumed, /original-assignment|private-ready/);
		const usage = f.sessionManager.getBranch().filter(e => e.type === "usage");
		assert.equal(usage.length, script.length);
		assert.equal(usage[0].workerId, usage[3].workerId);
		assert.equal(team.inspect("author").tokens, 55);
		assert.equal(team.inspect("review").tokens, 44);
		assert.equal(team.inspect("author").model, "openai/pair");
	}
	assert.equal(turn, 3);
	assert.doesNotMatch(f.internal.chatContainer.render(150).join("\n"), /private-|source.txt|restored-row/);
	await submit("/swarm stop");
	assert.equal(team.resident, 0);
});

function appendArchivedSpawn(manager: SessionManager) {
	const msg = alphaMessage([{ type: "toolCall", id: "job", name: "swarm", arguments: { action: "spawn" } }]);
	msg.stopReason = "toolUse";
	const owner = manager.appendMessage(msg);
	manager.appendMessage({ role: "toolResult", toolCallId: "job", toolName: "swarm",
		content: [{ type: "text", text: '{"accepted":[]}' }], timestamp: 1, isError: false }, owner);
}

test("only an unmatched archived spawn on the current branch shows the recovery notice", async t => {
	const f = await alphaSession({ settings, mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const manager = f.sessionManager;
	appendArchivedSpawn(manager);
	const original = manager.getBranch();
	const notices: string[] = [];
	t.mock.method(f.internal, "showWarning", (s: string) => notices.push(s));
	f.internal.rebuildChatFromMessages();
	assert.match(notices[0], /没有最终答复.*未自动续跑/);
	assert.doesNotMatch(notices[0], /已有文件变更/);
	assert.deepEqual(manager.getBranch(), original);
	manager.appendCustomEntry("swarm-stopped-v1", {});
	f.internal.rebuildChatFromMessages();
	f.internal.renderSessionEntries([...original, { type: "message", message: alphaMessage([{ type: "text", text: "done" }]) }]);
	assert.equal(notices.length, 1);
});

test("tracked Swarm replies and missing facts recover on their own branch without reissuing work", async t => {
	const root = mkdtempSync(join(tmpdir(), "swarm-recovery-"));
	const manager = SessionManager.create(root, join(root, "sessions"));
	let calls = 0;
	const prompts: string[] = [];
	const ready = new Pending<void>(), stream = new AssistantMessageEventStream();
	const runtime = alphaModelRuntime((_model, context) => {
		assert.doesNotMatch(JSON.stringify(context.messages), /swarmCheckpoint|Previous branch summary/);
		if (calls >= 4) {
			prompts.push(context.systemPrompt ?? "");
			if (calls === 4) {
				assert.doesNotMatch(JSON.stringify(context.messages), /Swarm is active for this request/);
				calls++;
				ready.resolve();
				return stream;
			}
			if (calls === 5) {
				assert.equal(context.messages.at(-1)?.role, "toolResult");
				assert.doesNotMatch(JSON.stringify(context.messages.at(-1)), /dispatch independent scopes now/);
			}
		}
		return ++calls === 1 ? call(1, { action: "track", criterion: { name: "private-check", sourceId: 1, kind: "exit_zero" } }) :
			response("ordinary answer");
	});
	const f = await alphaSession({ settings, runtime, mediaReader: true, permissionMode: "read-only",
		fixtureRoot: root, sessionManager: manager });
	t.after(async () => { await f.release(); rmSync(root, { recursive: true, force: true }); });
	await f.mode.init();
	await startTeam(f.internal);
	await f.session.prompt("check private-source");
	const dock = f.internal.workerDock;
	const frame = dock.render(100);
	assert.match(frame.join(""), /上次覆盖 0\/1.*验收待确认/);
	assert.doesNotMatch(frame.join(""), /private-/);
	assert.equal(dock.render(100), frame);
	await f.session.prompt("进度如何？");
	await f.session.prompt("修订要求 #1 检查新候选");
	const team = f.session.interactiveSwarm!;
	assert.equal(team.coordination.revisions.revision, 2);
	await f.session.stopSwarm();
	assert.equal(team.deliveryHistory, undefined);
	assert.equal(team.activity.coverage, undefined);
	assert.doesNotMatch(dock.render(100).join(""), /上次覆盖/);
	const disk = SessionManager.open(manager.getSessionFile()!);
	const entries = disk.getBranch();
	const marked = entries.filter(e => e.type === "message").filter(e => e.swarmCheckpoint !== undefined);
	assert.deepEqual(marked.map(e => e.swarmCheckpoint?.phase), ["pending", "reply", "revised", "reply"]);
	assert.doesNotMatch(JSON.stringify(marked.map(e => e.swarmCheckpoint)), /private-|ordinary answer|检查新候选/);
	const notices: string[] = [];
	t.mock.method(f.internal, "showWarning", (s: string) => notices.push(s));
	const show = (index: number) => {
		disk.branch(marked[index].id);
		f.internal.renderSessionEntries(disk.getBranch());
		return notices.pop()!;
	};
	f.internal.renderSessionEntries(entries);
	assert.equal(notices.length, 0);
	assert.match(show(0), /第 1 版.*验收待核对.*未记录对应答复/);
	assert.match(show(1), /覆盖 0\/1.*验收尚未确认.*已保存答复.*交付待核对/);
	assert.match(show(2), /第 2 版.*要求已更新.*未记录对应答复/);
	assert.match(show(3), /第 2 版.*未关联要求 1 条.*已保存答复.*未自动续跑/);
	const reply = marked[1];
	f.internal.renderSessionEntries(disk.getBranch(reply.id).map(e => e === reply ?
		{ ...reply, swarmCheckpoint: { ...reply.swarmCheckpoint, scope: "other" } } : e));
	assert.match(notices.pop()!, /记录不完整或会话、工作区已变化/);
	f.internal.renderSessionEntries(disk.getBranch(reply.id).filter(e => e !== marked[0]));
	assert.match(notices.pop()!, /记录不完整或会话、工作区已变化/);
	assert.equal(calls, 4);
	assert.equal(f.session.interactiveSwarm, undefined);

	// Reuse the visible branch summary only on the explicitly resumed request, including tool continuations.
	manager.branch(reply.id);
	f.internal.rebuildChatFromMessages();
	assert.ok(f.session.swarmRecovery);
	const resume = f.internal.defaultEditor.onSubmit("/swarm 继续");
	await ready.promise;
	await f.session.prompt("queued new task", { streamingBehavior: "followUp" });
	const tools = alphaMessage([{ type: "toolCall", name: "swarm", id: "route", arguments: { action: "models" } }]);
	tools.stopReason = "toolUse";
	stream.push({ type: "done", reason: "toolUse", message: tools });
	await resume;
	assert.match(prompts[0], /Previous branch summary.*覆盖 0\/1.*已保存答复/);
	assert.match(prompts[0], /Inspect uncertain effects first/);
	assert.doesNotMatch(prompts[0], /private-|your first call is swarm|dispatch independent scopes now/);
	assert.equal(f.session.swarmRecovery, undefined);
	assert.equal(prompts[1], prompts[0]);
	assert.equal(prompts.length, 3);
	assert.doesNotMatch(prompts[2], /Previous branch summary|Inspect uncertain effects first/);
	assert.match(prompts[2], /your first call is swarm|no eligible routes/);
	assert.doesNotMatch(JSON.stringify(manager.getBranch()), /Previous branch summary/);
	await f.session.stopSwarm();
	assert.equal(f.session.agent.queuedUserSystemPrompt, undefined);

	manager.branch(reply.id);
	f.internal.rebuildChatFromMessages();
	manager.branch(marked[2].id);
	manager.branch(reply.id);
	await f.internal.defaultEditor.onSubmit("/swarm continue");
	assert.doesNotMatch(prompts[3], /Previous branch summary/);
});

test("failed Swarm appends keep the last saved mark and a changed candidate cannot confirm the reply", t => {
	const manager = SessionManager.inMemory();
	const team = new SwarmTeam({ maxTasks: 1, maxConcurrent: 1 });
	t.after(() => team.revoke());
	team.selectTask("verify");
	assert.equal(team.deliveryHistory, undefined);
	team.track({ sourceId: 1, kind: "exit_zero", name: "check" });
	const history = team.deliveryHistory!;
	const save = () => manager.appendMessage(alphaMessage([{ type: "text", text: "answer" }]),
		undefined, undefined, true, false, history);
	history.beginReply();
	const first = save();
	history.beginReply();
	const fail = t.mock.method(manager, "_persist", () => { throw Error("disk full"); });
	assert.throws(save, /disk full/);
	fail.mock.restore();
	assert.equal(manager.getLeafId(), first);
	history.beginReply();
	team.invalidate();
	save();
	const changed = manager.getLeafEntry();
	assert.ok(changed?.type === "message" && changed.swarmCheckpoint);
	assert.equal(changed.swarmCheckpoint.phase, "interrupted");
	assert.equal(changed.swarmCheckpoint.previous, first);
	assert.equal(changed.swarmCheckpoint.epoch, team.epoch);
	team.selectTask("replacement");
	assert.equal(team.deliveryHistory, undefined);
});

test("Swarm thinking folds before the first delta and survives stop and disk replay without editing messages", async t => {
	const root = mkdtempSync(join(tmpdir(), "swarm-thinking-"));
	const manager = SessionManager.create(root, join(root, "sessions"));
	const stream = new AssistantMessageEventStream();
	const runtime = alphaModelRuntime(() => stream);
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true,
		fixtureRoot: root, sessionManager: manager });
	t.after(async () => { await f.release(); rmSync(root, { recursive: true, force: true }); });
	await f.mode.init();
	const ui = f.internal, submit = ui.defaultEditor.onSubmit;
	const rendered = () => ui.chatContainer.render(120).join("\n");
	await startTeam(ui);
	const thinking = { type: "thinking" as const, thinking: "private-route-abc", thinkingSignature: "signed" };
	const partial = alphaMessage([thinking]);
	const seen = new Pending<void>();
	const unsubscribe = f.session.subscribe(event => { if (event.type === "message_update") seen.resolve(); });
	const run = f.session.prompt("example");
	stream.push({ type: "start", partial });
	stream.push({ type: "thinking_delta", contentIndex: 0, delta: thinking.thinking, partial });
	await seen.promise;
	unsubscribe();
	await tick();
	assert.deepEqual(ui.streamingComponent.render(120), []);
	assert.doesNotMatch(rendered(), /private-route|Thinking\.\.\./);
	ui.toggleThinkingBlockVisibility();
	assert.match(rendered(), /private-route/);
	ui.toggleThinkingBlockVisibility();
	assert.deepEqual(ui.streamingComponent.render(120), []);
	const message = alphaMessage([thinking, { type: "text", text: "public route-abc" }]);
	stream.push({ type: "done", reason: "stop", message });
	await run;
	await submit("/swarm stop");
	assert.match(rendered(), /public route-abc/);
	assert.doesNotMatch(rendered(), /private-route/);
	const entries = SessionManager.open(manager.getSessionFile()!).getBranch();
	const entry = entries.find(e => e.type === "message" && e.message.role === "assistant");
	assert.ok(entry?.type === "message" && entry.swarmThinking && entry.message.role === "assistant");
	assert.deepEqual(entry.message.content, message.content);
	assert.ok(!("swarmThinking" in entry.message));
	ui.chatContainer.clear();
	ui.renderSessionEntries(entries);
	ui.toggleToolOutputExpansion();
	assert.doesNotMatch(rendered(), /private-route/);
	ui.toggleThinkingBlockVisibility();
	assert.match(rendered(), /private-route/);
	ui.toggleThinkingBlockVisibility();
	assert.equal(ui.hideThinkingBlock, false);
	manager.appendMessage(Object.assign(alphaMessage([{ type: "thinking", thinking: "ordinary" }]), { swarmThinking: true }));
	ui.chatContainer.clear();
	ui.rebuildChatFromMessages();
	assert.match(rendered(), /ordinary/);
	assert.doesNotMatch(rendered(), /private-route/);
	ui.toggleThinkingBlockVisibility();
	assert.doesNotMatch(rendered(), /ordinary|private-route/);
	ui.toggleThinkingBlockVisibility();
	assert.match(rendered(), /ordinary/);
	assert.match(rendered(), /private-route/);
});

test("folded Swarm thinking has no label, spacer, markdown or slot per delta", () => {
	const metrics = { updateContentCalls: 0, contentScans: 0, slotRecordObjects: 0, markdownInstances: 0,
		spacerInstances: 0, textInstances: 0, currentSpacers: 0, spacerHwm: 0 };
	const component = new AssistantMessageComponent(undefined, true, undefined, undefined, 1, [], metrics, true);
	const message = alphaMessage([{ type: "thinking", thinking: "private" },
		{ type: "toolCall", name: "swarm", id: "a", arguments: {} }]);
	for (let i = 0; i < 20_000; i++) component.updateContent(message, true);
	assert.deepEqual(component.render(120), []);
	assert.deepEqual(metrics, { updateContentCalls: 20_000, contentScans: 20_000, slotRecordObjects: 0,
		markdownInstances: 0, spacerInstances: 0, textInstances: 0, currentSpacers: 0, spacerHwm: 0 });
});

test("an idle plain request after a specialized task accepts parallel authors again", async t => {
	const f = await alphaSession({ settings, runtime: alphaModelRuntime(() => response("ok")), permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	for (const strategy of ["verify", "explore", "boost", "build"]) {
		await f.internal.defaultEditor.onSubmit("/swarm " + strategy + " first");
		const team = f.session.interactiveSwarm!;
		assert.equal(team.ordered, strategy === "build");
		await f.session.prompt("Fix parser.ts and renderer.ts");
		assert.equal(team.ordered, true, strategy);
		assert.equal(team.build, false);
		assert.equal(team.boost, false);
	}
	await f.internal.defaultEditor.onSubmit("/swarm stop");
});

test("Swarm directs a parallel start for plain menu input and ordinary slash tasks only while enabled", async t => {
	const prompts: string[] = [];
	const lastInputs: string[] = [];
	const receipts: { routes: unknown[]; guidance?: string }[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult") {
			const block = last.content[0];
			assert.equal(block.type, "text");
			receipts.push(JSON.parse(block.text));
		} else {
			prompts.push(context.systemPrompt ?? "");
			lastInputs.push(JSON.stringify(last?.content));
			if (context.tools?.some(tool => tool.name === "swarm")) return call(prompts.length, { action: "models" });
		}
		return response("ok");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "read-only", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const task = "Check empty fields in parser.ts and special characters in renderer.ts.";
	await f.session.prompt(task);
	await startTeam(f.internal);
	await f.session.prompt(task);
	await f.internal.defaultEditor.onSubmit("/swarm " + task);
	await f.internal.defaultEditor.onSubmit("/swarm stop");
	await f.session.prompt(task);
	assert.equal(prompts.length, 4);
	assert.equal(receipts.length, 2);
	for (const prompt of [prompts[1], prompts[2]]) {
		assert.match(prompt, /Swarm coordinator.*first call.*spawn.*parallel.*CodeMode/);
		assert.match(prompt, /primary \(observer, observer-shell, verifier, max concurrent [0-9]+\)/);
		assert.doesNotMatch(prompt, /primary \(.*implementer/);
		assert.match(prompt, /follow-ups.*solo.*serial/);
	}
	for (const prompt of [prompts[0], prompts[3]]) assert.doesNotMatch(prompt, /Swarm coordinator/);
	for (const input of lastInputs) assert.match(input, /Check empty fields/);
	assert.doesNotMatch(f.internal.chatContainer.render(140).join("\n"), /Swarm is active for this request/);
	for (const receipt of receipts) {
		assert.equal(receipt.routes.length, 1);
		assert.match(receipt.guidance ?? "", /one spawn.*observer.*same route/);
		assert.doesNotMatch(receipt.guidance ?? "", /Build:|Boost:/);
	}
	(await f.session.swarmModelSelection()).save([]);
	await f.internal.defaultEditor.onSubmit("/swarm " + task);
	assert.equal(receipts.length, 3);
	assert.deepEqual(receipts[2], { routes: [] });
	assert.match(lastInputs[4], /Check empty fields/);
	assert.match(prompts[4], /no eligible routes.*Skip models and spawn/);
	assert.doesNotMatch(prompts[4], /first call.*spawn/);
	await f.internal.defaultEditor.onSubmit("/swarm stop");
});

test("round reminders distinguish alerts and single-phase strategies from handoffs", async t => {
	const reminders: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		const last = JSON.stringify(context.messages.at(-1));
		if (last.includes("Private Swarm status")) reminders.push(last);
		return response("ok");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const team = await f.session.enableInteractiveSwarm();
	for (const [task, id] of [["ordinary", "slow/one"], ["ordinary", "stall/one"], ["ordinary", "interrupted/one"], ["verify task", "1"],
		["boost task", "2"], ["explore task", "3"], ["build task", "4"]]) {
		team.selectTask(task);
		team.wake.raise("quiet", id);
		await tick();
		await team.wake.drain();
		await f.session.waitForIdle();
	}
	assert.deepEqual(reminders.map(text => text.includes("reconcile evidence")), [false, false, false, false, false, false, true]);
	assert.match(reminders[0], /dispatch independent work.*Never interrupt on time alone.*stop_request/);
	assert.doesNotMatch(reminders[1], /stop_request/);
	assert.match(reminders[2], /interrupted task.*blockerId.*skipped reviews/);
});

test("an idle escalation keeps unrelated work in scope while the decision remains open", async t => {
	const prompts: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		prompts.push(JSON.stringify(context.messages.at(-1)));
		return prompts.length === 1 ? call(1, { action: "status" }) : response("ok");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const team = await f.session.enableInteractiveSwarm();
	team.selectTask("ship weather and streets");
	team.activity.update("review", "review", "queued");
	team.activity.update("review", "", "blocked", false, 0, "verification");
	team.activity.check(1, false);
	team.wake.raise("escalation", "pending");
	await tick();
	await team.wake.drain();
	await f.session.waitForIdle();
	assert.equal(team.unfinished, true);
	assert.match(prompts[0], /reconcile evidence.*ship weather and streets/);
	assert.match(prompts[0], /Inspect status once for escalation.*current blockerId/);
	assert.match(prompts[1], /Status alone assigns no work.*rootSourceId/);
	assert.doesNotMatch(prompts[1], /ship weather and streets/);
	assert.ok(f.session.swarmDispatchReminder);
});

test("one user request can delegate a second round after reading the first round's evidence", { timeout: 30000 }, async t => {
	let requests = 0;
	const partners = [new Pending<void>(), new Pending<void>()];
	const server = createServer(async (req, res) => {
		for await (const _chunk of req) { /* Drain the request. */ }
		const id = ++requests;
		// Neither wave can finish its first worker until its partner is in flight.
		const partner = partners[(id - 1) >> 1];
		if (partner && id % 2) await partner.promise;
		else partner?.resolve();
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "round-" + id, choices: [{ index: 0,
			delta: { content: "evidence " + id }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "waves",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const finished = new Pending<void>();
	const wakes: string[] = [], reports: string[] = [];
	let turn = 0;
	function batch(prefix: string) {
		return call(turn, { action: "spawn", members: ["a", "b"].map(key => ({
			name: prefix + key, route: "local", capability: "observer", scope: key + ".txt", brief: prefix + " evidence",
		})) });
	}
	const runtime = alphaModelRuntime((_model, context) => {
		const last = JSON.stringify(context.messages.at(-1));
		turn++;
		if (turn === 1) return batch("inspect");
		if (turn === 2 || turn === 5) {
			wakes.push(last);
			return call(turn, { action: "read", name: turn === 2 ? "inspecta" : "checka" });
		}
		reports.push(last);
		if (turn === 3 || turn === 6) return call(turn, { action: "read", name: turn === 3 ? "inspectb" : "checkb" });
		if (turn === 4 && context.systemPrompt?.includes("delegate independent unfinished scopes") &&
			wakes[0].includes("delegate independent unfinished scopes")) return batch("check");
		finished.resolve();
		return response("integrated");
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "read-only", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "local", identity: modelIdentity(model), allowedUses: ["observer"],
		allowedThinking: ["off"], maxConcurrent: 2 }]);
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm inspect two inputs and check independent findings");
	const team = f.session.interactiveSwarm!;
	await finished.promise;
	await f.session.waitForIdle();
	assert.equal(requests, 4);
	assert.equal(team.summary().done, 4);
	assert.equal(team.unfinished, false);
	assert.equal(wakes.length, 2);
	for (const wake of wakes) assert.match(wake, /reconcile evidence.*hibernated.*spawn new names.*Stop when done.*quiet/);
	assert.equal(reports.length, 4);
	for (const report of reports) assert.match(report, /evidence [1-4]/);
	assert.doesNotMatch(f.internal.chatContainer.render(120).join("\n"), /delegate independent unfinished scopes/);
});

test("Chat Completions gets one request-local dispatch cue and none on tool results or after stop", async t => {
	const model = { ...ALPHA_MODEL, api: "openai-completions" as const, id: "stateless" };
	const counts: number[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		counts.push(context.messages.filter(m => m.role === "user" && typeof m.content === "string" &&
			m.content.startsWith("Swarm is active for this request")).length);
		if (counts.length === 1) return call(1, { action: "models" });
		return response("ok");
	});
	runtime.getAvailableSnapshot = () => [model, ALPHA_MODEL];
	const f = await alphaSession({ settings, runtime, permissionMode: "read-only", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.setModel(model);
	await startTeam(f.internal);
	for (let i = 0; i < 10; i++) await f.session.prompt("Check two inputs " + i);
	await f.session.stopSwarm();
	await f.session.prompt("next");
	assert.deepEqual(counts, [1, 0, ...Array(9).fill(1), 0]);
	assert.doesNotMatch(JSON.stringify(f.session.sessionManager.buildSessionContext().messages), /Swarm is active for this request/);
});

test("idle Swarm wake preserves the Astra developer prefix through tool search and the next request", async t => {
	const model = getModel("openai-codex", "gpt-6.3-astra");
	const prefixes: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		const body = buildOpenAICodexRequestBody(model, context, {}, "fixture");
		prefixes.push(JSON.stringify([body.instructions, body.input?.[0], body.tools]));
		if (prefixes.length === 2) return call(2, {
			code: 'text((await tools.tool_search({query:"read_media",exact:true})).details.added)',
		}, "codemode");
		return response("ok");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true,
		extensions: [toolClassification, (pi: ExtensionAPI) => pi.on("before_agent_start", e =>
			e.prompt === "change" ? undefined : { systemPrompt: e.systemPrompt + "\nSTABLE_MARKER" })] });
	t.after(() => f.release());
	await f.mode.init();
	const team = await f.session.enableInteractiveSwarm();
	await f.session.prompt("first");
	await f.session.waitForIdle();
	assert.ok(!f.session.getActiveToolNames().includes("read_media"));
	team.wake.raise("quiet", "1");
	await tick();
	await team.wake.drain();
	await f.session.waitForIdle();
	assert.ok(f.session.getActiveToolNames().includes("read_media"));
	await f.session.prompt("next");
	assert.equal(prefixes.length, 4);
	assert.match(prefixes[0], /developer.*STABLE_MARKER.*Swarm coordinator/);
	for (const prefix of prefixes) assert.ok(prefix === prefixes[0], "tool search must preserve effective instructions and tools");
	await f.session.prompt("change");
	assert.doesNotMatch(prefixes[4], /STABLE_MARKER/);
	assert.match(prefixes[4], /Swarm coordinator/);
	await f.session.stopSwarm();
	assert.doesNotMatch(f.session.systemPrompt, /Swarm coordinator/);
});

test("ten idle prompts leave no Swarm instructions in history, replay or the stopped session", async t => {
	const prompts: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		prompts.push(context.systemPrompt ?? "");
		assert.doesNotMatch(JSON.stringify(context.messages), /Swarm coordinator|Swarm is active for this request/);
		return response("ok");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "read-only", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await startTeam(f.internal);
	const long = "x".repeat(2047) + "🌏保留修改，不提交";
	const team = f.session.interactiveSwarm!;
	const read = (id: number, offset = 0) => JSON.parse(team.coordination.revisions.read(id, offset));
	await f.session.prompt(long);
	const first = read(1);
	assert.ok(first.entryId);
	assert.equal(first.text + read(1, first.nextOffset).text, long);
	assert.equal(first.incomplete, false);
	await f.session.prompt("再检查取消后的下一次搜索");
	await f.session.prompt("进度如何？");
	await f.session.sendUserMessage("撤回要求 #1");
	assert.equal(team.summary().taskRevision, 2);
	assert.equal(read(1).replacedBy, undefined);
	await f.session.prompt("澄清要求 #2 指同一会话里的搜索");
	assert.equal(read(2).replacedBy, undefined);
	await f.session.prompt("修订要求 #2 再验证清理");
	assert.equal(read(2).replacedBy, 4);
	await f.session.prompt("撤回要求 #2");
	assert.equal(team.summary().sourceConflicts, 1);
	assert.equal(read(5).kind, "conflict");
	await f.session.prompt("撤回要求 #5");
	assert.equal(team.summary().sourceConflicts, undefined);
	await f.session.prompt("撤回要求 #4");
	assert.equal(read(4).replacedBy, 7);
	assert.equal(read(7).kind, "withdraw");
	await f.session.prompt("继续");
	assert.equal(team.summary().taskRevision, 7);
	assert.equal(read(1).replacedBy, undefined);
	assert.equal(prompts.length, 10);
	assert.match(prompts[0], /Swarm coordinator/);
	for (const prompt of prompts) assert.equal(prompt, prompts[0]);
	await f.session.stopSwarm();
	await f.session.prompt("next");
	assert.doesNotMatch(prompts[10], /Swarm coordinator/);
	assert.ok(!f.session.sessionManager.getEntries().some(e => e.type === "custom_message" && e.customType === "swarm-strategy"));
	assert.ok(!f.session.sessionManager.buildSessionContext().messages.some(m => m.role === "custom" && m.customType === "swarm-strategy"));
});

test("queued Swarm inputs acquire one user source at delivery, never by matching extension text", async t => {
	const runtime = alphaModelRuntime(() => response("ok"));
	const f = await alphaSession({ settings, runtime, permissionMode: "read-only", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await startTeam(f.internal);
	const team = f.session.interactiveSwarm!;
	await f.session.prompt("check only");
	await f.session.steer("keep outputs");
	await f.session.followUp("include fixtures");
	assert.equal(team.summary().taskRevision, 1);
	await f.session.prompt("continue");
	assert.equal(team.summary().taskRevision, 3);
	assert.equal(JSON.parse(team.coordination.revisions.read(2)).text, "keep outputs");
	assert.equal(JSON.parse(team.coordination.revisions.read(3)).text, "include fixtures");
	await f.session.steer("撤回要求 #1");
	f.session.clearQueue();
	await f.session.sendUserMessage("撤回要求 #1");
	assert.equal(team.summary().taskRevision, 3);
	assert.equal(JSON.parse(team.coordination.revisions.read(1)).replacedBy, undefined);
	await f.session.stopSwarm();
	assert.throws(() => team.coordination.revisions.read(1), /expired/);
});

test("Swarm TUI commands maintain a fixed tool schema, saved endpoint choices and one status slot", async t => {
	const second = { ...ALPHA_MODEL, id: "second-private-model" };
	const descriptions: string[] = [];
	const prompts: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		prompts.push(context.systemPrompt ?? "");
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
	await submit("/swarm build");
	await submit("/swarm boost");
	assert.equal(status(), undefined);
	assert.equal(descriptions.length, 0);
	assert.deepEqual(pool.enabledModelIds, ["fixture/alpha-fixture"]);
	pool.save(["fixture/second-private-model"]);
	assert.equal(loadSwarmPool(join(f.root, "agent"))?.[0].identity, modelIdentity(second));
	assert.throws(() => pool.save(null), /changed/);
	await startTeam(ui);
	assert.equal(status(), undefined);
	assert.match(ui.workerDock.render(100)[0], /团队 · 已开启/);
	const schema = JSON.stringify(f.session.getToolDefinition("swarm")!.parameters);
	assert.doesNotMatch(schema, /second-private-model|fixture|route-/);
	assert.match(schema, /verify/);
	await submit("/swarm explore first");
	await submit("/swarm build example");
	assert.equal(f.session.interactiveSwarm?.build, true);
	await submit("/swarm boost challenge");
	assert.equal(f.session.interactiveSwarm?.boost, true);
	await submit("/swarm explore example");
	assert.equal(f.session.interactiveSwarm?.build, false);
	await submit("/swarm verify");
	assert.equal(descriptions.length, 5);
	assert.ok(!f.session.state.messages.some(m => m.role === "custom" && m.customType === "swarm-strategy"));
	assert.match(prompts[1], /Build:.*final workspace/);
	assert.match(prompts[1], /route-[a-f0-9]+ \(observer, observer-shell, verifier, implementer/);
	assert.doesNotMatch(prompts[1], /second-private-model/);
	assert.match(prompts[2], /Boost:.*counterexample/);
	assert.doesNotMatch(prompts[2], /Build: agree/);
	assert.doesNotMatch(prompts[3], /Build: agree|Boost: open/);
	assert.doesNotMatch(ui.chatContainer.render(100).join("\n"), /Build: agree|Boost: open/);
	for (const description of descriptions) assert.equal(description, descriptions[0]);
	// No models action after switching strategies. The active tool must still explain batching.
	assert.match(descriptions[1], /swarm build.*one initial spawn.*shared verifier.*parallel.*after.*cross-family/i);
	const guidance = descriptions[0];
	assert.ok(guidance.length < 1800);
	assert.match(guidance, /normal task.*shared implementers/);
	assert.match(guidance, /^Top-level.*invoke swarm directly outside CodeMode.*tools.*ALL_TOOLS/i);
	assert.match(guidance, /explore.*blind.*facts.*scope.*acceptance criteria/i);
	assert.match(guidance, /hypothes.*different methods.*counterexample/i);
	assert.match(guidance, /reveal.*evidence.*caller.*assumption/i);
	assert.match(guidance, /verify.*shared verifier.*verification_request.*verify\(requestId,commands\)/i);
	assert.match(guidance, /verify.*resumes.*verifier.*read-only.*handoff/i);
	assert.match(guidance, /cursor.*remaining=0.*pendingChecks.*read\(requestId\).*verify\(requestId,commands\)/);
	assert.match(guidance, /resume\(name,blockerId,text\).*takeover\(name,blockerId\)/);
	assert.match(guidance, /unless.*user.*asks.*member names.*route-.*workerId.*blindGroup/i);
	assert.doesNotMatch(guidance, /second-private-model|fixture/);
	assert.equal(JSON.stringify(f.session.getToolDefinition("swarm")!.parameters), schema);
	await submit("/swarm stop");
	assert.equal(status(), undefined);
	assert.equal(f.session.getToolDefinition("swarm"), undefined);

	// Pick the command from the slash menu without typing its argument.
	const editor = ui.defaultEditor;
	for (const ch of "/swarm") editor.handleInput(ch);
	await tick();
	assert.match(editor.render(140).join("\n"), /swarm models/);
	editor.handleInput("\x1b[B");
	editor.handleInput("\r");
	await tick();
	assert.equal(f.session.interactiveSwarm, undefined);
	assert.match(ui.editorContainer.render(140).join("\n"), /Swarm 模型池/);
	const picker = ui.editorContainer.children[0];
	picker.handleInput("\x1b[B");
	picker.handleInput("\r");
	picker.handleInput("\x13");
	assert.equal(ui.editorContainer.children[0], editor);
	assert.deepEqual(new Set((await f.session.swarmModelSelection()).enabledModelIds),
		new Set(["fixture/alpha-fixture", "fixture/second-private-model"]));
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
		{ action: "reveal", name: "a" }, { action: "status", name: "a" }, { action: "status" },
		{ action: "wait", continueTurn: true }, { action: "wait" },
		{ action: "read", sourceId: 1 }, { action: "read", sourceId: 1, requestId: "bad" },
		{ action: "read", cursor: "tr1." + "x".repeat(62) + "." }];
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
	assert.match(results[5], /wait.*alone/);
	assert.deepEqual(JSON.parse(results[6]), { waiting: false, reason: "no_active_work" });
	assert.equal(JSON.parse(results[4]).latestSourceId, 1);
	assert.equal(JSON.parse(results[7]).text, "/swarm explore fields");
	assert.match(results[8], /sourceId/);
	assert.match(results[9], /TOOL_ARGS_INVALID.*cursor.*maxLength/s);
});

const assignment = { action: "spawn", members: [{ name: "logic", capability: "observer", visibility: "shared",
	route: "primary", scope: "TUI", charter: "compare", brief: "inspect", deliverable: "claim", stopCondition: "evidence" }] };

test("compiled Swarm workers resolve Cloudflare paths and Azure deployments per request", { timeout: 30_000 }, async t => {
	const requests = new Map<string, unknown[]>();
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const { model, messages } = JSON.parse(body);
		const first = !messages.some((message: { role: string }) => message.role === "tool");
		const seen = requests.get(model) ?? [];
		requests.set(model, seen);
		seen.push([req.url, req.headers["x-member"], !!req.headers["cf-aig-authorization"]]);
		const delta = first ? { tool_calls: [{ index: 0, id: "read", type: "function",
			function: { name: "board_read", arguments: "{}" } }] } : { content: "done" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(sseFrames([{ id: "chat", choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }] }]));
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const origin = "http://127.0.0.1:" + address.port;
	const base = { ...ALPHA_MODEL, api: "openai-completions" as const };
	const models = [
		{ ...base, provider: "cloudflare-workers-ai", id: "direct", baseUrl: origin + "/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1" },
		{ ...base, provider: "cloudflare-ai-gateway", id: "gateway", baseUrl: origin + "/v1/{CLOUDFLARE_ACCOUNT_ID}/{CLOUDFLARE_GATEWAY_ID}/compat" },
		{ ...base, provider: "azure-openai-responses", id: "azure", baseUrl: "" },
	];
	const members = models.map(({ id }) => ({ ...assignment.members[0], name: id, route: id }));
	let turn = 0;
	const runtime = alphaModelRuntime(() => ++turn === 1 ? call(turn, { action: "spawn", members }) : response("finished"));
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, ...models];
	const calls = new Map<string, number>();
	runtime.getAuth = async model => {
		const id = typeof model === "string" ? model : model.id;
		const n = (calls.get(id) ?? 0) + 1;
		calls.set(id, n);
		const auth = id === "gateway" ? { headers: { "cf-aig-authorization": "Bearer fixture", Authorization: null } }
			: { apiKey: "offline-fixture" };
		return { auth, env: { CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_GATEWAY_ID: "edge",
			AZURE_OPENAI_BASE_URL: origin + "/openai/v1", AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "azure=slot-" + n } };
	};
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true, extensions: [
		(pi: ExtensionAPI) => { pi.on("before_provider_headers", (event, ctx) => {
			if (event.purpose === "swarm") event.headers["x-member"] = ctx.model!.id;
		}); },
	] });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), models.map(model => ({
		id: model.id, identity: modelIdentity(model), allowedUses: ["observer"], allowedThinking: ["off"], maxConcurrent: 1 })));
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm inspect routes");
	const team = f.session.interactiveSwarm!;
	await team.waitForIdle();
	assert.deepEqual(Object.fromEntries(requests), {
		direct: Array(2).fill(["/accounts/account/ai/v1/chat/completions", "direct", false]),
		gateway: Array(2).fill(["/v1/account/edge/compat/chat/completions", "gateway", true]),
		"slot-1": [["/openai/v1/chat/completions", "azure", false]],
		"slot-2": [["/openai/v1/chat/completions", "azure", false]],
	});
	for (const { name } of members) assert.equal(team.status(name).state, "completed");
});

test("compiled Swarm workers send a stable OpenCode session per member on chat and responses", { timeout: 30_000 }, async t => {
	const requests = new Map<string, unknown[]>();
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const { model } = JSON.parse(body);
		const seen = requests.get(model) ?? [];
		requests.set(model, seen);
		seen.push([req.headers["x-opencode-session"], req.headers["x-opencode-client"], req.headers["x-fixture"]]);
		res.writeHead(200, { "content-type": "text/event-stream" });
		if (req.url?.endsWith("/responses")) return res.end(sseFrames(textEvents()));
		const first = seen.length === 1;
		const delta = first ? { tool_calls: [{ index: 0, id: "read", type: "function",
			function: { name: "board_read", arguments: "{}" } }] } : { content: "done" };
		res.end(sseFrames([{ id: "chat", choices: [{ index: 0, delta, finish_reason: first ? "tool_calls" : "stop" }] }]));
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const base = { ...ALPHA_MODEL, provider: "opencode-go", baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const models = {
		hotpath: { ...base, id: "deepseek-v4.1-flash", api: "openai-completions" as const },
		art: { ...base, id: "muse-ember-1.1", compat: { sessionAffinityFormat: "openai-nosession" as const } },
		control: { ...base, id: "control", provider: "openai" },
	};
	const members = Object.keys(models).map(name => ({ ...assignment.members[0], name, route: name }));
	let turn = 0;
	const runtime = alphaModelRuntime(() => ++turn === 1 ? call(turn, { action: "spawn", members }) : response("finished"));
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, ...Object.values(models)];
	runtime.getAuth = async () => ({ auth: { apiKey: "offline-fixture", headers: { "x-fixture": "kept" } }, source: "api_key" });
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), Object.entries(models).map(([id, model]) => ({
		id, identity: modelIdentity(model), allowedUses: ["observer"], allowedThinking: ["off"], maxConcurrent: 1 })));
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm inspect routes");
	const team = f.session.interactiveSwarm!;
	await team.waitForIdle();
	const receipt = f.session.state.messages.find(m => m.role === "toolResult" && m.toolCallId === "control-1");
	assert.ok(receipt?.role === "toolResult" && receipt.content[0].type === "text");
	const ids = new Map<string, string>(JSON.parse(receipt.content[0].text).accepted.map(
		(m: { name: string; workerId: string }) => [m.name, m.workerId]));
	assert.equal(new Set([ids.get("hotpath"), ids.get("art"), f.sessionManager.getSessionId()]).size, 3);
	const chat = [ids.get("hotpath"), "superpi", "kept"];
	assert.deepEqual(Object.fromEntries(requests), {
		[models.hotpath.id]: [chat, chat],
		[models.art.id]: [[ids.get("art"), "superpi", "kept"]],
		[models.control.id]: [[undefined, undefined, "kept"]],
	});
	for (const { name } of members) assert.equal(team.status(name).state, "completed");
});

for (const overflow of [false, true]) test("a compiled worker crosses 128 messages and " + (overflow ? "hands off a provider overflow once" : "finishes normally"), { timeout: 30_000 }, async t => {
	let requests = 0;
	const server = createServer((req, res) => {
		req.resume();
		const step = ++requests;
		if (step >= 66 && overflow) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens", code: "context_length_exceeded" } }));
			return;
		}
		const delta = step >= 66 ? { content: "long investigation delivered" } : { tool_calls: [{ index: 0, id: "read-" + step, type: "function",
			function: { name: "board_read", arguments: "{}" } }] };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "reader", choices: [{ index: 0, delta,
			finish_reason: step >= 66 ? "stop" : "tool_calls" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "reader",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	let turn = 0, wake = "", receipt = "";
	const finished = new Pending<void>();
	const runtime = alphaModelRuntime((_model, context) => {
		if (++turn === 1) return call(turn, { action: "spawn", members: [{ ...assignment.members[0], route: "reader" }] });
		if (turn === 2) {
			wake = JSON.stringify(context.messages.at(-1));
			return call(turn, { action: "read", name: "logic" });
		}
		receipt = JSON.stringify(context.messages.at(-1));
		finished.resolve();
		return response("Taking over the remaining investigation.");
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "reader", identity: modelIdentity(model), allowedUses: ["observer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm inspect");
	const team = f.session.interactiveSwarm!;
	await team.waitForIdle();
	await finished.promise;
	await f.session.waitForIdle();
	assert.equal(requests, 66);
	if (overflow) {
		assert.match(wake, /context_limit.*logic/);
		assert.match(receipt, /handed_off.*No conclusion/);
	} else {
		assert.match(wake, /reasons.*quiet/);
		assert.match(receipt, /long investigation delivered/);
	}
	assert.equal(turn, 3);
	assert.equal(team.resident, 0);
	assert.equal(team.unfinished, false);
	assert.equal(team.summary().done, overflow ? 0 : 1);
	assert.deepEqual(f.internal.workerDock.render(100), []);
	assert.doesNotMatch(f.internal.chatContainer.render(120).join("\n"), /Private Swarm|context_limit/);
});

function heldTeam(maxConcurrent = 1) {
	const team = new SwarmTeam({ maxConcurrent, maxTasks: 4 }, async () => true, () => {
		const job = new Pending<never>();
		return { async start() {}, submit: () => job.promise, cancel() { job.reject(Error("cancelled")); }, async close() {} };
	});
	team.wake.setBusy(true);
	return team;
}

test("an exclusive spawn hands off before the next CodeMode search, read and note", { timeout: 20_000 }, async t => {
	const release = new Pending<void>();
	let requests = 0;
	const server = createServer(async (req, res) => {
		req.resume();
		const step = ++requests;
		if (step === 1) await release.promise;
		const tool = step === 1 ? ["read", { path: "source.txt" }] :
			step === 2 ? ["write", { path: "source.txt", content: "committed-row" }] :
			step === 3 ? ["board_post", { kind: "note", to: "coordinator", text: "ready", wait: true }] : undefined;
		const delta = tool ? { tool_calls: [{ index: 0, id: "worker-" + step, type: "function",
			function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : { content: "ready" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "writer", choices: [{ index: 0, delta,
			finish_reason: tool ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { release.resolve(); server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "author",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const author = { ...assignment.members[0], route: "author", capability: "implementer", scope: "source.txt" };
	let turn = 0;
	const finished = new Pending<void>();
	const runtime = alphaModelRuntime(() => {
		switch (++turn) {
			case 1: return call(turn, { action: "spawn", members: [author], continueTurn: true });
			case 2: return call(turn, { code: 'text((await tools.bash({command:"grep -n row source.txt"})).content[0].text)' }, "codemode");
			case 3: return call(turn, { code: 'text((await tools.read({path:"source.txt"})).content[0].text)' }, "codemode");
			case 4: return call(turn, { action: "post", name: author.name, kind: "note", text: "seen" });
			default: finished.resolve(); return response("final report");
		}
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "author", identity: modelIdentity(model), allowedUses: ["implementer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	writeFileSync(join(f.root, "source.txt"), "old-row");
	await f.internal.defaultEditor.onSubmit("/swarm update the row");
	const team = f.session.interactiveSwarm!;
	const beforeRelease = turn;
	release.resolve();
	await team.waitForIdle();
	await finished.promise;
	await f.session.waitForIdle();
	const results: string[] = [];
	for (const e of f.sessionManager.getBranch()) {
		if (e.type !== "message" || e.message.role !== "toolResult") continue;
		results.push(e.message.content.map(part => part.type === "text" ? part.text : "").join("\n"));
	}
	assert.equal(beforeRelease, 1, JSON.stringify(results));
	assert.equal(turn, 5);
	assert.equal(requests, 4);
	assert.equal(results.length, 4);
	assert.equal(JSON.parse(results[0]).waiting, true);
	assert.match(results[1], /1:committed-row/);
	assert.match(results[2], /committed-row/);
	assert.match(results[3], /^[a-f0-9-]{36}$/);
	assert.doesNotMatch(f.internal.chatContainer.render(120).join("\n"), /Swarm workspace is busy|Use post with/);
});

test("a scope return reaches the coordinator after an early read and note without a new worker action", { timeout: 20000 }, async t => {
	const release = new Pending<void>(), waiting = new Pending<void>(), finished = new Pending<void>();
	let requests = 0;
	const server = createServer(async (req, res) => {
		req.resume();
		const step = ++requests;
		if (step === 2) await release.promise;
		const post = step === 1 ? { kind: "blocked", text: "config outside scope" } :
			step === 2 ? { kind: "note", text: "tests ready", wait: true } : undefined;
		const delta = post ? { tool_calls: [{ index: 0, id: "worker-" + step, type: "function",
			function: { name: "board_post", arguments: JSON.stringify({ ...post, to: "coordinator" }) } }] } : { content: "partial" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "scope-" + step, choices: [{ index: 0, delta,
			finish_reason: post ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { release.resolve(); server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "scope",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const prompts: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		prompts.push(JSON.stringify(last));
		const turn = prompts.length;
		switch (turn) {
			case 1: return call(turn, { action: "spawn", members: [
				{ name: "writer", capability: "implementer", route: "local", scope: "tests.ts", brief: "cover the case" },
				{ name: "audit", capability: "verifier", route: "local", scope: "tests.ts", brief: "review the change" },
			] });
			case 2: return call(turn, { action: "read" });
			case 3: {
				assert.ok(last?.role === "toolResult" && last.content[0].type === "text");
				return call(turn, { action: "read", cursor: JSON.parse(last.content[0].text).cursor });
			}
			case 4: return call(turn, { action: "post", kind: "note", name: "writer", text: "I will integrate" });
			case 5: waiting.resolve(); return call(turn, { action: "wait" });
			default: finished.resolve(); return response("integration still pending");
		}
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "local", identity: modelIdentity(model), allowedUses: ["implementer", "verifier"],
		allowedThinking: ["off"], maxConcurrent: 2 }]);
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm finish the tests and integration");
	const team = f.session.interactiveSwarm!;
	await waiting.promise;
	await f.session.waitForIdle();
	assert.equal(team.status("writer").state, "working");
	release.resolve();
	await finished.promise;
	await f.session.waitForIdle();
	assert.equal(requests, 3);
	assert.equal(team.status("writer").reason, "handed_off");
	assert.equal(team.status("audit").state, "killed");
	assert.equal(team.unfinished, true);
	assert.deepEqual(f.internal.workerDock.render(120), []);
	assert.match(prompts.at(-1)!, /config outside scope.*skippedReview.*audit.*takeover/);
	assert.doesNotMatch(f.internal.chatContainer.render(120).join("\n"), /config outside scope|skippedReview/);
});

test("Swarm rechecks local evidence, CodeMode owner overlap and nonzero exits before parallel follow-ups", { timeout: 30000 }, async t => {
	const authors = ["rain", "street", "dusk"];
	const counts = new Map<string, number>();
	const active = new Set<string>();
	const ready = new Pending<void>();
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const name = authors.find(key => body.includes("initial-" + key))!;
		const step = (counts.get(name) ?? 0) + 1;
		counts.set(name, step);
		if (step === 4) {
			active.add(name);
			if (active.size === authors.length) ready.resolve();
			await ready.promise;
		}
		const tool = step === 1 ? ["write", { path: name + ".ts", content: "before" }] :
			step === 2 ? ["board_post", { kind: "note", to: "coordinator", text: "ready", wait: true }] :
			step === 4 ? ["board_read", {}] : undefined;
		const delta = tool ? { tool_calls: [{ index: 0, id: "worker-" + step, type: "function",
			function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : { content: "done" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "reply-" + step, choices: [{ index: 0, delta,
			finish_reason: tool ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { ready.resolve(); server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "replan",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const work = { action: "post", kind: "work", requestId: "repair-2",
		assignments: authors.map(name => ({ name, text: "check updated " + name })) };
	const finished = new Pending<void>();
	const inputs: string[] = [];
	const prompts = new Set<string | undefined>();
	const runtime = alphaModelRuntime((_model, context) => {
		prompts.add(context.systemPrompt);
		inputs.push(JSON.stringify(context.messages.at(-1)));
		const turn = inputs.length;
		switch (turn) {
			case 1: return call(turn, { action: "spawn", members: authors.map(name => ({ name, capability: "implementer",
				brief: "initial-" + name, route: "local", scope: name + " layer" })) });
			case 2: return call(turn, { action: "read" });
			case 3: case 4: return call(turn, { code: 'text("local evidence")' }, "codemode");
			case 5: return call(turn, { code: 'await batch(["rain.ts","street.ts","dusk.ts"].map(path => ({tool:"read",args:{path}})))' }, "codemode");
			case 6: return call(turn, { code: 'text((await tools.bash({command:"exit 7"})).content)' }, "codemode");
			case 7: return call(turn, { action: "status" });
			case 8: case 9: return call(turn, work);
			case 10: return call(turn, { ...work, assignments: work.assignments.slice(1) });
			default: finished.resolve(); return response("complete");
		}
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "local", identity: modelIdentity(model), allowedUses: ["implementer"],
		allowedThinking: ["off"], maxConcurrent: 3 }]);
	await f.mode.init();
	await f.internal.defaultEditor.onSubmit("/swarm deliver the weather demo");
	await finished.promise;
	await f.session.waitForIdle();
	assert.equal(prompts.size, 1);
	assert.match(inputs[1], /deliver the weather demo.*rain layer.*street layer.*dusk layer/);
	assert.match(inputs[3], /Private Swarm coordination/);
	assert.doesNotMatch(inputs[4], /Private Swarm coordination/);
	assert.match(inputs[5], /different members.*revisited.*revisited.*revisited/);
	assert.match(inputs[6], /nonzero exit/);
	assert.match(inputs[7], /Status alone.*taskRevision.*rootSourceId.*latestSourceId/);
	assert.doesNotMatch(inputs[7], /deliver the weather demo/);
	assert.match(inputs[8], /Private Swarm status/);
	assert.match(inputs[10], /Conflicting post requestId/);
	assert.equal(active.size, 3);
	assert.deepEqual([...counts.values()], [5, 5, 5]);
	assert.equal(f.session.interactiveSwarm!.summary().done, 3);
	assert.doesNotMatch(f.internal.chatContainer.render(140).join("\n"), /Private Swarm coordination/);
});

test("post(work) hands off again when a waiting writer resumes, and a retry does not run it twice", async t => {
	const done = new Pending<{ status: "waiting"; text: string }>();
	let runs = 0;
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 4 }, async () => true, () => ({
		async start() {},
		async submit() { return ++runs === 1 ? { status: "waiting", text: "ready" } as const : done.promise; },
		cancel() { done.reject(Error("cancelled")); },
		async close() {},
	}));
	team.wake.setBusy(true);
	const author = { ...assignment.members[0], capability: "implementer" };
	const work = { action: "post", name: author.name, kind: "work", requestId: "follow-up", text: "update" };
	let turn = 0;
	const runtime = alphaModelRuntime(() => {
		switch (++turn) {
			case 1: return call(turn, { action: "spawn", members: [author] });
			case 2: case 3: return call(turn, work);
			case 4: return call(turn, { action: "post", kind: "note", name: author.name, text: "context" });
			default: return response("done");
		}
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(team);
	await f.session.prompt("delegate");
	await team.waitForIdle();
	assert.equal(turn, 1);
	assert.equal(team.status(author.name).state, "waiting");
	team.wake.acknowledge(team.wake.snapshot());
	await f.session.prompt("follow up");
	assert.equal(turn, 2);
	assert.equal(team.active(), 1);
	assert.throws(() => team.enterParent("read", {}), /exclusive write/);
	await f.session.prompt("retry the receipt and add a note");
	assert.equal(turn, 5);
	assert.equal(team.active(), 1);
	const receipts = f.sessionManager.getBranch().flatMap(e => e.type === "message" && e.message.role === "toolResult" &&
		e.message.content[0]?.type === "text" ? [e.message.content[0].text] : []);
	assert.equal(receipts[1], receipts[2]);
	assert.match(receipts[3], /^[a-f0-9-]{36}$/);
	done.resolve({ status: "waiting", text: "updated" });
	await team.waitForIdle();
	assert.equal(team.wake.hasPending, true);
	team.wake.acknowledge(team.wake.snapshot());
	assert.equal(runs, 2);
	assert.equal(team.wake.hasPending, false);
	team.enterParent("read", {})();
});

test("spawn accepts requestId with continueTurn, commits once, and keeps receipts separate from work", async t => {
	const team = heldTeam();
	const accept = t.mock.method(team, "accept");
	const requestId = "inspect-scripts-1";
	const member = { ...assignment.members[0], capability: "observer-shell" };
	const spawn = { action: "spawn", requestId, continueTurn: true, members: [member] };
	const inputs = [{ ...spawn, members: [{ ...member, route: "unauthorized" }] }, spawn,
		{ ...spawn, members: [{ ...member, workspace: "inherit", context: "fresh" }] },
		{ ...spawn, members: [{ ...member, name: "other" }] }, { ...spawn, continueTurn: false },
		{ ...spawn, cursor: "wrong" }, { action: "post", name: member.name, kind: "note", text: "context", requestId }];
	let turn = 0;
	const results: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.content[0]?.type === "text") results.push(last.content[0].text);
		return turn < inputs.length ? call(turn, inputs[turn++]) : response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(team);
	await f.session.prompt("inspect scripts");
	assert.match(results[0], /unauthorized/);
	const first = JSON.parse(results[1]), repeated = JSON.parse(results[2]);
	assert.equal(first.reason, "continue_turn");
	assert.equal(repeated.waiting, false);
	assert.equal(repeated.reason, "already_accepted");
	assert.deepEqual(repeated.accepted, first.accepted);
	assert.match(results[3], /Conflicting spawn requestId/);
	assert.match(results[4], /Conflicting spawn requestId/);
	assert.match(results[5], /spawn.*members.*continueTurn.*requestId/);
	assert.match(results[6], /^[a-f0-9-]{36}$/);
	assert.equal(accept.mock.callCount(), 1);
	assert.equal(team.resident, 1);
});

test("notes support call-scoped receipts while work keeps explicit retry protection", async t => {
	const team = heldTeam();
	const post = t.mock.method(team, "post");
	const note = { action: "post", kind: "note", name: "logic", text: "context" };
	const inputs = [{ ...assignment, continueTurn: true }, note, { ...note, requestId: "control-1" },
		{ ...note, requestId: "control-1" }, { ...note, requestId: "control-1", text: "changed" },
		{ ...note, kind: "work" }, { ...note, cursor: "other" }, { ...note, requestId: "" }, note];
	let turn = 0;
	const results: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.content[0]?.type === "text") results.push(last.content[0].text);
		// The same provider call ID can appear on different assistant messages.
		return turn < inputs.length ? call(inputs[turn] === note ? 1 : turn, inputs[turn++]) : response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(team);
	await f.session.prompt("send notes");
	assert.match(results[1], /^[a-f0-9-]{36}$/);
	assert.notEqual(results[1], results[2]);
	assert.equal(results[2], results[3]);
	assert.match(results[4], /Conflicting post/);
	assert.match(results[5], /work.*requestId/);
	assert.match(results[6], /post/);
	assert.match(results[7], /requestId|length/i);
	assert.match(results[8], /^[a-f0-9-]{36}$/);
	assert.notEqual(results[8], results[1]);
	assert.equal(post.mock.callCount(), 3);
});

test("an interrupted writer spawn reminds the coordinator and admits a native CodeMode preview then commit", { timeout: 15000 }, async t => {
	const team = heldTeam(2);
	team.selectTask("implement in parallel");
	const paths = ["manifest.json", "project.cfg", "publish.py"];
	const spawn = { action: "spawn", continueTurn: false, members: [
		{ ...assignment.members[0], name: "author", scope: "owned.ts", capability: "implementer" },
		{ ...assignment.members[0], name: "review", scope: "review.ts", capability: "verifier" },
	] };
	const code = `const paths = ${JSON.stringify(paths)};
		await batch(paths.map(path => ({tool:"read",args:{path}})));
		const operations = paths.map(path => ({operation:"edit",path,edits:[{oldText:"before",newText:"after"}]}));
		const preview = await tools.file_batch({operations,dryRun:true});
		if (preview.isError || preview.details.failed) throw Error("preview failed");
		text((await tools.file_batch({operations})).content);`;
	const seen: string[] = [], prompts: (string | undefined)[] = [];
	let session: Awaited<ReturnType<typeof alphaSession>>["session"];
	const runtime = alphaModelRuntime((_model, context) => {
		seen.push(JSON.stringify(context.messages.slice(-2)));
		prompts.push(context.systemPrompt);
		switch (seen.length) {
			case 1:
				// Input arrives before the author has even acquired its turn.
				void session.steer("also update the independent files");
				return call(1, spawn);
			case 2: return call(2, { code }, "codemode");
			case 3: void session.followUp("check the handoff"); break;
		}
		return response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	session = f.session;
	t.after(() => f.release());
	await f.mode.init();
	for (const path of paths) writeFileSync(join(f.root, path), "before");
	await session.startSwarm(team);
	const epoch = team.epoch;
	const admissions = t.mock.method(team, "acquireTool");
	await session.prompt("delegate the implementation");
	for (const entry of f.sessionManager.getBranch()) if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError)
		assert.fail(JSON.stringify(entry.message.content).slice(0, 1200));
	assert.equal(seen.length, 4);
	assert.match(seen[1], /Authors are still working.*file_batch.*owned\.ts.*also update the independent files/);
	assert.doesNotMatch(seen[1], /review\.ts/);
	assert.match(seen[2], /file_batch: completed/);
	assert.match(seen[3], /Authors are still working.*owned\.ts.*check the handoff/);
	assert.equal(team.status("review").queueReason, "dependency");
	const batches = admissions.mock.calls.filter(c => c.arguments[0] === "file_batch");
	const targets = paths.map(path => join(realpathSync.native(f.root), path));
	assert.deepEqual(batches.map(batch => batch.arguments[6]), [
		{ operation: "file_batch", paths: targets, preview: true }, { operation: "file_batch", paths: targets },
	]);
	assert.equal(team.epoch, epoch + 1);
	for (const path of paths) assert.equal(readFileSync(join(f.root, path), "utf8"), "after");
	await session.prompt("one more detail");
	assert.match(seen[4], /Authors are still working.*owned\.ts.*one more detail/);
	assert.equal(new Set(prompts).size, 1);
	const notes = f.sessionManager.getBranch().filter(e => e.type === "custom_message" && e.customType === "swarm-coordinator" && !e.display);
	assert.equal(notes.length, 3);
	await session.stopSwarm();
	await session.prompt("next task");
	assert.equal(seen.length, 6);
	assert.doesNotMatch(seen[5], /Authors are still working/);
});

test("a queued coordinator batch rechecks an author's new revision and never overwrites it", { timeout: 15000 }, async t => {
	const team = heldTeam(2);
	team.selectTask("implement changes");
	const seen: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		seen.push(JSON.stringify(context.messages.slice(-2)));
		switch (seen.length) {
			case 1: return call(1, { action: "spawn", members: [
				{ ...assignment.members[0], name: "author", scope: "owned.ts", capability: "implementer" },
				{ ...assignment.members[0], name: "review", capability: "verifier" },
			] });
			case 2: return call(2, { code: 'text((await tools.read({path:"owned.ts"})).content)' }, "codemode");
			case 4: return call(4, { code: `text((await tools.file_batch({operations:[
				{operation:"edit",path:"owned.ts",edits:[{oldText:"before",newText:"coordinator"}]}
			]})).content)` }, "codemode");
		}
		return response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const path = join(realpathSync.native(f.root), "owned.ts");
	writeFileSync(path, "before");
	await f.session.startSwarm(team);
	await f.session.prompt("delegate");
	await f.session.prompt("read the file");
	assert.match(seen[2], /before/);
	const waiting = new Pending<void>();
	team.activity.changed = () => { if (team.activity.toolWait === "file") waiting.resolve(); };
	const release = await team.acquireTool("edit", { path }, false, "author");
	const attempted = f.session.prompt("attempt a conflicting edit");
	try {
		await Promise.race([attempted, waiting.promise]);
		assert.equal(team.activity.toolWaitCount, 1);
		writeFileSync(path, "before\nauthor change");
	} finally { release(); }
	await attempted;
	assert.match(seen[4], /STALE|changed since|TARGET_CHANGED/);
	assert.equal(readFileSync(path, "utf8"), "before\nauthor change");
	assert.equal(team.activity.toolWaitCount, 0);
	team.kill("author");
	await tick();
	await f.session.prompt("after handoff");
	assert.doesNotMatch(seen[5], /Authors are still working/);
});

test("CodeMode identifies the occupied file in a mixed file_batch before preview or commit and accepts the split", { timeout: 15000 }, async t => {
	const team = heldTeam(2);
	team.selectTask("implement changes");
	const paths = ["first.ts", "owned.ts", "last.ts"];
	const operations = paths.map(path => ({ operation: "write", mode: "create", path, content: "created" }));
	const independent = [operations[0], operations[2]];
	const seen: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		seen.push(JSON.stringify(context.messages.at(-1)));
		const turn = seen.length;
		if (turn === 1) return call(turn, { action: "spawn", members: [
			{ ...assignment.members[0], name: "author", scope: "owned.ts", capability: "implementer" },
			{ ...assignment.members[0], name: "review", capability: "verifier" },
		] });
		if (turn === 2 || turn === 4 || turn === 6) {
			const args = { operations: turn === 6 ? independent : operations, dryRun: turn === 2 };
			return call(turn, { code: `text((await tools.file_batch(${JSON.stringify(args)})).content)` }, "codemode");
		}
		return response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(team);
	await f.session.prompt("delegate");
	const epoch = team.epoch;
	const busy = join(realpathSync.native(f.root), "owned.ts");
	const release = await team.acquireTool("write", { path: busy }, false, "author");
	let queued = false;
	team.activity.changed = () => { if (!queued && team.activity.toolWait) { queued = true; release(); } };
	try {
		for (const prompt of ["preview", "commit"]) {
			await f.session.prompt(prompt);
			assert.equal(queued, false);
			const result = seen.at(-1)!;
			assert.match(result, /SWARM_BATCH_CONFLICT.*#2 .*owned\.ts.*write.*Nothing ran.*independent/);
			assert.doesNotMatch(result, /first\.ts|last\.ts/);
			assert.equal(team.epoch, epoch);
			for (const path of paths) assert.equal(existsSync(join(f.root, path)), false);
		}
		await f.session.prompt("create independent files");
		assert.match(seen.at(-1)!, /file_batch: completed/);
		assert.equal(team.epoch, epoch + 1);
		assert.equal(queued, false);
		assert.equal(existsSync(busy), false);
		for (const item of independent) assert.equal(readFileSync(join(f.root, item.path), "utf8"), "created");
	} finally { if (!queued) release(); }
});

test("CodeMode file_batch edits four independent targets during two observer turns", async t => {
	const team = heldTeam(2);
	const paths = ["manifest.json", "overrides.json", "index.json", "publish.py"];
	const inputs = [
		{ action: "spawn", continueTurn: true, members: [
			{ ...assignment.members[0], scope: "logic.ts" },
			{ ...assignment.members[0], name: "art", scope: "art.ts", brief: "Check the effect in draw.ts" },
		] },
		{ code: `const paths = ${JSON.stringify(paths)};
			await batch(paths.map(path => ({tool:"read",args:{path}})));
			const operations = paths.map(path => ({operation:"edit",path,edits:[{oldText:"before",newText:"after"}]}));
			text((await tools.file_batch({operations})).content)` },
		{ code: 'await tools.file_batch({operations:[{operation:"copy",path:"publish.py",destination:"copied.py"},{operation:"write",mode:"create",path:"new.py",content:"created"}]})' },
		{ code: 'await tools.file_batch({operations:[{operation:"move",path:"copied.py",destination:"snapshot.py"},{operation:"delete",path:"new.py"}]})' },
	];
	const replies: string[] = [];
	let turn = 0;
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.content[0]?.type === "text") replies.push(last.content[0].text);
		const index = turn++;
		return index < inputs.length ? call(index + 1, inputs[index]!, index ? "codemode" : "swarm") : response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	for (const path of paths) writeFileSync(join(f.root, path), "before");
	await f.session.startSwarm(team);
	const admissions = t.mock.method(team, "acquireTool");
	await f.session.prompt("inspect two files and update four independent ones");
	for (const entry of f.sessionManager.getBranch()) if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError) {
		assert.fail(JSON.stringify(entry.message.content).slice(0, 1200));
	}
	assert.equal(team.active(), 2);
	const batches = admissions.mock.calls.filter(c => c.arguments[0] === "file_batch");
	assert.equal(batches.length, 3);
	const scope = batches[0].arguments[6];
	assert.ok(scope && typeof scope !== "string");
	// Windows can expose TEMP through an 8.3 alias. Native authorization binds the resolved paths.
	const canonicalRoot = realpathSync.native(f.root);
	assert.deepEqual(scope.paths, paths.map(path => join(canonicalRoot, path)));
	for (const mixed of batches.slice(1)) assert.deepEqual(mixed.arguments[6], { operation: "file_batch" });
	assert.match(JSON.parse(replies[0]).guidance, /file_batch.*scope/);
	assert.match(replies[1], /file_batch: completed/);
	assert.equal(replies.length, inputs.length);
	for (const reply of replies.slice(1)) assert.match(reply, /CODEMODE_OK/);
	for (const path of paths) assert.equal(readFileSync(join(f.root, path), "utf8"), "after");
	assert.equal(existsSync(join(f.root, "copied.py")), false);
	assert.equal(existsSync(join(f.root, "new.py")), false);
	assert.equal(readFileSync(join(f.root, "snapshot.py"), "utf8"), "after");
});

test("continueTurn reminds the coordinator about claimed files before a disjoint CodeMode edit", async t => {
	const team = heldTeam(2);
	const inputs = [
		{ action: "spawn", continueTurn: true, members: [
			{ ...assignment.members[0], scope: "logic.ts" },
			{ ...assignment.members[0], name: "art", scope: "art.ts", brief: "Check the effect in draw.ts" },
		] },
		{ code: 'text((await tools.read({path:"other.ts"})).content)' },
		{ code: 'text(await tools.edit({path:"other.ts",edits:[{oldText:"before",newText:"after"}]}))' },
	];
	const replies: string[] = [];
	let turn = 0;
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.content[0]?.type === "text") replies.push(last.content[0].text);
		const index = turn++;
		return index < inputs.length ? call(index + 1, inputs[index]!, index ? "codemode" : "swarm") : response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	writeFileSync(join(f.root, "other.ts"), "before");
	await f.session.startSwarm(team);
	await f.session.prompt("inspect two files and edit the third");
	assert.equal(team.active(), 2);
	assert.doesNotMatch(replies[2], /workspace is busy/);
	assert.equal(readFileSync(join(f.root, "other.ts"), "utf8"), "after");
	const receipt = JSON.parse(replies[0]);
	assert.match(receipt.guidance, /Before.*edit.*scope.*brief.*wait.*handoff/i);
	assert.deepEqual(receipt.scopes, [{ name: "logic", scope: "logic.ts" }, { name: "art", scope: "art.ts" }]);
});

test("a blind review reminds an interrupted coordinator until backend cleanup releases the lease", async t => {
	const closing = new Pending<void>(), release = new Pending<void>();
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, async () => true, () => ({
		async start() {}, async submit() { return { status: "done", text: "sealed result" } as const; },
		cancel() {}, async close() { closing.resolve(); await release.promise; },
	}));
	team.wake.setBusy(true);
	const seen: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		seen.push(JSON.stringify(context.messages.slice(-2)));
		if (seen.length === 1) return call(1, { action: "spawn", continueTurn: true, members: [
			{ ...assignment.members[0], visibility: "blind", blindGroup: "first", scope: "hidden.ts" },
		] });
		return response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => { release.resolve(); return f.release(); });
	await f.mode.init();
	await f.session.startSwarm(team);
	await f.session.prompt("investigate");
	await closing.promise;
	assert.match(seen[1], /entire workspace read-only/);
	assert.equal(team.active(), 0);
	assert.throws(() => team.enterParent("edit", {}), /stable snapshot/);
	await f.session.prompt("additional request");
	assert.match(seen[2], /Review in progress.*workspace read-only.*handoff.*additional request/);
	assert.doesNotMatch(seen[2], /hidden\.ts|sealed result/);
	release.resolve();
	await team.waitForIdle();
	await f.session.prompt("after cleanup");
	assert.doesNotMatch(seen[3], /Review in progress/);
});

for (const scenario of ["wait", "status", "read", "progress", "ready"]) test("nonblocking handoff: " + scenario, async t => {
	const team = heldTeam();
	let turn = 0;
	const runtime = alphaModelRuntime((_model, context) => {
		if (++turn === 1) return call(turn, { ...assignment, continueTurn: true });
		if (turn === 2) {
			if (scenario === "ready") team.wake.raise("route", "decision");
			return call(turn, { action: scenario === "wait" || scenario === "ready" ? "wait" : scenario === "read" ? "read" : "status" });
		}
		if (scenario === "ready") return response("handle now");
		if (scenario === "progress" && turn === 3) team.invalidate();
		if (turn <= 4 && context.messages.at(-1)?.role === "toolResult")
			return call(turn, { action: scenario === "status" ? "status" : "read" });
		return response("user reply");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(team);
	await f.session.prompt("delegate");
	assert.equal(turn, scenario === "wait" ? 2 : scenario === "progress" ? 4 : 3);
	assert.ok(f.session.isIdle);
	const results = f.sessionManager.getBranch().flatMap(e => e.type === "message" && e.message.role === "toolResult" &&
		e.message.content[0]?.type === "text" ? [JSON.parse(e.message.content[0].text)] : []);
	assert.equal(results[0].reason, "continue_turn");
	if (scenario === "wait") assert.deepEqual(results[1], { waiting: true, reason: "waiting" });
	if (scenario === "ready") assert.deepEqual(results[1], { waiting: false, reason: "wake_ready" });
	const previous = turn;
	await f.session.prompt("interjection");
	assert.equal(turn, previous + 1);
	assert.equal(team.active(), 1);
});

test("a yielding spawn never ends a mixed batch before CodeMode output reaches the model", async t => {
	const team = heldTeam();
	let turns = 0;
	const seen: string[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		if (++turns === 1) {
			const msg = alphaMessage([{ type: "toolCall", name: "swarm", id: "spawn-call", arguments: assignment },
				{ type: "toolCall", name: "codemode", id: "local-call", arguments: { code: 'text("local-proof")' } }]);
			msg.stopReason = "toolUse";
			return finalStream(msg);
		}
		for (const m of context.messages) if (m.role === "toolResult" && !m.isError)
			seen.push(m.toolCallId + " " + m.content.map(part => part.type === "text" ? part.text : "").join("\n"));
		return response("used local proof");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(team);
	await f.session.prompt("delegate and check");
	assert.equal(turns, 2);
	assert.equal(seen.length, 2);
	assert.match(seen[0], /spawn-call .*"waiting":true/);
	assert.match(seen[1], /local-call .*local-proof/s);
});

test("interruption holds a coalesced wake through inspection until an explicit task, after the tool pair", async t => {
	let turn = 0;
	const runtime = alphaModelRuntime(() => ++turn === 1 ? call(turn, { action: "status" }) : response("summary"));
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const submit = f.internal.defaultEditor.onSubmit;
	await startTeam(f.internal);
	const gate = f.session.interactiveSwarm!.wake;
	await f.session.abort();
	gate.raise("quiet", "1");
	gate.raise("route", "worker");
	assert.equal(f.session.interactiveSwarm?.unfinished, true);
	assert.equal(f.session.interactiveSwarm?.activity.paused, true);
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

for (const strategy of ["explore", "boost"]) test(strategy + " waits for both isolated submissions, then delivers one private barrier and reveal", { timeout: 25_000 }, async t => {
	const boost = strategy === "boost";
	const liveTimers = new Set<NodeJS.Timeout>();
	let deadlines = 0;
	if (boost) {
		const arm = globalThis.setTimeout, disarm = globalThis.clearTimeout;
		t.mock.method(globalThis, "setTimeout", (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
			const timer = arm(callback, ms, ...args);
			if (ms === SLOW_RESPONSE_MS) { liveTimers.add(timer); deadlines++; }
			return timer;
		});
		t.mock.method(globalThis, "clearTimeout", (timer: NodeJS.Timeout) => {
			liveTimers.delete(timer);
			return disarm(timer);
		});
	}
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
	let turn = boost ? -1 : 0, receipt = "", wake = "", guidanceText = "";
	let handoff: Context["messages"] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		const last = context.messages.at(-1);
		if (boost && turn === 0) guidanceText = JSON.stringify(last?.content);
		if (turn === 1) {
			handoff = context.messages.slice();
			const result = context.messages.at(-2);
			if (result?.role === "toolResult" && result.content[0]?.type === "text") receipt = result.content[0].text;
			wake = JSON.stringify(last?.content);
		}
		switch (++turn) {
			case 0: return call(turn, { action: "models" });
			case 1: return call(turn, { action: "spawn", members });
			case 2: return call(turn, { action: "reveal", blindGroup: "first" });
			case 3:
				if (boost) return call(turn, { action: "spawn", members: [{ ...members[0], visibility: "shared",
					blindGroup: undefined, name: "critic", brief: "challenge with a counterexample" }] });
		}
		revealed.resolve();
		return finalStream(alphaMessage([{ type: "thinking", thinking: "private-wake" }, { type: "text", text: "conclusion" }]));
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "inspect", identity: modelIdentity(model), allowedUses: ["observer"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const submit = f.internal.defaultEditor.onSubmit;
	await submit("/swarm " + strategy + " rendering");
	const team = f.session.interactiveSwarm!;
	await second.promise;
	if (boost) {
		assert.equal(liveTimers.size, 1);
		assert.equal(liveTimers.values().next().value?.hasRef(), false);
		assert.match(guidanceText, /Boost:.*blind.*counterexample.*never by vote.*recheck/i);
	}
	assert.equal(turn, 1);
	assert.ok(f.session.isIdle);
	const ui = f.internal;
	const chat = ui.chatContainer;
	const before = chat.render(100);
	const history = f.sessionManager.getBranch();
	const userOnly = history.filter(e => e.type !== "message" || e.message.role === "user");
	chat.clear();
	ui.renderSessionEntries(userOnly);
	assert.deepEqual(before, chat.render(100));
	chat.clear();
	ui.renderSessionEntries(history);
	assert.deepEqual(chat.render(100), before);
	assert.ok(history.some(e => e.type === "message" && e.message.role === "toolResult" && e.swarmCallEntryId));
	assert.equal(team.outcome("layout"), undefined);
	assert.ok(requests.every(body => body.includes("inspect\\n\\t")));
	assert.throws(() => team.reveal("first"), /not ready/);
	assert.doesNotMatch(requests[1], /sealed-answer|board_post|board_read/);
	release.resolve();
	await team.waitForIdle();
	await revealed.promise;
	await f.session.waitForIdle();
	await tick();
	assert.equal(turn, boost ? 4 : 3);
	const { accepted, guidance, waiting } = JSON.parse(receipt);
	assert.equal(waiting, true);
	assert.deepEqual(accepted.map((item: { name: string }) => item.name), ["layout", "render"]);
	assert.ok(accepted.every((item: { workerId: string }) => item.workerId));
	assert.match(guidance, /accepted.*completion.*end.*turn.*wake/i);
	assert.match(guidance, /do not poll.*announce.*member.*route.*group/i);
	assert.match(wake, /evidence.*uncertaint.*unless.*user.*asks.*barrier/i);
	assert.equal(team.outcome("render")?.text, "sealed-answer-2");
	if (boost) {
		assert.equal(team.outcome("critic")?.text, "sealed-answer-3");
		assert.equal(team.summary().boost?.revealed, true);
		assert.equal(deadlines, 3);
		assert.equal(liveTimers.size, 0);
	}
	assert.match(f.internal.chatContainer.render(150).join("\n"), /conclusion/);
	assert.doesNotMatch(f.internal.chatContainer.render(150).join("\n"), /private-wake|sealed-answer|Private Swarm|workerId|do not poll/i);
	await submit("/swarm stop");
	if (boost) return;
	assert.deepEqual(handoff.slice(-3).map(m => m.role), ["assistant", "toolResult", "user"]);
	for (const api of ["openai-completions", "openai-responses", "openai-codex-responses", "anthropic-messages", "google-generative-ai"] as const)
		await t.test("wake after tool result on " + api, async probe => {
			const target = prefixModels[api], transport = await prefixTransport(probe, target);
			const reply = await transport.stream(target, { messages: handoff }, {}).result();
			assert.equal(reply.stopReason, "stop", reply.errorMessage);
			assert.equal(transport.sent.length, 1);
			const history = transport.sent[0].history;
			const wire = JSON.stringify(history);
			assert.equal(wire.split("Accepted for scheduling").length, 2);
			assert.ok(wire.indexOf("Private Swarm") > wire.indexOf("workerId"));
			if (api === "openai-completions") {
				const call = history.at(-3).tool_calls[0];
				assert.equal(call.function.name, "swarm");
				assert.equal(history.at(-2).tool_call_id, call.id);
			} else if (api === "anthropic-messages") {
				const blocks = history.flatMap(row => row.content);
				const calls = blocks.filter(block => block.type === "tool_use");
				assert.deepEqual(calls.map(block => block.name), ["swarm"]);
				assert.deepEqual(blocks.filter(block => block.type === "tool_result").map(block => block.tool_use_id), [calls[0].id]);
			} else if (api === "google-generative-ai") {
				const parts = history.flatMap(row => row.parts);
				assert.deepEqual(parts.flatMap(part => part.functionCall?.name ?? []), ["swarm"]);
				assert.deepEqual(parts.flatMap(part => part.functionResponse?.name ?? []), ["swarm"]);
			} else {
				const call = history.find(item => item.type === "function_call");
				const results = history.filter(item => item.type === "function_call_output");
				assert.equal(call.name, "swarm");
				assert.deepEqual(results.map(item => item.call_id), [call.call_id]);
			}
		});
});

test("MXC verification receipts are single-use and bound to the original native result", async t => {
	const f = await alphaSession({ settings, permissionMode: "sandbox-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	const sandbox = (f.session as any)._workspaceSandbox;
	const definition = sandbox.definition("powershell");
	let closed = true;
	t.mock.method(sandbox.backend, "invoke", async () => ({ ok: true, text: "observed",
		execution: { exitCode: 0, stdout: "observed", stderr: "", closed, timedOut: false } }));
	const command = "Write-Output observed";
	async function dispatch(id: string, expected = command, cwd?: string) {
		sandbox.beginVerification(id, { command: expected, cwd });
		const result = await definition.execute(id, { command }, undefined, undefined, { hasUI: false });
		return { ...result, toolCallId: id };
	}
	const first = await dispatch("first");
	assert.equal(sandbox.endVerification("first", structuredClone(first)), false);
	const next = await dispatch("next");
	assert.equal(sandbox.endVerification("next", { ...first, toolCallId: "next" }), false);
	assert.equal(sandbox.endVerification("next", next), false);
	const altered = await dispatch("altered");
	altered.content[0].text = "not the native output";
	assert.equal(sandbox.endVerification("altered", altered), false);
	assert.equal(sandbox.endVerification("other", await dispatch("other", "different")), false);
	assert.equal(sandbox.endVerification("cwd", await dispatch("cwd", command, "subdir")), false);
	closed = false;
	assert.equal(sandbox.endVerification("open", await dispatch("open")), false);
	closed = true;
	const last = await dispatch("last");
	assert.equal(sandbox.endVerification("last", last), true);
	assert.equal(sandbox.endVerification("last", last), false);
});

for (const reason of ["wake_ready", "wake_unavailable"]) test("verify keeps the coordinator turn on " + reason + " and a cached result never yields", async t => {
	const commands = [{ tool: "bash" as const, command: "echo check", cwd: "." }];
	const verify = { action: "verify", requestId: "check", commands };
	const review = new Pending<{ status: "done"; text: string }>();
	let runs = 0;
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, reason === "wake_ready" ? async () => true : undefined, (_grant, info) => ({
		async start() {},
		async submit() {
			if (++runs > 1) return review.promise;
			team.board(info.workerId, { op: "post", post: { kind: "verification_request", to: "coordinator", text: "check",
				verification: { requestId: "check", commands, inputs: ["a.txt"], expectedCheck: "exit", purpose: "check" } } });
			return { status: "blocked", text: "" } as const;
		},
		cancel() { review.resolve({ status: "done", text: "done" }); }, async close() {},
	}));
	team.wake.setBusy(true);
	let turn = 0;
	const replies: any[] = [];
	const runtime = alphaModelRuntime((_model, context) => {
		if (++turn === 1) return call(turn, { action: "spawn", continueTurn: true, members: [
			{ ...assignment.members[0], capability: "verifier" },
		] });
		if (turn === 3 || turn === 5) return call(turn, verify);
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.content[0]?.type === "text") replies.push(JSON.parse(last.content[0].text));
		return response("done");
	});
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	await f.mode.init();
	await f.session.startSwarm(team);
	await f.session.prompt("check candidate");
	await team.waitForIdle();
	team.wake.acknowledge(team.wake.snapshot());
	team.invalidate(); // Stale input still returns a result to the reviewer without executing a command.
	if (reason === "wake_ready") team.wake.raise("quiet", "slow/other");
	const waits = t.mock.method(team, "requestWait");
	await f.session.prompt("approve");
	assert.equal(turn, 4);
	assert.equal(replies[1].status, "stale");
	assert.equal(replies[1].reason, reason);
	assert.equal(replies[1].waiting, false);
	assert.match(replies[1].guidance, /entire workspace read-only.*ready events.*handoff/);
	assert.equal(team.wake.hasPending, reason === "wake_ready");
	team.wake.acknowledge(team.wake.snapshot());
	await f.session.prompt("look up prior result");
	assert.equal(turn, 6);
	assert.deepEqual(replies[2], team.checkStatus("check").result);
	assert.equal(waits.mock.callCount(), 1);
	assert.equal(runs, 2);
	assert.equal(team.active(), 1);
});

test("verification reports one stability gap and mixed exits without replay on verify or read", async t => {
	const commands = [{ tool: "bash" as const, command: "if [ -f executions.txt ]; then echo checked >> executions.txt; else echo failed >> executions.txt; exit 3; fi", cwd: "." }];
	let runs = 0, turn = 0;
	const team = new SwarmTeam({ maxConcurrent: 1, maxTasks: 1 }, undefined, (_grant, info) => ({
		async start() {}, async close() {}, cancel() {},
		async submit() {
			if (++runs === 6) return { status: "done", text: "done" } as const;
			team.board(info.workerId, { op: "post", post: { kind: "verification_request", to: "coordinator", text: "check",
				verification: { requestId: "run-" + runs, commands, inputs: ["a.txt"], expectedCheck: "exit", purpose: "check" } } });
			return { status: "blocked", text: "" } as const;
		},
	}));
	// The same key belongs to three different operations, including after an epoch and task change.
	const requestId = "run-1";
	const spawn = { action: "spawn", requestId, continueTurn: true, members: [{ ...assignment.members[0], capability: "verifier" }] };
	const note = { action: "post", name: spawn.members[0].name, kind: "note", requestId, text: "retain evidence" };
	const second = { action: "verify", requestId: "run-2", commands };
	const blocked = { ...second, requestId: "run-5" };
	const calls = [spawn, note, { ...second, requestId }, second, { ...second, requestId: "run-3" },
		{ ...second, requestId: "run-4" }, blocked, blocked, { action: "classify_failure", requestId, cause: "test", evidence: "fixture missing on first run" },
		{ action: "read", requestId }, second, { action: "read", requestId }, note, spawn];
	const runtime = alphaModelRuntime(() => {
		const index = turn++;
		return index % 2 ? response("done") : call(index, calls[index / 2]);
	});
	const root = mkdtempSync(join(tmpdir(), "swarm-verification-"));
	const sessions = join(root, "sessions");
	const manager = SessionManager.create(root, sessions);
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true,
		fixtureRoot: root, sessionManager: manager });
	t.after(async () => { await f.release(); rmSync(root, { recursive: true, force: true }); });
	writeFileSync(join(f.root, "a.txt"), "candidate");
	await f.mode.init();
	await f.session.startSwarm(team);
	const post = t.mock.method(team, "post");
	const persist = manager._persist.bind(manager);
	let starts = 0;
	t.mock.method(manager, "_persist", (entry: Parameters<typeof persist>[0]) => {
		if (entry.type === "custom" && entry.customType === VERIFICATION_START && ++starts === 5) throw Error("disk full");
		persist(entry);
	});
	for (const [i, action] of calls.entries()) {
		if (i === 10) team.selectTask("inspect recorded results");
		await f.session.prompt(action.action + " " + i);
		await team.waitForIdle();
		team.wake.acknowledge(team.wake.snapshot());
	}
	await f.session.stopSwarm();
	const disk = SessionManager.open(manager.getSessionFile()!, sessions);
	const branch = disk.getBranch(), replies = [];
	const attempts = branch.filter(e => e.type === "custom").filter(e => e.customType === VERIFICATION_START);
	assert.equal(starts, 5);
	assert.equal(attempts.length, 4);
	assert.doesNotMatch(JSON.stringify(attempts), /executions\.txt|a\.txt|run-/);
	const notices: string[] = [];
	t.mock.method(f.internal, "showWarning", (s: string) => notices.push(s));
	f.internal.renderSessionEntries(disk.getBranch(attempts[0].id));
	assert.match(notices.pop()!, /验证记录中断.*副作用待查.*请勿直接重试/);
	f.internal.renderSessionEntries(branch);
	assert.deepEqual(notices, []);
	// Neither a later batch, a cached retry nor a stop marker settles a missing result.
	const missing = branch.find(e => e.type === "message" && e.swarmVerificationId);
	f.internal.renderSessionEntries(branch.filter(e => e !== missing));
	assert.match(notices.pop()!, /副作用待查/);
	let refused = 0, paired = 0;
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "swarm") continue;
		const part = entry.message.content[0];
		if (entry.message.isError) {
			assert.ok(part.type === "text" && !entry.swarmVerificationId && entry.swarmRedaction);
			assert.match(part.text, /history_unavailable.*No commands ran/);
			refused++;
			continue;
		}
		if (entry.swarmVerificationId) assert.equal(entry.swarmVerificationId, (attempts[paired++].data as { verificationId: string }).verificationId);
		assert.ok(entry.swarmCallEntryId && part.type === "text");
		replies.push(JSON.parse(part.text));
	}
	assert.equal(refused, 2);
	assert.equal(paired, 4);
	assert.equal(replies.length + refused, calls.length);
	const [original, posted, failure, a, b, c, diagnosis, observed, repeated, prior, postedAgain, retry] = replies;
	assert.equal(failure.failureKind, "command_failed");
	assert.deepEqual(a.mixed, { failureId: requestId, successId: second.requestId });
	assert.match(a.guidance, /Both exits recorded/);
	assert.equal(diagnosis.attribution.cause, "test");
	assert.deepEqual(observed.attribution, diagnosis.attribution);
	assert.equal(observed.history.failure.exitCode, 3);
	assert.equal(observed.history.success.verificationId, a.verificationId);
	assert.doesNotMatch(a.guidance, /insufficient stability/);
	assert.match(b.guidance, /insufficient stability/);
	assert.equal(b.previousRequestId, second.requestId);
	assert.doesNotMatch(c.guidance, /insufficient stability/);
	assert.equal(repeated.guidance, undefined);
	assert.equal(repeated.verificationId, a.verificationId);
	assert.equal(repeated.status, "stale");
	assert.equal(prior.result.status, "stale");
	assert.equal(prior.evidence.applicability, "task_changed");
	assert.equal(prior.evidence.recordedStatus, "failed");
	assert.deepEqual(prior.evidence.commands, ["exit_nonzero"]);
	assert.deepEqual(postedAgain, posted);
	assert.equal(post.mock.callCount(), 1);
	assert.equal(retry.reason, "already_accepted");
	assert.deepEqual(retry.accepted, original.accepted);
	assert.equal(runs, 6);
	assert.equal(team.epoch, 4);
	assert.equal(readFileSync(join(f.root, "executions.txt"), "utf8").trim().split(/\r?\n/).length, 4);
});

test("compiled verifier reads host-issued IDs across verification receipt turnover", { timeout: 30_000 }, async t => {
	const count = VERIFICATION_RECEIPTS + 3;
	const worker = { name: "review", capability: "verifier", visibility: "shared", route: "reviewer", scope: "a.ts", brief: "inspect" };
	const commands = [{ tool: "bash", cwd: ".", command: "npm test" }];
	let step = 0, submitted = 0, failure: unknown;
	// One worker turn posts a request and waits. The next reads and acknowledges its result before posting again.
	const server = createServer(async (req, res) => {
		try {
			let body = "";
			for await (const data of req) body += data;
			const last = JSON.parse(body).messages.at(-1);
			const phase = step++ % 4;
			let tool: [string, object] | undefined;
			if (phase === 0 && submitted < count) {
				const next = submitted ? JSON.parse(last.content).nextVerificationId : undefined;
				assert.equal(typeof next, submitted < VERIFICATION_RECEIPTS ? "undefined" : "string");
				const verification = { requestId: next ?? "check-" + submitted, commands, inputs: ["a.ts"], purpose: "verify", expectedCheck: "suite" };
				tool = ["board_post", { kind: "verification_request", to: "coordinator", text: "check", verification }];
				submitted++;
			} else if (phase === 2) tool = ["board_read", {}];
			else if (phase === 3) {
				const page = JSON.parse(last.content);
				assert.equal(page.messages[0].verification.status, "rejected");
				assert.ok(page.cursor);
				tool = ["board_read", { cursor: page.cursor }];
			}
			const delta = tool ? { tool_calls: [{ index: 0, id: "board" + step, type: "function",
				function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : { content: phase === 1 ? "waiting" : "done" };
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end("data: " + JSON.stringify({ id: "turn-" + step, choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }],
				usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } }) + "\n\ndata: [DONE]\n\n");
		} catch (error) {
			failure = error;
			res.writeHead(400);
			res.end();
		}
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "worker",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1", contextWindow: 1_000_000 };
	let turn = 0;
	const runtime = alphaModelRuntime(() => turn++ ? response("accepted") :
		call(1, { action: "spawn", members: [worker], continueTurn: true }));
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	saveSwarmPool(join(f.root, "agent"), [{ id: "reviewer", identity: modelIdentity(model), allowedUses: ["verifier"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const team = new SwarmTeam({ maxTasks: 1, maxConcurrent: 1 });
	await f.session.startSwarm(team);
	await f.session.prompt("verify");
	for (let i = 0; i < count; i++) {
		await team.waitForIdle();
		if (failure) throw failure;
		const status = team.status(worker.name);
		assert.ok(status.blockerId);
		const page = JSON.parse(team.read());
		assert.equal(page.messages[0].verification.requestId, status.requestId);
		team.read(page.cursor);
		team.decide("resume", worker.name, status.blockerId, "Declined, continue review");
	}
	await team.waitForIdle();
	if (failure) throw failure;
	assert.equal(team.status(worker.name).state, "completed");
	assert.equal(submitted, count);
	assert.throws(() => team.checkStatus("check-0"), /expired/);
	await f.session.stopSwarm();
});

for (const scenario of ["stable", "external", "denied input", "changed", "binary", "binary changed", "prefix", "subdirectory", "build without wait", "resume", "takeover", "live MXC"]) test("interactive verifier hands off once and keeps chat clean: " + scenario, {
	timeout: 30_000, skip: scenario === "live MXC" && (process.platform !== "win32" || process.env.SUPERPI_MXC_LIVE !== "1"),
}, async t => {
	const mxc = scenario === "live MXC";
	const build = scenario === "build without wait";
	const decline = scenario === "resume" || scenario === "takeover";
	const binary = scenario === "binary" || scenario === "binary changed";
	const changed = scenario === "changed" || scenario === "binary changed";
	const nested = scenario === "subdirectory";
	const commands = [{ tool: mxc ? "powershell" : "bash", cwd: nested ? "agent" : ".", command: mxc ?
		"node check.cjs; exit $LASTEXITCODE" : (changed ? "echo changed >> " + (binary ? "second.glb" : "candidate.txt") + " && " : "") +
		"echo checked >> executions.txt && echo proof-from-parent" }];
	const spec = { requestId: "unit-check", commands, inputs: ["candidate.txt"], purpose: "measure", expectedCheck: "completion" };
	const requests: any[] = [];
	const reviewing = new Pending<void>(), handoff = new Pending<void>();
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const data of req) body += data;
		requests.push(JSON.parse(body));
		const n = requests.length - (build ? 2 : 0);
		if (n === 4 && !decline) {
			reviewing.resolve();
			await handoff.promise;
		}
		const tool = n === -1 ? ["board_post", { kind: "note", to: "coordinator", text: "author-ready", wait: true }] :
			n === 1 ? ["board_post", { kind: "verification_request", to: "coordinator", text: "pending", verification: spec }] :
			n === 3 ? ["board_read", {}] : undefined;
		const delta = tool ? { tool_calls: [{ index: 0, id: "control" + n, type: "function",
			function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : { content: n === 2 ? "waiting" : "private-conclusion" };
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end("data: " + JSON.stringify({ id: "turn-" + n, choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }],
			usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } }) + "\n\ndata: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	t.after(() => { handoff.resolve(); server.close(); server.closeAllConnections(); });
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const model = { ...ALPHA_MODEL, provider: "openai", api: "openai-completions" as const, id: "worker",
		baseUrl: "http://127.0.0.1:" + address.port + "/v1" };
	const member = { name: "fact-check", capability: "verifier", visibility: "shared", route: "reviewer",
		scope: "candidate.txt", charter: "verify", brief: "inspect", deliverable: "report", stopCondition: "one check" };
	const verify = { action: "verify", requestId: spec.requestId, commands };
	const author = { ...member, name: "writer", capability: "implementer" };
	let turn = 0;
	const awakened = new Pending<void>();
	const runtime = alphaModelRuntime((_model, context) => {
		switch (++turn) {
			case 1: return call(turn, { action: "spawn", members: build ? [author, member] : [member], continueTurn: true });
			case 2: return call(turn, { action: build ? "read" : "wait" });
			case 3: return call(turn, { action: build || decline ? "status" : "read" });
			case 4: {
				if (!decline) return call(turn, verify);
				const last = context.messages.at(-1);
				assert.ok(last?.role === "toolResult" && last.content[0].type === "text");
				const { name, blockerId } = JSON.parse(last.content[0].text).roster[0];
				return call(turn, scenario === "resume" ? { action: "resume", name, blockerId, text: "static review only", scope: "layout.ts" } :
					{ action: "takeover", name, blockerId });
			}
			case 5: return call(turn, build ? { action: "read", name: member.name } : verify);
			case 6:
				awakened.resolve();
				if (!build) return call(turn, { action: "wait" });
				return call(turn, { code: 'await tools.read({path:"probe.py"}); ' +
					'text(await tools.edit({path:"probe.py",edits:[{oldText:"before",newText:"after"}]}))' }, "codemode");
			case 7: return call(turn, build ? verify : { action: "read", name: member.name });
			case 8: return call(turn, { action: "status" });
			default: return response("final report");
		}
	});
	runtime.getAvailableSnapshot = () => [ALPHA_MODEL, model];
	const denied = scenario === "denied input";
	const config = denied ? { ...settings, executionPermissions: { rules: [{ tool: "read", decision: "deny" }] } } :
		scenario === "prefix" || nested ? { ...settings, shellCommandPrefix: "echo prefix-applied" } : settings;
	const f = await alphaSession({ settings: config, runtime, permissionMode: mxc ? "sandbox-write" : "host-write", mediaReader: true });
	t.after(() => f.release());
	if (denied || scenario === "external") {
		const other = mkdtempSync(join(tmpdir(), "reference project-"));
		t.after(() => rmSync(other, { recursive: true, force: true }));
		const path = join(other, "external.txt");
		writeFileSync(path, "private-file-body\n".repeat(3600));
		spec.inputs = [path];
	}
	if (mxc) {
		writeFileSync(join(f.root, "package.json"), '{"private":true,"type":"commonjs"}');
		writeFileSync(join(f.root, "check.cjs"), 'require("node:fs").appendFileSync("executions.txt","checked");console.log("proof-from-parent")');
	}
	if (build) writeFileSync(join(f.root, "probe.py"), "before");
	// A verifier must cover bytes invisible to the normal read page, without sending them to the model.
	writeFileSync(join(f.root, "candidate.txt"), scenario === "stable" ? "private-file-body\n".repeat(3600) :
		changed ? "private-file-body".repeat(20000) : "candidate");
	if (binary) {
		const data = Buffer.alloc(1024 * 1024);
		data.write("glTF");
		data.writeUInt32LE(2, 4);
		data.writeUInt32LE(data.length, 8);
		data.write("private-file-body", 12);
		for (const name of ["first.glb", "second.glb"]) {
			spec.inputs.push(name);
			writeFileSync(join(f.root, name), data);
		}
	}
	saveSwarmPool(join(f.root, "agent"), [{ id: "reviewer", identity: modelIdentity(model), allowedUses: build ? ["implementer", "verifier"] : ["verifier"],
		allowedThinking: ["off"], maxConcurrent: 1 }]);
	await f.mode.init();
	const submit = f.internal.defaultEditor.onSubmit;
	await submit(build ? "/swarm build candidate" : "/swarm verify candidate");
	const team = f.session.interactiveSwarm!;
	assert.equal(turn, build ? 1 : 2, JSON.stringify(team.summary()));
	if (!decline) {
		try {
			await reviewing.promise;
			await f.session.waitForIdle();
			assert.equal(team.status(member.name).state, "working");
			assert.equal(turn, 4, "verify must yield before the next coordinator request");
			if (build) {
				assert.equal(readFileSync(join(f.root, "probe.py"), "utf8"), "before");
				assert.equal(team.checkStatus(spec.requestId).result?.status, "unverified");
				const sourceId = team.summary().rootSourceId!;
				assert.equal(JSON.parse(team.readVerification(spec.requestId)).request.sourceId, sourceId);
				assert.equal(team.track({ sourceId, name: "suite", kind: "exit_zero", evidenceId: spec.requestId }).state, "covered");
			}
		} finally { handoff.resolve(); }
	}
	await awakened.promise;
	await f.session.waitForIdle();
	await team.waitForIdle();
	await tick();
	await f.session.waitForIdle();
	if (build) {
		assert.equal(team.status("writer").reason, "normal");
		assert.equal(team.status(member.name).state, "completed");
		assert.equal(readFileSync(join(f.root, "probe.py"), "utf8"), "after");
		assert.equal(team.completion().firstGap?.state, "workspace_changed");
	}
	assert.equal(turn, 9);
	const history = f.sessionManager.getBranch();
	if (!decline) {
		const first = history.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "control-4");
		assert.ok(first?.type === "message" && first.message.role === "toolResult" && first.message.content[0].type === "text");
		assert.equal(first.message.isError, denied || nested);
		const receipt = first.message.content[0].text;
		if (denied || nested) assert.match(receipt, /Verification was blocked.*Do not retry/s);
		else assert.equal(JSON.parse(receipt).reason, "waiting");
	}
	const status = history.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "control-8");
	assert.ok(status?.type === "message" && status.message.role === "toolResult" && status.message.content[0].type === "text");
	if (build) {
		const edit = history.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "control-6");
		assert.ok(edit?.type === "message" && edit.message.role === "toolResult" && !edit.message.isError);
		const { codemode } = edit.message.details as { codemode: { calls: { toolName: string; isError: boolean }[] } };
		assert.deepEqual(codemode.calls.map(c => [c.toolName, c.isError]), [["read", false], ["edit", false]]);
		const pending = history.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "control-3");
		assert.ok(pending?.type === "message" && pending.message.role === "toolResult" && pending.message.content[0].type === "text");
		assert.deepEqual(JSON.parse(pending.message.content[0].text).pendingChecks,
			[{ requestId: spec.requestId, name: member.name, targetEpoch: 1 }]);
		assert.doesNotMatch(pending.message.content[0].text, /proof-from-parent|candidate.txt/);
	}
	const { usage: totals, pendingChecks } = JSON.parse(status.message.content[0].text);
	assert.deepEqual(pendingChecks, []);
	assert.equal(totals.length, 1);
	assert.equal(totals[0].route, "reviewer");
	if (decline) {
		const result = team.checkStatus(spec.requestId).result;
		assert.equal(result?.status, "rejected");
		assert.deepEqual(result.checks, []);
		assert.equal(existsSync(join(f.root, "executions.txt")), false);
		assert.equal(requests.length, scenario === "resume" ? 4 : 2);
		if (scenario === "resume") {
			assert.match(JSON.stringify(requests.at(-1).messages), /static review only/);
			assert.match(JSON.stringify(requests.at(-1).messages), /layout\.ts/);
			assert.equal(team.outcome(member.name)?.text, "private-conclusion");
		} else assert.equal(team.status(member.name).reason, "handed_off");
		await submit("/swarm stop");
		return;
	}
	assert.equal(totals[0].totalTokens, build ? 66 : 44);
	assert.equal(history.filter(e => e.type === "usage").length, build ? 6 : 4);
	const { result, evidence } = team.checkStatus(spec.requestId);
	assert.ok(result?.verificationId);
	assert.equal(evidence?.stable, false);
	assert.equal(evidence.candidateId === null, denied);
	if (!denied && !nested) assert.deepEqual(evidence.commands, ["exit_zero"]);
	if (denied) {
		assert.equal(result?.status, "blocked");
		assert.match(result.diagnostic!, /read denied by parent policy before checks.*external\.txt/);
		assert.equal(result.checks.length, 0);
		assert.equal(existsSync(join(f.root, "executions.txt")), false);
		await submit("/swarm stop");
		return;
	}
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
	assert.equal(result?.status, changed || build ? "stale" : "unverified", JSON.stringify(result));
	assert.equal(result?.inputDigest === result?.endDigest, !changed);
	assert.doesNotMatch(JSON.stringify(requests), /private-file-body/);
	assert.equal(result?.checks[0].exitCode, 0);
	if (scenario === "prefix") assert.match(result.checks[0].output, /prefix-applied/);
	assert.equal(result?.endEpoch, build ? 2 : 1);
	assert.equal(readFileSync(join(f.root, "executions.txt"), "utf8").trim(), "checked");
	assert.equal(requests.length, build ? 6 : 4);
	const tools = requests.at(-4).tools.map((tool: any) => tool.function.name);
	assert.equal(tools.includes("bash"), build);
	if (!build) assert.ok(!tools.includes("powershell"));
	assert.match(JSON.stringify(requests.at(-4).tools), /"name":"codemode"/);
	assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /proof-from-parent/);
	assert.equal(team.outcome(member.name)?.text, "private-conclusion");
	assert.equal(f.internal.footerDataProvider.getExtensionStatuses().get("swarm"), undefined);
	const dock = f.internal.workerDock.render(120);
	if (build) assert.match(dock.join(""), /上次覆盖 0\/1.*验收待确认/);
	else assert.deepEqual(dock, []);
	const rows = f.internal.chatContainer.render(150).join("\n");
	assert.doesNotMatch(rows, /private-conclusion|proof-from-parent|unit-check|Private Swarm|workerId|fact-check/);
	assert.match(rows, /final report/);
	await submit("/swarm stop");
	assert.equal(f.internal.workerDock.render(120).join(""), "");
	f.internal.chatContainer.clear();
	f.internal.renderSessionEntries(history);
	assert.doesNotMatch(f.internal.chatContainer.render(150).join("\n"), /private-conclusion|proof-from-parent|unit-check|Private Swarm|workerId|fact-check/);
});

test("Swarm offers management, model selection and stop without hijacking Tab/Space on other commands", async t => {
	const runtime = alphaModelRuntime(() => response("ok"));
	const f = await alphaSession({ settings, runtime, permissionMode: "host-write", mediaReader: true });
	t.after(() => f.release());
	f.session.setScopedModels([{ model: ALPHA_MODEL }]);
	await f.mode.init();
	const ui = f.internal;
	const provider = ui.createBaseAutocompleteProvider();
	const suggest = (line: string) => provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });

	assert.ok((await suggest("/"))?.items.some((item: { label: string }) => item.label === "swarm models"));
	const slashMenu = await suggest("/swarm");
	assert.ok(slashMenu);
	assert.deepEqual(slashMenu.items.map((item: { label: string }) => item.label),
		["swarm", "swarm models", "swarm stop"]);
	assert.ok((await suggest("/model "))?.items.length, "precondition: /model has argument completions");

	const editor = ui.defaultEditor;
	const submitted: string[] = [];
	const originalSubmit = editor.onSubmit;
	editor.onSubmit = (value: string) => submitted.push(value);
	try {
		// Tab on /model, /thinking, /login, /swarm completes the command name and closes autocomplete
		// so Enter opens the interactive selector (e.g. ModelSelectorComponent with scoped/all toggle).
		for (const [typed, expected] of [
			["/mo", "/model"],
			["/th", "/thinking"],
			["/lo", "/login"],
			["/sw", "/swarm"],
		] as const) {
			submitted.length = 0;
			editor.setText("");
			for (const ch of typed) editor.handleInput(ch);
			await tick();
			assert.equal(editor.isShowingAutocomplete(), true);
			editor.handleInput("\t");
			await tick();
			assert.equal(editor.getText(), `${expected} `);
			assert.equal(editor.isShowingAutocomplete(), false);
			editor.handleInput("\r");
			await tick();
			assert.deepEqual(submitted, [expected]);
		}

		// Dismissing /model autocomplete and typing Space or Tab must not trap the user in scoped-only arg completions.
		submitted.length = 0;
		editor.setText("");
		for (const ch of "/model") editor.handleInput(ch);
		await tick();
		editor.handleInput("\x1b");
		assert.equal(editor.isShowingAutocomplete(), false);
		editor.handleInput(" ");
		await tick();
		assert.equal(editor.getText(), "/model ");
		assert.equal(editor.isShowingAutocomplete(), false);
		editor.handleInput("\t");
		await tick();
		assert.equal(editor.isShowingAutocomplete(), false);
		editor.handleInput("\r");
		await tick();
		assert.deepEqual(submitted, ["/model"]);

		// A natural task must pass through unchanged, including spaces.
		submitted.length = 0;
		editor.setText("");
		for (const ch of "/swarm solve two problems") editor.handleInput(ch);
		await tick();
		assert.equal(editor.isShowingAutocomplete(), false);
		editor.handleInput("\r");
		await tick();
		assert.deepEqual(submitted, ["/swarm solve two problems"]);
	} finally {
		editor.onSubmit = originalSubmit;
		editor.setText("");
	}

	assert.equal(await suggest("/swarm "), null);
	assert.equal(await suggest("/swarm build fix bug"), null);
	assert.equal(await suggest("/swarm build\u2009b"), null);
	assert.equal(await suggest("/swarm build\u202fb"), null);
	await startTeam(ui);
	assert.equal(await suggest("/swarm "), null);
	await ui.defaultEditor.onSubmit("/swarm stop");
});
