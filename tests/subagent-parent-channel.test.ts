import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter, getEventListeners } from "node:events";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, join, parse, resolve } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { Session as InspectorSession } from "node:inspector/promises";
import { Type } from "typebox";
import { Agent } from "../packages/agent/src/agent.ts";
import { canonicalizeProspectivePath } from "../packages/coding-agent/src/core/files/protected-path-policy.ts";
import { isSameOrAncestor, SubagentExecution, SubagentExecutionServer, SubagentParentClient, WORKSPACE_MESSAGE_PREFIX } from "../packages/coding-agent/src/core/files/subagent-execution.ts";
import { consumeSearchExclusions } from "../packages/coding-agent/src/core/files/tool-path-authorization.ts";
import type { AgentTool } from "../packages/agent/src/types.ts";

function patchFsPromise<K extends "realpath" | "lstat">(method: K, wrapper: (orig: (typeof fsPromises)[K], ...args: any[]) => any): () => void {
  const orig = fsPromises[method];
  (fsPromises as any)[method] = (...args: any[]) => wrapper(orig, ...args);
  syncBuiltinESMExports();
  return () => { (fsPromises as any)[method] = orig; syncBuiltinESMExports(); };
}

function fixture(execute: AgentTool["execute"]) {
  const tool: AgentTool = { name: "read", label: "Read", description: "Owned probe", parameters: Type.Object({ path: Type.String() }), execute };
  const agent = new Agent({ initialState: { tools: [tool] }, streamFn: () => { throw new Error("No provider may start"); } });
  const signal = new AbortController(); let authorizations = 0;
  const session = { getEntry() { return undefined; } };
  agent.beforeToolCall = async () => { authorizations++; return undefined; };
  const owner = new SubagentExecution(agent, new Map([[tool.name, tool as any]]), new Map([[tool.name, tool]]), {
    profile: { mode: "host-write", workspace: process.cwd(), directories: [], generation: 0, cwd: process.cwd(), writable: false },
    toolCallId: "owned-task", tools: ["read"], signal: signal.signal, assertCurrent() { signal.signal.throwIfAborted(); },
  }, session as any);
  return { owner, signal, agent, session, get authorizations() { return authorizations; } };
}
const smallResult = { content: [{ type: "text" as const, text: "owned receipt" }], details: undefined };

function channel(t: test.TestContext, execute: AgentTool["execute"]) {
  const f = fixture(execute), proc: any = new EventEmitter(), failures: string[] = [];
  proc.connected = true;
  proc.send = (raw: string, done: (error: null) => void) => { queueMicrotask(() => (process as EventEmitter).emit("message", raw)); done(null); };
  const oldConnected = Object.getOwnPropertyDescriptor(process, "connected"), oldSend = Object.getOwnPropertyDescriptor(process, "send");
  Object.defineProperty(process, "connected", { value: true, configurable: true });
  Object.defineProperty(process, "send", { value: (raw: string, done: (error: null) => void) => { proc.emit("message", raw); done(null); }, configurable: true });
  const server = new SubagentExecutionServer(f.owner), client = new SubagentParentClient();
  server.attach(proc, reason => { failures.push(reason); process.emit("disconnect"); });
  t.after(async () => {
    client.dispose(); await server.dispose();
    if (oldConnected) Object.defineProperty(process, "connected", oldConnected); else delete (process as any).connected;
    if (oldSend) Object.defineProperty(process, "send", oldSend); else delete (process as any).send;
    assert.equal(proc.listenerCount("message"), 0);
  });
  return { ...f, client, failures };
}

test("child invocation cancellation reaches the parent and waits for actual cleanup", async t => {
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; }), cleanup = new Promise<void>(resolve => { release = resolve; });
  let parentSignal: AbortSignal | undefined, completed = false;
  const f = channel(t, async (_id, _args, signal) => {
    parentSignal = signal; start(); await cleanup; return smallResult;
  });
  await f.client.initialize();
  const abort = new AbortController();
  const request = f.client.definitions().read.execute("owned", { path: "sample.txt" }, abort.signal, undefined, {} as any);
  const finished = request.then(() => { completed = true; }, () => { completed = true; });
  try {
    await started; abort.abort(); await tick();
    assert.equal(parentSignal?.aborted, true, "cancellation must reach the actual parent tool signal");
    assert.equal(completed, false, "child must wait while the actual tool still owns cleanup");
  } finally { release(); await finished; }
  assert.deepEqual((await request).content, smallResult.content, "a completed native receipt must survive a cancellation race");
  assert.equal((await f.client.definitions().read.execute("next", { path: "sample.txt" }, undefined, undefined, {} as any)).isError, false);
  assert.deepEqual(f.failures, []);
});

test("a locally rejected IPC payload does not consume the next request sequence", async t => {
  const f = channel(t, async () => smallResult); await f.client.initialize();
  const tool = f.client.definitions().read;
  await assert.rejects(tool.execute("oversized", { path: "sample.txt", edits: new Array(6).fill({ newLines: new Array(4000).fill("x") }) }, undefined, undefined, {} as any), /node|20000|budget|complex/i);
  const result = await tool.execute("next", { path: "sample.txt" }, undefined, undefined, {} as any);
  assert.equal(result.isError, false); assert.deepEqual(f.failures, []);
});

test("a read name alone cannot opt a tool or sandbox into host script concurrency", async t => {
  const f = fixture(async () => smallResult);
  t.after(() => f.owner.dispose());
  const tool = f.agent.state.tools[0]!;
  assert.equal(f.owner.concurrentReadPath("read"), undefined);
  tool.executionPath = { access: "read", argument: "path", cwd: process.cwd() };
  assert.equal(f.owner.concurrentReadPath("read"), tool.executionPath);
  tool.executionMode = "sequential";
  assert.equal(f.owner.concurrentReadPath("read"), undefined);
  tool.executionMode = "parallel";
  f.owner.profile.mode = "sandbox-write";
  assert.equal(f.owner.concurrentReadPath("read"), undefined);
  f.owner.profile.mode = "read-only";
  assert.equal(f.owner.concurrentReadPath("read"), undefined);
});

test("parent task channel has one request slot and releases cancellation ownership without touching the provider", async () => {
  let release!: () => void, entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const f = fixture(async (_id, _args, signal) => {
    entered(); await new Promise<void>(resolve => { release = resolve; signal!.addEventListener("abort", () => resolve(), { once: true }); });
    return smallResult;
  });
  const before = getEventListeners(f.signal.signal, "abort").length;
  assert.equal((f.owner as any).session, f.session);
  const pending = f.owner.execute("read", { path: "sample.txt" }); await started;
  assert.throws(() => f.owner.execute("read", { path: "sample.txt" }), /already busy/);
  f.signal.abort(); await pending; await f.owner.dispose(); release();
  assert.equal(f.authorizations, 1); assert.equal(f.agent.state.isStreaming, false); assert.equal(before, 1);
  assert.equal(getEventListeners(f.signal.signal, "abort").length, 0);
  for (const field of ["agent", "check", "session"]) assert.equal((f.owner as any)[field], undefined);
  assert.equal((f.owner as any).requests.size, 0);
  assert.equal((f.owner as any).delegationPrefix, "");
  assert.equal((f.owner as any).tools.length + f.owner.descriptors.length, 0);
  assert.throws(() => f.owner.execute("read", { path: "sample.txt" }), /closed/);
  let finish!: (value: typeof smallResult) => void, enteredUncooperative!: () => void;
  const startedUncooperative = new Promise<void>(resolve => { enteredUncooperative = resolve; });
  const uncooperative = fixture(() => new Promise(resolve => { finish = resolve; enteredUncooperative(); }));
  const ignored = uncooperative.owner.execute("read", { path: "sample.txt" }); await startedUncooperative;
  const scope = (uncooperative.owner as any).requests.values().next().value.scope;
  assert.equal(scope.cancelGraceMs, 5000); scope.cancelGraceMs = 10; // Same owner, shorter test deadline only.
  const refused = assert.rejects(ignored, /ignored cancellation/);
  uncooperative.signal.abort();
  await assert.rejects(uncooperative.owner.dispose(), /effects may still be running/); await refused;
  finish(smallResult); await tick();
});

test("oversized completed results are bounded before JSON materialization and report possible effects once", async t => {
  let executions = 0, largeSerializations = 0;
  const f = fixture(async () => { executions++; return { content: [{ type: "text", text: "x".repeat(3 * 1024 * 1024) }], details: undefined }; });
  const stringify = JSON.stringify;
  t.mock.method(JSON, "stringify", (value: any, ...args: any[]) => { if (value?.result) largeSerializations++; return (stringify as any)(value, ...args); });
  const proc: any = new EventEmitter(), replies: any[] = [], failures: string[] = [];
  let replied!: () => void;
  const secondReply = new Promise<void>(resolve => { replied = resolve; });
  proc.connected = true;
  proc.send = (raw: string, done: (error: null) => void) => {
    replies.push(JSON.parse(raw.slice(WORKSPACE_MESSAGE_PREFIX.length)));
    if (replies.length >= 2) replied();
    done(null);
  };
  const server = new SubagentExecutionServer(f.owner); server.attach(proc, reason => { failures.push(reason); replied(); });
  try {
    proc.emit("message", WORKSPACE_MESSAGE_PREFIX + stringify({ id: 1, kind: "ready" })); await tick();
    proc.emit("message", WORKSPACE_MESSAGE_PREFIX + stringify({ id: 2, kind: "tool", name: "read", input: { path: "sample.txt" } }));
    await secondReply;
    assert.equal(replies.length, 2); assert.equal(replies[1].ok, false); assert.match(replies[1].reason, /Tool finished.*Effects may already exist/);
    assert.equal(executions, 1); assert.equal(largeSerializations, 0); assert.deepEqual(failures, []);
  } finally { await server.dispose(); }
  assert.equal(proc.listenerCount("message"), 0); assert.equal((server as any).owner, undefined);
});

test("delegated request allocations and task references remain bounded after success and disposal", { skip: !global.gc }, async t => {
  const profiler = new InspectorSession(); profiler.connect();
  const f = fixture(async () => smallResult), references: WeakRef<object>[] = [];
  try {
    for (let i = 0; i < 20; i++) await f.owner.execute("read", { path: "sample.txt" });
    await profiler.post("HeapProfiler.startSampling", { samplingInterval: 4096 });
    for (let i = 0; i < 1000; i++) await f.owner.execute("read", { path: "sample.txt" });
    const { profile } = await profiler.post("HeapProfiler.stopSampling");
    let sampled = 0; const nodes = [profile.head]; while (nodes.length) { const node = nodes.pop()!; sampled += node.selfSize; nodes.push(...node.children); }
    await f.owner.dispose();
    async function cycles() {
      for (let i = 0; i < 16; i++) {
        const cycle = fixture(async () => smallResult); references.push(new WeakRef(cycle.owner));
        await cycle.owner.execute("read", { path: "sample.txt" }); await cycle.owner.dispose();
      }
    }
    await cycles(); for (let i = 0; i < 4; i++) { await tick(); global.gc!(); }
    assert.equal(references.filter(ref => ref.deref()).length, 0);
    assert.equal(f.authorizations, 1020); assert.equal((f.owner as any).requests.size, 0);
    t.diagnostic(JSON.stringify({ requests: 1000, requestSlot: 1, providerRequests: 0, retainedScopes: 0, taskReferences: 16, liveTaskReferences: 0, sampledBytes: sampled, sampledBytesPerRequest: sampled / 1000 }));
  } finally { profiler.disconnect(); await f.owner.dispose(); }
});

test("exact-path auth.json guard respects custom options.agentDir without entering tool dispatch or IPC profile", async () => {
  const customAgentDir = join(process.cwd(), "custom-agent-dir-fixture");
  const authPath = join(customAgentDir, "config", "auth.json");
  const tool: AgentTool = { name: "read", label: "Read", description: "Owned probe", parameters: Type.Object({ path: Type.Optional(Type.String()), file_path: Type.Optional(Type.String()) }), execute: async () => smallResult };
  const agent = new Agent({ initialState: { tools: [tool] }, streamFn: () => { throw new Error("No provider may start"); } });
  let authorizations = 0;
  agent.beforeToolCall = async () => { authorizations++; return undefined; };
  const signal = new AbortController();
  const owner = new SubagentExecution(agent, new Map([[tool.name, tool as any]]), new Map([[tool.name, tool]]), {
    profile: { mode: "host-write", workspace: process.cwd(), directories: [], generation: 0, cwd: process.cwd(), writable: false },
    toolCallId: "custom-agent-task", tools: ["read"], signal: signal.signal, assertCurrent() { signal.signal.throwIfAborted(); },
    agentDir: customAgentDir,
  });
  try {
    assert.equal("agentDir" in owner.profile, false, "agentDir must not be placed on IPC profile");
    const direct = await owner.execute("read", { path: authPath });
    assert.equal(direct.isError, true);
    assert.equal(direct.executionStatus, "not_executed");
    assert.match(JSON.stringify(direct.content), /authentication storage/);
    const viaFilePath = await owner.execute("read", { file_path: authPath });
    assert.equal(viaFilePath.isError, true);
    assert.match(JSON.stringify(viaFilePath.content), /authentication storage/);
    assert.equal(authorizations, 0);
    const other = await owner.execute("read", { path: join(customAgentDir, "config", "settings.json") });
    assert.equal(other.isError, false);
    assert.equal(authorizations, 1);
  } finally { await owner.dispose(); }
});

test("auth.json guard blocks exact matches and ancestor copy/move/delete while excluding auth.json on ancestor grep", async () => {
  const winAuth = "c:/users/a/.sp/agent/config/auth.json";
  const posixAuth = "/home/a/.sp/agent/config/auth.json";
  assert.equal(isSameOrAncestor(winAuth, winAuth), true);
  assert.equal(isSameOrAncestor("c:/users/a/.sp/agent/config", winAuth), true);
  assert.equal(isSameOrAncestor("c:/users/a/.sp/agent/config/", winAuth), true);
  assert.equal(isSameOrAncestor("c:/users/a/.sp/agent", winAuth), true);
  assert.equal(isSameOrAncestor("c:/", winAuth), true);
  assert.equal(isSameOrAncestor("c:", winAuth), true);
  assert.equal(isSameOrAncestor("d:/", winAuth), false);
  assert.equal(isSameOrAncestor("d:", winAuth), false);
  assert.equal(isSameOrAncestor("c:/users/a/.sp/agent/config-other", winAuth), false);
  assert.equal(isSameOrAncestor("c:/users/a/.sp/agent/config.bak", winAuth), false);
  assert.equal(isSameOrAncestor(`${winAuth}/child`, winAuth), false);
  assert.equal(isSameOrAncestor("/", posixAuth), true);
  assert.equal(isSameOrAncestor("/", "/"), true);
  assert.equal(isSameOrAncestor("/", winAuth), false);
  assert.equal(isSameOrAncestor("", posixAuth), false);

  const customAgentDir = join(process.cwd(), "custom-agent-dir-ancestor");
  const configDir = join(customAgentDir, "config");
  const authPath = join(configDir, "auth.json");
  const siblingDir = join(customAgentDir, "config-other");
  const norm = (value: string) => {
    const slash = resolve(value).replaceAll("\\", "/");
    return process.platform === "win32" ? slash.toLowerCase() : slash;
  };
  const rootKey = norm(parse(customAgentDir).root);
  const rootRel = norm(authPath).slice(rootKey.length);
  const cwdKey = norm(process.cwd());
  const wsRel = norm(authPath).slice(cwdKey.length + (cwdKey.endsWith("/") ? 0 : 1));

  const names = ["grep", "ls", "find", "copy", "move", "delete", "file_batch"] as const;
  const defs = new Map<string, any>();
  const toolMap = new Map<string, AgentTool>();
  let consumeInTool = true;
  let throwInTool = false;
  let lastGrepCallId = "";
  let lastBinding: readonly string[] | undefined;
  const resetBinding = (): void => { lastBinding = undefined; };
  const readBinding = (): readonly string[] | undefined => lastBinding;
  for (const name of names) {
    const tool: AgentTool = {
      name, label: name, description: "Owned probe", parameters: Type.Object({}, { additionalProperties: true }),
      execute: async (id) => {
        if (name === "grep") {
          lastGrepCallId = id;
          if (consumeInTool) lastBinding = consumeSearchExclusions(id);
          if (throwInTool) throw new Error("probe grep failure");
        }
        return smallResult;
      },
    };
    defs.set(name, tool);
    toolMap.set(name, tool);
  }
  const agent = new Agent({ initialState: { tools: [...toolMap.values()] }, streamFn: () => { throw new Error("No provider may start"); } });
  let authorizations = 0;
  agent.beforeToolCall = async () => { authorizations++; return undefined; };
  const signal = new AbortController();
  const owner = new SubagentExecution(agent, defs, toolMap, {
    profile: { mode: "host-write", workspace: process.cwd(), directories: [], generation: 0, cwd: configDir, writable: true },
    toolCallId: "ancestor-auth-task", tools: [...names], signal: signal.signal, assertCurrent() { signal.signal.throwIfAborted(); },
    agentDir: customAgentDir,
  });
  try {
    const out = join(process.cwd(), "cloned-config");
    const blocked: Array<[string, Record<string, unknown>]> = [
      ["grep", { pattern: "refresh", path: authPath }],
      ["grep", { pattern: "refresh", path: siblingDir, file_path: configDir }],
      ["grep", { pattern: "refresh", path: siblingDir, file_path: authPath }],
      ["copy", { path: configDir, destination: out }],
      ["copy", { items: [{ path: configDir, destination: out }] }],
      ["move", { path: configDir, destination: out }],
      ["delete", { path: configDir }],
      ["delete", { paths: [configDir] }],
      ["file_batch", { operations: [{ operation: "copy", path: configDir, destination: out }] }],
      ["file_batch", { operations: [{ operation: "move", path: configDir, destination: out }] }],
      ["file_batch", { operations: [{ operation: "delete", path: configDir }] }],
    ];
    for (const [toolName, input] of blocked) {
      const res = await owner.execute(toolName, input);
      assert.equal(res.isError, true, `${toolName} ${JSON.stringify(input)}`);
      assert.equal(res.executionStatus, "not_executed");
      assert.match(JSON.stringify(res.content), /authentication storage/);
    }
    assert.equal(authorizations, 0);

    const excludedGrep: Array<[Record<string, unknown>, string]> = [
      [{ pattern: "refresh" }, "auth.json"],
      [{ pattern: "refresh", path: configDir }, "auth.json"],
      [{ pattern: "refresh", path: customAgentDir }, "config/auth.json"],
      [{ pattern: "refresh", path: process.cwd() }, wsRel],
      [{ pattern: "refresh", path: parse(customAgentDir).root }, rootRel],
    ];
    for (const [input, expected] of excludedGrep) {
      resetBinding();
      const res = await owner.execute("grep", input);
      assert.equal(res.isError, false, JSON.stringify(input));
      const observed = readBinding();
      assert.deepEqual(observed, [expected], JSON.stringify(input));
      assert.equal(consumeSearchExclusions(lastGrepCallId), undefined, "exclusion must be consumed/released");
    }

    // Verify unconsumed exclusions are released in finally on both success and tool error.
    consumeInTool = false;
    lastGrepCallId = "";
    assert.equal((await owner.execute("grep", { pattern: "refresh", path: configDir })).isError, false);
    assert.ok(lastGrepCallId);
    assert.equal(consumeSearchExclusions(lastGrepCallId), undefined);
    throwInTool = true;
    lastGrepCallId = "";
    assert.equal((await owner.execute("grep", { pattern: "refresh", path: configDir })).isError, true);
    assert.ok(lastGrepCallId);
    assert.equal(consumeSearchExclusions(lastGrepCallId), undefined);
    consumeInTool = true;
    throwInTool = false;

    const authBeforeAllowed = authorizations;
    const allowed: Array<[string, Record<string, unknown>]> = [
      ["grep", { pattern: "ok", path: siblingDir }],
      ["ls", { path: configDir }],
      ["find", { path: configDir, pattern: "*.json" }],
      ["copy", { path: join(siblingDir, "a.txt"), destination: join(customAgentDir, "copied.txt") }],
      ["copy", { path: join(siblingDir, "a.txt"), destination: configDir }],
      ["file_batch", { operations: [{ operation: "write", path: join(configDir, "note.txt"), mode: "create", content: "ok" }] }],
      ["file_batch", { operations: [{ operation: "edit", path: join(configDir, "settings.json") }] }],
      ["file_batch", { operations: [{ operation: "copy", path: join(siblingDir, "a.txt"), destination: join(configDir, "a.txt") }] }],
    ];
    for (const [toolName, input] of allowed) {
      resetBinding();
      const res = await owner.execute(toolName, input);
      assert.equal(res.isError, false, `${toolName} ${JSON.stringify(input)}`);
      if (toolName === "grep") assert.equal(readBinding(), undefined, "non-ancestor grep must bind nothing");
    }
    assert.equal(authorizations - authBeforeAllowed, allowed.length);
  } finally { await owner.dispose(); }

  const sandboxOwner = new SubagentExecution(agent, defs, toolMap, {
    profile: { mode: "sandbox-write", workspace: process.cwd(), directories: [], generation: 0, cwd: siblingDir, writable: true },
    toolCallId: "sandbox-ancestor-task", tools: ["grep"], signal: signal.signal, assertCurrent() { signal.signal.throwIfAborted(); },
    agentDir: customAgentDir,
  });
  let lstatCalls = 0;
  const restoreLstat = patchFsPromise("lstat", (orig, ...args) => { lstatCalls++; return (orig as any)(...args); });
  try {
    resetBinding();
    const guestInput = Object.freeze({ pattern: "ok", path: join(siblingDir, "nonexistent\u3000guest-only") });
    const res = await sandboxOwner.execute("grep", guestInput);
    assert.equal(res.isError, false);
    assert.equal(lstatCalls, 0, "sandbox-mode grep must skip resolveReadPathAsync");
    assert.equal(readBinding(), undefined);

    resetBinding();
    const ancestorRes = await sandboxOwner.execute("grep", { pattern: "ok", path: configDir });
    assert.equal(ancestorRes.isError, false);
    assert.deepEqual(readBinding(), ["auth.json"]);
    assert.equal(consumeSearchExclusions(lastGrepCallId), undefined);
  } finally {
    restoreLstat();
    await sandboxOwner.dispose();
  }
});

test("canonicalizeProspectivePath stops immediately when aborted across missing segments", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let calls: string[] = [];
  const restore = patchFsPromise("realpath", async (orig, target, ...rest) => {
    calls.push(String(target));
    if (calls.length === 1 && !ac.signal.aborted) {
      ac.abort();
      const err: NodeJS.ErrnoException = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    }
    return (orig as any)(target, ...rest);
  });
  const ac = new AbortController();
  try {
    const deep = join(process.cwd(), "missing-a", "missing-b", "missing-c");
    await assert.rejects(canonicalizeProspectivePath(deep, preAborted.signal), { name: "AbortError" });
    assert.equal(calls.length, 0);
    await assert.rejects(canonicalizeProspectivePath(deep, ac.signal), { name: "AbortError" });
    assert.equal(calls.length, 1, `expected stop after first segment, got ${JSON.stringify(calls)}`);
    assert.equal(basename(calls[0]!), "missing-c");
  } finally { restore(); }
});

test("cancelRequest during inspectAuthStorage stops remaining targets, skips tool execution, and keeps IPC channel healthy", async t => {
  let deleteCalls = 0;
  let readCalls = 0;
  const deleteTool: AgentTool = { name: "delete", label: "Delete", description: "Delete probe", parameters: Type.Object({ paths: Type.Array(Type.String()) }), execute: async () => { deleteCalls++; return smallResult; } };
  const readTool: AgentTool = { name: "read", label: "Read", description: "Read probe", parameters: Type.Object({ path: Type.String() }), execute: async () => { readCalls++; return smallResult; } };
  const defs = new Map<string, any>([["delete", deleteTool], ["read", readTool]]);
  const toolMap = new Map<string, AgentTool>([["delete", deleteTool], ["read", readTool]]);
  const agent = new Agent({ initialState: { tools: [deleteTool, readTool] }, streamFn: () => { throw new Error("No provider may start"); } });
  const parentAbort = new AbortController();
  const owner = new SubagentExecution(agent, defs, toolMap, {
    profile: { mode: "host-write", workspace: process.cwd(), directories: [], generation: 0, cwd: process.cwd(), writable: true },
    toolCallId: "cancel-preflight-task", tools: ["delete", "read"], signal: parentAbort.signal, assertCurrent() { parentAbort.signal.throwIfAborted(); },
  });
  const proc: any = new EventEmitter();
  const failures: string[] = [];
  const replies: any[] = [];
  proc.connected = true;
  proc.send = (raw: string, done: (error: null) => void) => {
    replies.push(JSON.parse(raw.slice(WORKSPACE_MESSAGE_PREFIX.length)));
    queueMicrotask(() => (process as EventEmitter).emit("message", raw));
    done(null);
  };
  const oldConnected = Object.getOwnPropertyDescriptor(process, "connected");
  const oldSend = Object.getOwnPropertyDescriptor(process, "send");
  Object.defineProperty(process, "connected", { value: true, configurable: true });
  Object.defineProperty(process, "send", { value: (raw: string, done: (error: null) => void) => { proc.emit("message", raw); done(null); }, configurable: true });
  const server = new SubagentExecutionServer(owner);
  const client = new SubagentParentClient();
  server.attach(proc, reason => { failures.push(reason); process.emit("disconnect"); });

  let enteredT1!: () => void;
  let releaseT1!: () => void;
  const t1Ready = new Promise<void>(r => { enteredT1 = r; });
  const t1Gate = new Promise<void>(r => { releaseT1 = r; });
  const seen: string[] = [];
  const restore = patchFsPromise("realpath", async (orig, target, ...rest) => {
    const name = basename(String(target));
    if (name.startsWith("cancel-preflight-t")) seen.push(name);
    if (name === "cancel-preflight-t1.txt") {
      enteredT1();
      await t1Gate;
    }
    return (orig as any)(target, ...rest);
  });
  t.after(async () => {
    releaseT1?.();
    restore();
    client.dispose();
    await server.dispose();
    if (oldConnected) Object.defineProperty(process, "connected", oldConnected); else delete (process as any).connected;
    if (oldSend) Object.defineProperty(process, "send", oldSend); else delete (process as any).send;
  });

  await client.initialize();
  const reqAbort = new AbortController();
  const pending = client.definitions().delete.execute("c1", { paths: ["cancel-preflight-t1.txt", "cancel-preflight-t2.txt", "cancel-preflight-t3.txt"] }, reqAbort.signal, undefined, {} as any);
  await t1Ready;
  reqAbort.abort();
  await tick();
  releaseT1();
  const cancelled = await pending;
  assert.deepEqual(seen, ["cancel-preflight-t1.txt"]);
  assert.equal(deleteCalls, 0);
  assert.deepEqual(failures, []);
  assert.equal(replies[1]?.ok, true);
  assert.equal(replies[1]?.result?.isError, true);
  assert.equal(replies[1]?.result?.executionStatus, "not_executed");
  assert.deepEqual(replies[1]?.result?.content, [{ type: "text", text: "Operation aborted" }]);
  assert.deepEqual(replies[1]?.result?.details, {});
  assert.equal(cancelled.isError, true);

  const next = await client.definitions().read.execute("c2", { path: "sample.txt" }, undefined, undefined, {} as any);
  assert.equal(next.isError, false);
  assert.equal(readCalls, 1);
  assert.deepEqual(failures, []);
});

test("dispose and parentSignal abort during inspectAuthStorage stop cleanly, wait for settlement, and bound stalls", async () => {
  const makeOwner = (id: string) => {
    let calls = 0;
    const tool: AgentTool = { name: "delete", label: "Delete", description: "Delete probe", parameters: Type.Object({ paths: Type.Array(Type.String()) }), execute: async () => { calls++; return smallResult; } };
    const agent = new Agent({ initialState: { tools: [tool] }, streamFn: () => { throw new Error("No provider may start"); } });
    const signal = new AbortController();
    const owner = new SubagentExecution(agent, new Map([[tool.name, tool as any]]), new Map([[tool.name, tool]]), {
      profile: { mode: "host-write", workspace: process.cwd(), directories: [], generation: 0, cwd: process.cwd(), writable: true },
      toolCallId: id, tools: ["delete"], signal: signal.signal, assertCurrent() { signal.signal.throwIfAborted(); },
    });
    return { owner, signal, get calls() { return calls; } };
  };

  let entered!: () => void;
  let release!: () => void;
  let gateTarget = "";
  const seen: string[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const restore = patchFsPromise("realpath", async (orig, target, ...rest) => {
    const name = basename(String(target));
    if (name.startsWith("dispose-preflight-") || name.startsWith("revoke-preflight-") || name.startsWith("stall-preflight-")) seen.push(name);
    if (name === gateTarget) {
      entered();
      await gate;
    }
    return (orig as any)(target, ...rest);
  });
  let ready = Promise.resolve();
  let gate = Promise.resolve();
  const armGate = (target: string) => {
    gateTarget = target;
    seen.length = 0;
    ready = new Promise<void>(r => { entered = r; });
    gate = new Promise<void>(r => { release = r; });
  };

  try {
    // 1. Cooperative dispose waits for in-flight preflight settlement and does not touch t2.
    armGate("dispose-preflight-d1.txt");
    const d = makeOwner("dispose-preflight");
    const dPending = d.owner.execute("delete", { paths: ["dispose-preflight-d1.txt", "dispose-preflight-d2.txt"] });
    await ready;
    let disposeDone = false;
    const disposing = d.owner.dispose().then(() => { disposeDone = true; });
    await tick();
    assert.equal(disposeDone, false, "dispose must wait for in-flight preflight");
    release();
    await disposing;
    const dRes = await dPending;
    assert.equal(dRes.isError, true);
    assert.equal(dRes.executionStatus, "not_executed");
    assert.deepEqual(seen, ["dispose-preflight-d1.txt"]);
    assert.equal(d.calls, 0);
    for (const field of ["agent", "check", "session"]) assert.equal((d.owner as any)[field], undefined);
    assert.equal((d.owner as any).requests.size, 0);

    // 2. parentSignal abort (revoke) mid-preflight stops p2, does not run tool, and closes future execute().
    armGate("revoke-preflight-p1.txt");
    const r = makeOwner("revoke-preflight");
    const rPending = r.owner.execute("delete", { paths: ["revoke-preflight-p1.txt", "revoke-preflight-p2.txt"] });
    await ready;
    r.signal.abort();
    release();
    const rRes = await rPending;
    assert.equal(rRes.isError, true);
    assert.equal(rRes.executionStatus, "not_executed");
    assert.deepEqual(seen, ["revoke-preflight-p1.txt"]);
    assert.equal(r.calls, 0);
    assert.throws(() => r.owner.execute("delete", { paths: ["after.txt"] }), { name: "AbortError" });
    await r.owner.dispose();

    // 3. Stalled realpath outliving disposeGraceMs reports cleanup failure with no unhandled rejection.
    armGate("stall-preflight-s1.txt");
    const s = makeOwner("stall-preflight");
    (s.owner as any).disposeGraceMs = 15;
    const sPending = s.owner.execute("delete", { paths: ["stall-preflight-s1.txt", "stall-preflight-s2.txt"] });
    await ready;
    await assert.rejects(s.owner.dispose(), /effects may still be running/);
    for (const field of ["agent", "check", "session"]) assert.equal((s.owner as any)[field], undefined);
    assert.equal((s.owner as any).requests.size, 0);
    release();
    const sRes = await sPending;
    assert.equal(sRes.executionStatus, "not_executed");
    await tick();
    assert.deepEqual(unhandled, []);
  } finally {
    release?.();
    restore();
    process.off("unhandledRejection", onUnhandled);
  }
});

test("inspectAuthStorage handles malformed mutation inputs without crashing or dropping auth.json", async () => {
  const customAgentDir = join(process.cwd(), "custom-agent-malformed");
  const configDir = join(customAgentDir, "config");
  const authPath = join(configDir, "auth.json");
  const names = ["copy", "move", "delete", "file_batch"] as const;
  const defs = new Map<string, any>();
  const toolMap = new Map<string, AgentTool>();
  for (const name of names) {
    const tool: AgentTool = { name, label: name, description: name, parameters: Type.Object({}, { additionalProperties: true }), execute: async () => smallResult };
    defs.set(name, tool);
    toolMap.set(name, tool);
  }
  const agent = new Agent({ initialState: { tools: [...toolMap.values()] }, streamFn: () => { throw new Error("No provider may start"); } });
  const signal = new AbortController();
  const owner = new SubagentExecution(agent, defs, toolMap, {
    profile: { mode: "host-write", workspace: process.cwd(), directories: [], generation: 0, cwd: process.cwd(), writable: true },
    toolCallId: "malformed-task", tools: [...names], signal: signal.signal, assertCurrent() { signal.signal.throwIfAborted(); },
    agentDir: customAgentDir,
  });
  try {
    // Must not crash on non-array/non-object entries.
    for (const [name, input] of [
      ["delete", { paths: "abc" }],
      ["copy", { items: { length: 2 } }],
      ["file_batch", { operations: ["abc"] }],
      ["file_batch", { operations: [null] }],
    ] as const) {
      const res = await owner.execute(name, input as any);
      assert.equal(res.isError, false, `${name} ${JSON.stringify(input)}`);
    }
    // Must not drop authPath/configDir in mixed or partially malformed payloads.
    for (const [name, input] of [
      ["copy", { paths: ["a"], items: [{ path: authPath }] }],
      ["copy", { paths: "abc", items: [{ path: authPath }] }],
      ["copy", { items: [null, { path: authPath }] }],
      ["delete", { paths: "abc", path: authPath }],
      ["file_batch", { operations: ["abc", null, { operation: "delete", path: configDir }] }],
    ] as const) {
      const res = await owner.execute(name, input as any);
      assert.equal(res.isError, true, `${name} ${JSON.stringify(input)}`);
      assert.equal(res.executionStatus, "not_executed");
      assert.match(JSON.stringify(res.content), /authentication storage/);
    }
  } finally { await owner.dispose(); }
});
