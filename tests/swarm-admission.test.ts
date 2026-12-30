import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Api, Model } from "@super-pi/ai";
import { getModel } from "@super-pi/ai/compat";
import { Type } from "typebox";
import { SessionExecutionBoundary } from "../packages/coding-agent/src/core/execution-boundary.ts";
import type { ToolDefinition } from "../packages/coding-agent/src/core/extensions/types.ts";
import { SwarmAdmission, type SwarmHostView } from "../packages/coding-agent/src/core/swarm/admission.ts";
import { MAX_ADDRESS_CHARS, MAX_TASK_CHARS } from "../packages/coding-agent/src/core/tasks/assignment-limits.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

function member(name = "tui-auditor", capability = "observer") {
	return { name, charter: "查帧耗时", scope: "TUI", brief: "审查滚动", deliverable: "复测数据", stopCondition: "有可复现证据",
		capability, route: "primary", visibility: "shared", context: "fresh", workspace: "inherit" };
}

function fixture(t: TestContext) {
	const files = createOwnedTaskFixture("swarm-admission-");
	const cwd = join(files.root, "workspace");
	mkdirSync(cwd);
	const boundary = new SessionExecutionBoundary();
	t.after(async () => { await boundary.dispose(); files.cleanup(); });
	const definition: ToolDefinition = { name: "swarm", label: "Swarm", description: "test",
		parameters: Type.Object({}), async execute() { throw Error("preflight must not dispatch"); } };
	const model: Model<Api> = {
		provider: "offline", id: "fixture", name: "Fixture", api: "openai-completions", baseUrl: "https://fixture.invalid",
		headers: { "fixture-only": "private-value" }, input: ["text"], contextWindow: 8192, maxTokens: 256, reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costKnown: false,
	};
	const available = [model, { ...model, id: "not-authorized" }];
	const route = { id: "primary", model, allowedUses: ["observer", "observer-shell", "verifier", "implementer"] as const,
		allowedThinking: ["off"] as const, maxConcurrent: 2, active: 0 };
	const call = new AbortController();
	const view: SwarmHostView = {
		definition, cwd, mode: "host-write", teamId: "team", policy: {}, runtime: { getAvailableSnapshot: () => available },
		routes: [route], remaining: 3, names: [], tools: ["read", "grep", "write", "bash", "powershell", "subagent", "tasks"],
	};
	let current = view;
	const gate = new SwarmAdmission(boundary, definition, () => current);
	const prepare = (...members: unknown[]) => gate.prepare(definition, "call", { action: "spawn", members }, call.signal);
	return { gate, call, boundary, definition, view, model, route, available, prepare,
		change(next: Partial<SwarmHostView>) { current = { ...current, ...next }; } };
}

test("only a live host registration can prepare or consume the exact immutable batch once", async t => {
	const f = fixture(t);
	await assert.rejects(f.gate.prepare({ ...f.definition }, "call", { action: "spawn", members: [member()] }, f.call.signal), /registration/);
	const raw = member();
	const ticket = await f.prepare(raw);
	raw.capability = "implementer";
	await assert.rejects(f.gate.consume(f.definition, "call", { ...ticket }), /invalid|expired/);
	const batch = await f.gate.consume(f.definition, "call", ticket);
	assert.deepEqual(batch.members[0].tools, ["read", "grep", "bash", "powershell"]);
	assert.equal(batch.members[0].name, "tui-auditor");
	assert.ok(Object.isFrozen(batch.members[0].tools) && Object.isFrozen(batch.members[0]) && Object.isFrozen(batch.members));
	assert.ok(Object.isFrozen(batch.root));
	await assert.rejects(f.gate.consume(f.definition, "call", ticket), /invalid|expired/);
	const other = await f.prepare(member());
	await assert.rejects(f.gate.consume(f.definition, "another", other), /invalid|expired/);
	f.change({ definition: { ...f.definition } });
	await assert.rejects(f.prepare(member()), /registration/);
	f.change({ definition: f.definition });
	f.definition.execute = async () => { throw Error("replaced"); };
	await assert.rejects(f.prepare(member()), /registration/);
});

test("per-call cancellation, same-object endpoint changes and replacement policy cannot reuse a ticket", async t => {
	const f = fixture(t);
	const changed = await f.prepare(member());
	f.model.baseUrl = "https://other.invalid";
	await assert.rejects(f.gate.consume(f.definition, "call", changed), /route changed/);
	const revoked = await f.prepare(member());
	f.change({ policy: {} });
	await assert.rejects(f.gate.consume(f.definition, "call", revoked), /policy changed/);
	const cancelled = await f.prepare(member());
	f.call.abort();
	await assert.rejects(f.gate.consume(f.definition, "call", cancelled), /abort/i);
	await assert.rejects(f.gate.consume(f.definition, "call", cancelled), /invalid|expired/);
	assert.equal(getEventListeners(f.boundary.signal, "abort").length, 1);
	f.gate.dispose();
	f.gate.dispose();
	assert.equal(getEventListeners(f.boundary.signal, "abort").length, 0);
	assert.throws(() => f.gate.models(f.definition), /registration/);
});

test("only an authorized writer can be offered file_result and only once", async t => {
	const f = fixture(t);
	const writer = member("owner", "implementer");
	const original = await f.gate.consume(f.definition, "call", await f.prepare(writer));
	assert.ok(!original.members[0].tools.includes("file_result"));
	f.change({ tools: [...f.view.tools, "file_result", "file_result"] });
	const enabled = await f.gate.consume(f.definition, "call", await f.prepare(writer));
	assert.equal(enabled.members[0].tools.filter(name => name === "file_result").length, 1);
	const reader = await f.gate.consume(f.definition, "call", await f.prepare(member()));
	assert.ok(!reader.members[0].tools.includes("file_result"));
});

test("spawn request IDs are optional, bounded and never a substitute for an admission ticket", async t => {
	const f = fixture(t);
	const input = { action: "spawn", members: [member()], requestId: "s" };
	const prepare = (args: object) => f.gate.prepare(f.definition, "call", args, f.call.signal);
	for (const requestId of ["", "s".repeat(MAX_ADDRESS_CHARS + 1), true, null, undefined])
		await assert.rejects(prepare({ ...input, requestId }), /requestId/);
	await assert.rejects(prepare({ ...input, continueTurn: "true" }), /boolean/);
	await assert.rejects(prepare({ ...input, commands: [] }), /spawn.*members/);
	await assert.rejects(prepare({ action: "spawn" }), /members array/);
	const prior = await f.gate.prepare(f.definition, "call", input, f.call.signal, new Map([["s", true]]));
	await assert.rejects(f.gate.consume(f.definition, "call", prior), /invalid or expired/);
	const batch = await f.gate.consume(f.definition, "call", await prepare(input));
	assert.equal(batch.members.length, 1);
	assert.equal("requestId" in batch.members[0], false);
});

test("full-width names normalize on their own and collide only after normalization", async t => {
	const f = fixture(t);
	const normalized = await f.gate.consume(f.definition, "call", await f.prepare(member("ＴＵＩ-auditor")));
	assert.equal(normalized.members[0].name, "TUI-auditor");
	await assert.rejects(f.prepare(member(), member("ＴＵＩ-auditor")), /duplicate/);
});

test("worker routes exclude parent modes even on Astra and distinguish authorized endpoints", async t => {
	const f = fixture(t);
	const model = getModel("openai-codex", "gpt-6.3-astra")!;
	const other = { ...model, baseUrl: "https://second.invalid" };
	const route = { ...f.route, model, allowedThinking: ["ultra", "persistent", "xhigh", "xhigh"] as const };
	f.available.push(model, other);
	f.change({ routes: [route] });
	assert.deepEqual(f.gate.models(f.definition)[0].allowedThinking, ["xhigh"]);
	for (const thinkingLevel of ["ultra", "persistent"]) await assert.rejects(f.prepare({ ...member(), thinkingLevel }), /thinking/);
	f.change({ routes: [route, { ...route, id: "second", model: other }] });
	assert.equal(f.gate.models(f.definition).length, 2);
});

test("compact members normalize before admission and never infer authority or blind membership", async t => {
	const f = fixture(t);
	const compact = { name: "reader", route: "primary", capability: "observer", scope: "parser.ts", brief: "Check empty fields" };
	const { members } = await f.gate.consume(f.definition, "call", await f.prepare(compact));
	assert.equal(members[0].visibility, "shared");
	assert.equal(members[0].charter, compact.name);
	assert.match(members[0].deliverable, /evidence/);
	assert.match(members[0].stopCondition, /satisfied or blocked/);
	for (const key of Object.keys(compact)) {
		const incomplete = { ...compact };
		Reflect.deleteProperty(incomplete, key);
		await assert.rejects(f.prepare(incomplete), /Invalid member/);
	}
	await assert.rejects(f.prepare({ ...compact, blindGroup: "first" }), /blind group/);
	await assert.rejects(f.prepare({ ...compact, visibility: "blind" }), /blindGroup/);
	await assert.rejects(f.prepare({ ...compact, stopCondition: "" }), /stopCondition/);
	await assert.rejects(f.prepare({ ...compact, deliverable: null }), /deliverable/);
	f.change({ mode: "read-only" });
	await assert.rejects(f.prepare({ ...compact, capability: "implementer" }), /write access/);
});

test("addresses, descriptions and group keys are bounded before and after normalization", async t => {
	const f = fixture(t);
	const blind = { ...member(), visibility: "blind", blindGroup: "Ｆirst" };
	const batch = await f.gate.consume(f.definition, "call", await f.prepare(blind));
	assert.equal(batch.members[0].blindGroup, "first");
	for (const name of ["ALL", "Host", "ＳＹＳＴＥＭ", "a" + "\u0301".repeat(MAX_ADDRESS_CHARS), "ﬃ".repeat(MAX_ADDRESS_CHARS / 2)])
		await assert.rejects(f.prepare(member(name)));
	for (const field of ["name", "blindGroup", "charter", "scope", "brief", "deliverable", "stopCondition", "route"])
		for (const bad of ["a\0b", "a\u001bb", "x".repeat(MAX_TASK_CHARS + 1)]) await assert.rejects(f.prepare({ ...blind, [field]: bad }));
});

test("multiline assignments preserve whitespace without relaxing addresses or other control checks", async t => {
	const f = fixture(t);
	const body = "范围\r\n\t第一项\n第二项\r完成";
	const fields = ["charter", "scope", "brief", "deliverable", "stopCondition"] as const;
	const input = { ...member(), ...Object.fromEntries(fields.map(key => [key, body])) };
	const batch = await f.gate.consume(f.definition, "call", await f.prepare(input));
	for (const key of fields) {
		assert.equal(batch.members[0][key], body);
		for (const bad of ["\r\n\t", "a\0b", "a\vb", "a\fb", "a\x1bb", "a\x7fb", "a\x85b", "a\ud800", "a\u202eb"])
			await assert.rejects(f.prepare({ ...input, [key]: bad }), /Invalid member/);
	}
	for (const key of ["name", "blindGroup", "route", "capability", "visibility", "thinkingLevel"])
		await assert.rejects(f.prepare({ ...member(), visibility: "blind", blindGroup: "group", [key]: "x\ny" }), /Invalid member/);
});

test("completed shared names reserve a fresh address without stealing batch names or changing dependency order", async t => {
	const f = fixture(t);
	f.change({ build: true, queues: true, names: ["Build", "old"], completedShared: name => name === "build" });
	const prepared = await f.prepare(member("build", "implementer"), { ...member("build-2"), after: "BUILD" },
		member("audit", "verifier"));
	const batch = await f.gate.consume(f.definition, "call", prepared);
	assert.deepEqual(batch.members.map(m => m.name), ["build-3", "build-2", "audit"]);
	assert.equal(batch.members[0].requestedName, "build");
	assert.equal(batch.members[1].after, "build-3");
	assert.match(batch.members[2].addressChanges!, /build -> build-3/);
	assert.equal(batch.members[2].brief, member("audit").brief);
	await assert.rejects(f.prepare(member("build"), member("BUILD")), /within this batch/);
	await assert.rejects(f.prepare(member("old")), /"old".*Check status/);
	await assert.rejects(f.prepare({ ...member("build"), visibility: "blind", blindGroup: "check" }), /duplicate/);
	const race = await f.prepare(member("build"));
	f.change({ names: ["build", "build-2"] });
	await assert.rejects(f.gate.consume(f.definition, "call", race), /during admission/);
	const aliasRace = await f.prepare(member("build"));
	f.change({ names: ["build", "build-2", "build-4"], completedShared: () => false });
	await assert.rejects(f.gate.consume(f.definition, "call", aliasRace), /"build" during admission/);
});

test("rotation rejects earlier tickets, rewrites dependencies and keeps blind labels out of public instructions", async t => {
	const f = fixture(t);
	const stale = await f.prepare(member("old"));
	const addresses = { rotated: true, has() { return false; }, claimed(key: string) { return key === "busy"; } };
	f.change({ addresses });
	await assert.rejects(f.gate.consume(f.definition, "call", stale), /changed during admission/);
	await assert.rejects(f.prepare(member("busy")), /duplicate/);
	await assert.rejects(f.prepare(member("x~old")), /name/);
	const mixed = await f.prepare(member("shared"), { ...member("private"), visibility: "blind", blindGroup: "group" });
	const rows = (await f.gate.consume(f.definition, "call", mixed)).members;
	assert.match(rows[0].addressChanges!, /shared -> shared~/);
	assert.doesNotMatch(rows[0].addressChanges!, /private/);
	assert.equal(rows[1].addressChanges, undefined);
	f.change({ build: true, queues: true });
	const name = "字".repeat(MAX_ADDRESS_CHARS);
	const ordered = await f.prepare(member(name, "implementer"), { ...member("second"), after: name });
	const batch = await f.gate.consume(f.definition, "call", ordered);
	assert.ok(batch.members[0].name.length <= MAX_ADDRESS_CHARS);
	assert.equal(batch.members[1].after, batch.members[0].name);
	assert.equal(batch.members[1].requestedName, "second");
});

test("dynamic responsibilities never confer tools or a model route and invalid batches are atomic", async t => {
	const f = fixture(t);
	for (const invalid of [member("coordinator"), member("name\u202E"), member("a", "owner"),
		{ ...member("a"), tools: ["bash"] }, { ...member("a"), cwd: ".." }, { ...member("a"), context: "fork" },
		{ ...member("a"), workspace: "worktree" }, { ...member("a"), visibility: "blind" },
		{ ...member("a", "implementer"), visibility: "blind", blindGroup: "one" }, { ...member("a"), charter: " " },
		{ ...member("a"), route: "not-authorized" }, { ...member("a"), thinkingLevel: "high" }]) {
		await assert.rejects(f.prepare(member(), invalid));
	}
	await assert.rejects(f.prepare(member("a"), member("b"), member("c")), /capacity/);
	f.change({ names: ["TUI-AUDITOR"] });
	await assert.rejects(f.prepare(member()), /duplicate/);
	assert.equal(f.boundary.preparationCount, 0);
	assert.equal(f.route.active, 0);
});

test("mixed spawn keeps six assignments and their capabilities when readers precede authors", async t => {
	const f = fixture(t);
	f.change({ queues: true, build: true, remaining: 6 });
	const members = [member("shell", "observer-shell"), member("left"), member("right"),
		member("one", "implementer"), member("two", "implementer"), member("review", "verifier")];
	const first = await f.gate.prepare(f.definition, "call", { action: "spawn", requestId: "mixed", members }, f.call.signal);
	const batch = await f.gate.consume(f.definition, "call", first);
	assert.deepEqual(batch.members.map(m => m.name), ["one", "two", "shell", "left", "right", "review"]);
	assert.equal(members[0].name, "shell");
	for (const m of batch.members) assert.equal(m.tools.includes("write"), m.capability === "implementer");
	const reordered = [members[3], members[4], members[0], members[1], members[2], members[5]];
	const next = await f.gate.prepare(f.definition, "call", { action: "spawn", requestId: "mixed", members: reordered }, f.call.signal);
	assert.notEqual(first.retry?.digest, next.retry?.digest);
});

test("only an ordered queue accepts mixed roles and validates dependencies against the correct authors", async t => {
	const f = fixture(t);
	const a = member("first", "implementer"), b = member("second", "implementer"), v = member("check", "verifier");
	await assert.rejects(f.prepare(a, b, v), /exclusive/);
	await assert.rejects(f.prepare({ ...a, build: true }, b), /Unknown/);
	f.change({ queues: true, build: true });
	const mixed = await f.prepare({ ...v, after: "first,second" }, a, { ...b, after: "first" });
	const batch = await f.gate.consume(f.definition, "call", mixed);
	assert.deepEqual(batch.members.map(m => [m.name, m.after]), [["first", undefined], ["second", "first"], ["check", undefined]]);
	const reader = await f.prepare({ ...member("observe"), after: "second" }, a, b);
	assert.equal((await f.gate.consume(f.definition, "call", reader)).members[2].after, "second");
	await assert.rejects(f.prepare(a, { ...v, after: "first" }, b), /all authors/);
	await assert.rejects(f.prepare({ ...member("reader"), visibility: "blind", blindGroup: "x" }, a), /shared/);
	await assert.rejects(f.prepare(a, { ...v, visibility: "blind", blindGroup: "x" }), /shared/);
	await assert.rejects(f.prepare({ ...a, after: "second" }, b), /first requires an earlier author "second"/);
	await assert.rejects(f.prepare({ ...a, after: "second" }, { ...b, after: "FIRST" }), /cycle: first -> second -> first/);
	await assert.rejects(f.prepare({ ...a, after: "missing" }), /Missing earlier author "missing" for first/);
	for (const after of ["first", "first,missing", "first,first", "first,,second", "first,second,first"])
		await assert.rejects(f.prepare(a, b, { ...v, after }), /all authors/);
	await assert.rejects(f.prepare(member("reader"), { ...v, after: "reader" }), /all authors/);
	await assert.rejects(f.prepare(member("reader"), { ...member("other"), after: "reader" }), /earlier author/);
	const redundant = await f.prepare(a, b, { ...v, after: "second, FIRST" });
	assert.equal((await f.gate.consume(f.definition, "call", redundant)).members[2].after, undefined);
	const single = await f.prepare(a, { ...v, after: "first" });
	assert.equal((await f.gate.consume(f.definition, "call", single)).members[1].after, undefined);
	const gated = await f.prepare(a, { ...b, after: "FIRST" }, v);
	assert.equal((await f.gate.consume(f.definition, "call", gated)).members[1].after, "first");
	const plan = await f.prepare(a, b, v);
	f.change({ build: false });
	await assert.rejects(f.gate.consume(f.definition, "call", plan), /policy changed/);
	f.change({ build: true, mode: "read-only" });
	await assert.rejects(f.prepare(a, b, v), /write access denied/);
});

test("investigation-only routes keep search and CodeMode without inheriting writable shells", async t => {
	const f = fixture(t);
	const allowedUses = ["observer", "observer-shell", "verifier"] as const;
	const routes = [{ ...f.route, allowedUses, maxConcurrent: 3 }];
	const ticket = await f.prepare(member());
	f.change({ routes });
	await assert.rejects(f.gate.consume(f.definition, "call", ticket), /route changed/);
	for (const mode of ["host-restricted", "host-auto", "host-write", "sandbox-write"] as const) {
		f.change({ mode, tools: [...f.view.tools, "codemode", "file_result"] });
		const prepared = await f.prepare(member(), member("legacy", "observer-shell"), member("judge", "verifier"));
		const { members } = await f.gate.consume(f.definition, "call", prepared);
		for (const m of members) assert.deepEqual(m.tools, ["read", "grep", "codemode"]);
		assert.equal(members[2].commands, "parent-request");
	}
	f.change({ mode: "read-only" });
	const guest = await f.gate.consume(f.definition, "call", await f.prepare(member()));
	assert.deepEqual(guest.members[0].tools, ["read", "grep", "powershell", "codemode"]);
});

test("investigators share parent shells and search tools without a file writer lease", async t => {
	const f = fixture(t);
	const ticket = await f.prepare(member("worker", "observer-shell"), member("judge", "verifier"));
	const { members } = await f.gate.consume(f.definition, "call", ticket);
	for (const m of members) assert.deepEqual(m.tools, ["read", "grep", "bash", "powershell"]);
	assert.equal(members[1].commands, "parent-policy");
	assert.notEqual(members[0].workerId, members[1].workerId);
	await assert.rejects(f.prepare(member("owner", "implementer"), member("reader")), /exclusive/);
	const write = await f.prepare(member("owner", "implementer"));
	f.change({ mode: "read-only" });
	await assert.rejects(f.gate.consume(f.definition, "call", write), /write|changed/);
	await assert.rejects(f.prepare(member("owner", "implementer")), /write/);
	const readers = await f.gate.consume(f.definition, "call", await f.prepare(member()));
	assert.deepEqual(readers.members[0].tools, ["read", "grep", "powershell"]);
	f.change({ mode: "sandbox-write" });
	const batch = await f.gate.consume(f.definition, "call", await f.prepare(member("owner", "implementer")));
	assert.deepEqual(batch.members[0].tools, ["read", "grep", "write", "powershell"]);
	const ticket2 = await f.prepare(member());
	f.change({ tools: [...f.view.tools, "find"] });
	await assert.rejects(f.gate.consume(f.definition, "call", ticket2), /tools changed/);
	const next = await f.gate.consume(f.definition, "call", await f.prepare(member()));
	assert.deepEqual(next.members[0].tools, ["read", "grep", "powershell", "find"]);
});

test("model views strip transport data and admissions recheck route identity, use and quota", async t => {
	const f = fixture(t);
	const visible = f.gate.models(f.definition);
	assert.equal(visible.length, 1);
	assert.equal(visible[0].family, "unknown");
	assert.doesNotMatch(JSON.stringify(visible), /not-authorized|fixture.invalid|private-value|headers/);
	f.change({ mode: "read-only" });
	assert.deepEqual(f.gate.models(f.definition)[0].allowedUses, ["observer", "observer-shell", "verifier"]);
	f.change({ routes: [{ ...f.route, allowedUses: ["implementer"] }] });
	assert.deepEqual(f.gate.models(f.definition), []);
	f.change({ mode: "host-write" });
	f.change({ routes: [{ ...f.route, allowedUses: ["verifier"] }] });
	await assert.rejects(f.prepare(member("verifier")), /route/);
	const ticket = await f.prepare(member("judge", "verifier"));
	f.route.active = 2;
	f.change({ routes: [f.route] });
	await assert.rejects(f.gate.consume(f.definition, "call", ticket), /capacity/);
	f.route.active = 0;
	const stale = await f.prepare(member());
	f.available[0] = { ...f.model, baseUrl: "https://changed.invalid" };
	assert.deepEqual(f.gate.models(f.definition), []);
	await assert.rejects(f.gate.consume(f.definition, "call", stale), /route/);
});

test("two approved routes admit fresh blind members once and never expose private transport state", async t => {
	const f = fixture(t);
	const review = { ...f.route, id: "review", model: f.available[1], allowedUses: ["verifier"] as const };
	f.change({ routes: [f.route, review], tools: ["read", "read", "grep", "file_result"] });
	const blind = { visibility: "blind", blindGroup: "first" };
	const ticket = await f.prepare({ ...member("视口"), ...blind },
		{ ...member("帧率", "verifier"), ...blind, route: "review" });
	const pending = f.gate.consume(f.definition, "call", ticket);
	await assert.rejects(f.gate.consume(f.definition, "call", ticket), /invalid|expired/);
	const batch = await pending;
	assert.equal(batch.members[1].route, "review");
	assert.deepEqual(batch.members[1].tools, ["read", "grep"]);
	assert.equal(batch.bindings[1].model, review.model);
	assert.ok(Object.isFrozen(batch.bindings) && Object.isFrozen(batch.bindings[1]));
	assert.equal(Object.keys(batch).includes("bindings"), false);
	assert.equal(batch.members[1].blindGroup, "first");
	assert.doesNotMatch(JSON.stringify(batch.members), /private-value|fixture.invalid|headers/);
	await f.boundary.transition(() => undefined);
	assert.equal(batch.signal.aborted, true);
	const renewed = new SwarmAdmission(f.boundary, f.definition, () => f.view);
	assert.equal(renewed.models(f.definition).length, 1);
	renewed.dispose();
	assert.equal(getEventListeners(f.boundary.signal, "abort").length, 0);
});

test("plan mode, workspace replacement and revocation invalidate prepared work before dispatch", async t => {
	const f = fixture(t);
	const remove = f.boundary.register("plan-test", { toolSelectionMode: () => "plan", revoke() {}, async drain() {} });
	await assert.rejects(f.prepare(member()), /Plan/);
	remove();
	const ticket = await f.prepare(member());
	renameSync(f.view.cwd, join(f.view.cwd, "..", "previous"));
	mkdirSync(f.view.cwd);
	await assert.rejects(f.gate.consume(f.definition, "call", ticket), /workspace/);
	const signal = f.boundary.signal;
	const stale = await f.prepare(member());
	const pending = f.prepare(member());
	const switching = f.boundary.transition(() => undefined);
	assert.equal(getEventListeners(signal, "abort").length, 0);
	await assert.rejects(pending, /EXECUTION_BOUNDARY_CHANGED/);
	await switching;
	await assert.rejects(f.gate.consume(f.definition, "call", stale), /invalid|expired/);
	assert.equal(f.boundary.preparationCount, 0);
	await assert.rejects(f.prepare(member()), /EXECUTION_BOUNDARY_CHANGED/);
});
