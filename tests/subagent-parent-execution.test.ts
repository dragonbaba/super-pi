import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";
import { default as childGuard } from "../packages/extensions/subagent/child-guard.ts";
import { createEventBus } from "../packages/coding-agent/src/core/event-bus.ts";
import { createExtensionRuntime } from "../packages/coding-agent/src/core/extensions/loader.ts";
import { SessionFiles } from "../packages/coding-agent/src/core/files/session-files.ts";
import { ALPHA_MODEL, alphaModelRuntime } from "./helpers/alpha-session.ts";
import { createAgentSession } from "../packages/coding-agent/src/core/sdk.ts";
import { DefaultResourceLoader } from "../packages/coding-agent/src/core/resource-loader.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { disposeNativeFileWorker } from "../packages/coding-agent/src/core/files/native-file-client.ts";
import { AssistantMessageEventStream } from "../packages/ai/src/utils/event-stream.ts";
import { emitSessionShutdownEvent } from "../packages/coding-agent/src/core/extensions/runner.ts";
import { getBinDir } from "../packages/coding-agent/src/config.ts";
import { getToolPath } from "../packages/coding-agent/src/utils/tools-manager.ts";
import { FileResultWriter } from "../packages/coding-agent/src/core/files/file-result-store.ts";
import { mutationRequestHash } from "../packages/coding-agent/src/core/files/file-invocation.ts";
import toolClassification from "../packages/tool-classification/src/index.ts";
import { historyContent, prefixTransport } from "./helpers/provider-prefix-transport.ts";
import type { AgentSession } from "../packages/coding-agent/src/core/agent-session.ts";

const owned = createOwnedTaskFixture("subagent-parent-execution-"), agentDir = join(owned.root, "agent");
const keys = ["TMP", "TEMP", "TMPDIR", "SP_CODING_AGENT_DIR", "SP_SOURCE_LAUNCHER", "SP_BUNDLED_AGENTS_DIR", "SP_OFFLINE"];
const old = keys.map(key => process.env[key]);
let savedPathKey: string | undefined;
let savedPathValue: string | undefined;
{
  const hostFd = getToolPath("fd", { workspace: owned.root });
  if (hostFd) {
    const norm = (value: string) => process.platform === "win32" ? resolve(value).toLowerCase() : resolve(value);
    const fdDir = dirname(hostFd);
    let binDir = getBinDir();
    try { binDir = realpathSync(binDir); } catch { /* keep configured bin dir */ }
    if (norm(fdDir) === norm(binDir)) {
      const pathKey = (process.platform === "win32" ? Object.keys(process.env).find(key => key.toLowerCase() === "path") : undefined) ?? "PATH";
      const current = process.env[pathKey] ?? "";
      const entries = current.split(delimiter).filter(Boolean).map(entry => norm(entry.replace(/^["']|["']$/g, "")));
      if (!entries.includes(norm(fdDir))) {
        savedPathKey = pathKey;
        savedPathValue = process.env[pathKey];
        process.env[pathKey] = current ? `${current}${delimiter}${fdDir}` : fdDir;
      }
    }
  }
}
for (const key of keys.slice(0, 3)) process.env[key] = owned.root;
process.env.SP_CODING_AGENT_DIR = agentDir;
process.env.SP_OFFLINE = "1";
process.env.SP_SOURCE_LAUNCHER = fileURLToPath(new URL("fixtures/subagent-parent-cli.mjs", import.meta.url));
delete process.env.SP_BUNDLED_AGENTS_DIR;
mkdirSync(join(agentDir, "agents"), { recursive: true }); mkdirSync(join(agentDir, "config"));
writeFileSync(join(agentDir, "agents", "reader.md"), "---\nname: reader\ndescription: Owned fixture\n---\nRead the assigned fixture.");
writeFileSync(join(agentDir, "agents", "writer.md"), "---\nname: writer\ndescription: Owned fixture\ntools: read,find,write,edit,copy,delete,move,file_batch,file_result,bash,powershell\n---\nExecute the assigned fixture.");
const { default: subagent } = await import("../packages/extensions/subagent/index.ts");
test.after(async () => {
  await disposeNativeFileWorker();
  keys.forEach((key, index) => { if (old[index] === undefined) delete process.env[key]; else process.env[key] = old[index]; });
  if (savedPathKey !== undefined) {
    if (savedPathValue === undefined) delete process.env[savedPathKey];
    else process.env[savedPathKey] = savedPathValue;
  }
  owned.cleanup();
});

async function fixture(t: test.TestContext, environment?: "trusted-host" | "sandbox", hasUI = true, shellCommandPrefix?: string, mode: "host-restricted" | "host-auto" | "host-write" | "read-only" | "sandbox-write" = "host-write", extensionFactories = [subagent], executionPermissions: { approval?: "interactive" | "never"; rules?: any[] } = { rules: [{ tool: "*", decision: "allow" }] }, agentDirRelative?: string) {
  const root = await fs.realpath(await fs.mkdtemp(join(owned.root, "case-"))), cwd = join(root, "project 中文 space");
  const sessionAgentDir = agentDirRelative ? join(cwd, agentDirRelative) : agentDir;
  await fs.mkdir(cwd); await fs.writeFile(join(cwd, "sample.txt"), "marker\n");
  await fs.writeFile(join(agentDir, "config", "settings.json"), JSON.stringify({ executionEnvironment: environment, compaction: { enabled: false },
    powershellStatus: mode === "host-write" ? undefined : { available: false } }));
  const settings = SettingsManager.inMemory({ executionEnvironment: environment, shellCommandPrefix, compaction: { enabled: false }, retry: { enabled: false }, executionPermissions });
  settings.setPermissionModeForSession(mode);
  const additional = join(root, "Assets 中文 ' space");
  if (mode !== "host-write") {
    await fs.mkdir(additional); await fs.writeFile(join(additional, "sample.txt"), "additional marker\n");
    settings.setSessionDirectories([await fs.realpath(additional)]);
  }
  // Prefix compatibility also exercises the same Windows directory with a different spelling.
  const sessionCwd = shellCommandPrefix && process.platform === "win32" ? cwd.toUpperCase() : cwd;
  const resources = new DefaultResourceLoader({ cwd: sessionCwd, agentDir: sessionAgentDir, settingsManager: settings, noExtensions: true,
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories });
  await resources.reload(); assert.deepEqual(resources.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd: sessionCwd, agentDir: sessionAgentDir, resourceLoader: resources, settingsManager: settings,
    sessionManager: SessionManager.create(sessionCwd, join(root, "sessions")), model: ALPHA_MODEL, modelRuntime: alphaModelRuntime() });
  const runtime = resources.getExtensions().runtime, notices: string[] = []; let dialogs = 0, requests = 0;
  await session.bindExtensions(hasUI ? { mode: "tui", uiContext: { notify: (text: string) => { notices.push(text); },
    select: async (_title: string, choices: string[]) => { dialogs++; return choices[0]; } } as any } : { mode: "print" });
  t.after(async () => {
    session.agent.abort(); await session.agent.waitForIdle();
    await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" });
    session.dispose(); await runtime.executionBoundary.dispose(); await runtime.nativeFiles?.dispose(); await runtime.nativeTasks?.dispose();
    await session.waitForSessionLeaseRelease();
  });
  async function runCall(name: string, args: Record<string, unknown>) {
    let first = true;
    session.agent.streamFunction = () => {
      requests++;
      const content = first ? [{ type: "toolCall", id: `parent-call-${requests}`, name, arguments: args }]
        : [{ type: "text", text: "Parent complete" }];
      const stopReason = first ? "toolUse" : "stop"; first = false;
      const message: any = { role: "assistant", api: "openai-responses", provider: "fixture", model: ALPHA_MODEL.id, content, stopReason, timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = new AssistantMessageEventStream(); stream.push({ type: "done", reason: stopReason, message }); return stream;
    };
    await session.prompt("Run owned subagent");
    const result = session.agent.state.messages.filter(message => message.role === "toolResult").at(-1);
    return result;
  }
  async function run(code: string, agent = "reader", childCwd = cwd, extraArguments: Record<string, unknown> = {}) {
    await fs.writeFile(join(childCwd, "child-request.json"), JSON.stringify({ code, temp: owned.root }));
    return runCall("subagent", { agent, task: "Run the owned fixture", scope: "Owned fixture files", deliverable: "Tool receipts", stopCondition: "Return after the fixture code", cwd: childCwd, ...extraArguments });
  }
  return { root, cwd, additional, session, runtime, notices, run, runCall, get requests() { return requests; }, get dialogs() { return dialogs; },
    async observations(path = cwd) { return (await fs.readFile(join(path, "child-observation.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line)); } };
}

const liveSandbox = process.platform === "win32" && process.env.SUPERPI_MXC_LIVE === "1";

async function recordWireTurns(t: test.TestContext, session: AgentSession) {
  const transport = await prefixTransport(t, ALPHA_MODEL);
  return async (text: string) => {
    const before = transport.sent.length;
    session.agent.streamFunction = transport.stream;
    await session.prompt(text);
    const last = session.messages.at(-1);
    assert.ok(last?.role === "assistant" && last.stopReason === "stop", last?.role === "assistant" ? last.errorMessage : text);
    assert.equal(transport.sent.length, before + 1);
    return transport.sent[before]!;
  };
}

test("approval and project rule revocation preserve the request prefix and govern the next direct, nested and delegated calls", { timeout: 60000 }, async t => {
  const f = await fixture(t, "trusted-host", true, undefined, "host-write", [subagent, toolClassification]);
  const rules = await f.session.getProjectPermissionRules();
  assert.ok(rules);
  await fs.mkdir(dirname(rules.file), { recursive: true });
  const setDecision = (decision: "ask" | "deny") => fs.writeFile(rules.file, JSON.stringify({ version: 1,
    rules: ["read", "tasks"].map(tool => ({ tool, decision })) }));
  const probe = await recordWireTurns(t, f.session);
  const before = await probe("Baseline before approval");
  assert.ok(JSON.parse(before.prefix).prompt_cache_key, "exercise a transmitted session cache key");
  const read = 'await show((await tools.read({path:"sample.txt"})).ref)';
  await setDecision("ask");
  const nested = await f.runCall("codemode", { code: read });
  assert.equal(nested?.isError, false, JSON.stringify(nested));
  assert.match(JSON.stringify(nested.content), /marker/);
  const direct = await f.runCall("tasks", { action: "list" });
  assert.equal(direct?.isError, false, JSON.stringify(direct));
  assert.ok(f.dialogs > 0, "approval went through the real host");
  assert.equal((await probe("After approval")).prefix, before.prefix);

  await setDecision("deny");
  assert.equal((await probe("After revocation")).prefix, before.prefix);
  const deniedDirect = await f.runCall("tasks", { action: "list" });
  assert.equal(deniedDirect?.isError, true, JSON.stringify(deniedDirect));
  assert.match(JSON.stringify(deniedDirect.content), /POLICY_BLOCKED/);
  const deniedNested = await f.runCall("codemode", { code: read });
  assert.equal(deniedNested?.isError, true, JSON.stringify(deniedNested));
  assert.match(JSON.stringify(deniedNested.content), /POLICY_BLOCKED/);
  await f.run(read);
  const deniedChild = (await f.observations()).find(entry => entry.event === "result" && entry.name === "read");
  assert.equal(deniedChild?.isError, true, JSON.stringify(deniedChild));
  assert.match(JSON.stringify(deniedChild.content), /POLICY_BLOCKED/);
  assert.equal((await probe("Continue after refusals")).prefix, before.prefix);
});

test("first request exposes delegation and discovery preserves its prefix before a background child wakes its idle parent", { timeout: 15000 }, async t => {
  const f = await fixture(t, undefined, true, undefined, "host-write", [subagent, toolClassification]);
  const previousLauncher = process.env.SP_SOURCE_LAUNCHER;
  process.env.SP_SOURCE_LAUNCHER = fileURLToPath(new URL("./fixtures/subagent-managed-child.mjs", import.meta.url));
  try {
    const firstTools = f.session.getActiveToolNames();
    assert.ok(firstTools.includes("subagent"), "launcher available before first discovery");
    assert.ok(firstTools.includes("subagent_tasks"), "controller available before first discovery");
    const probe = await recordWireTurns(t, f.session);
    const first = await probe("Inspect available tools");
    assert.match(first.prefix, /"name":"subagent"/);
    const discovered = await f.runCall("codemode", { code: 'await show((await tools.tool_search({query:"delegation"})).ref)' });
    assert.equal(discovered?.isError, false, JSON.stringify(discovered?.content));
    assert.deepEqual(f.session.getActiveToolNames(), firstTools);
    const after = await probe("Continue after discovery");
    assert.equal(after.prefix, first.prefix);
    assert.deepEqual(historyContent(after.history).slice(0, first.history.length), historyContent(first.history));
    const visible = f.session.agent.state.modelTools!;
    assert.ok(visible.some(tool => tool.name === "subagent_tasks"));
    assert.match(visible.find(tool => tool.name === "subagent")!.description, /Define each assignment before launch/);
    assert.match(visible.find(tool => tool.name === "codemode")!.description, /Before calling subagent, define agent, task, scope, deliverable and stopCondition/);
    const incomplete = await f.runCall("subagent", { agent: "reader", task: "inspect", background: true });
    assert.equal(incomplete?.isError, true);
    assert.match(JSON.stringify(incomplete.content), /scope/);
    assert.deepEqual(await fs.readdir(f.cwd), ["sample.txt"]);
    const setupRequests = f.requests;
    const accepted = await f.run("", "reader", f.cwd, { task: "guidance-gate idle parent", readOnly: true, background: true });
    await f.session.waitForIdle();
    assert.equal(accepted?.isError, false, JSON.stringify(accepted));
    const receipt = JSON.stringify(accepted.content);
    assert.match(receipt, /end this turn.*completion report/);
    assert.match(receipt, /Do not resubmit/);
    const taskId = receipt.match(/[a-f0-9-]{36}-\d+/)?.[0];
    assert.ok(taskId);
    assert.equal(f.requests - setupRequests, 2);
    assert.equal(f.session.isIdle, true);

    let resumedInput = "";
    const respond = f.session.agent.streamFunction;
    f.session.agent.streamFunction = (model, context, options) => {
      resumedInput = JSON.stringify(context.messages);
      return respond(model, context, options);
    };
    const deadline = AbortSignal.timeout(8000);
    let ready = "";
    while (!ready) {
      ready = (await fs.readdir(f.cwd)).find(name => /^child-\d+\.ready\.json$/.test(name)) ?? "";
      if (!ready) await delay(10, undefined, { signal: deadline });
    }
    await fs.writeFile(join(f.cwd, ready.replace(".ready.json", ".release")), "");
    while (f.requests - setupRequests < 3) await delay(10, undefined, { signal: deadline });
    await f.session.waitForIdle();

    const reports = f.session.messages.filter(message => message.role === "custom" && message.customType === "subagent-completion");
    assert.equal(reports.length, 1);
    const report = reports[0];
    assert.ok(report.role === "custom");
    assert.equal(report.display, false, "the idle wake delivers the report only to the model");
    const content = JSON.stringify(report.content);
    assert.match(content, /Continue the parent task/);
    assert.ok(content.includes(taskId));
    assert.equal(resumedInput.split("AUTOMATIC BACKGROUND TASK REPORT").length - 1, 1);
    assert.ok(resumedInput.includes(taskId));
    assert.equal(f.requests - setupRequests, 3);
    assert.equal((await fs.readdir(f.cwd)).filter(name => /^child-\d+\.ready\.json$/.test(name)).length, 1);
  } finally {
    if (previousLauncher === undefined) delete process.env.SP_SOURCE_LAUNCHER;
    else process.env.SP_SOURCE_LAUNCHER = previousLauncher;
  }
});

test("real child pages only its own delegated omitted results and rejects another parent call", { timeout: 60000 }, async t => {
  const f = await fixture(t), manager = f.session.sessionManager, input = { path: join(f.cwd, "parent-only") };
  const callEntryId = manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "other-task", name: "delete", arguments: input }], timestamp: 0 } as any);
  const writer = new FileResultWriter({ callEntryId, toolCallId: "other-task", operation: "delete", requestHash: mutationRequestHash("delete", input), itemCount: 1 },
    (kind, data) => manager.appendCustomEntry(kind, data), manager);
  const prepared = writer.prepare(0, { operation: "delete", target: input.path, inputHash: mutationRequestHash("delete", input) });
  writer.ready(); writer.intent(0, prepared); writer.result(0, { operation: "delete", target: input.path, status: "failed_no_change", stateChanged: false });
  const foreign = writer.finish(); writer.dispose();
  const result = await f.run(`const operations=[];for(let i=0;i<70;i++)operations.push({operation:"write",path:"delegated/"+i,mode:"create",content:"own"});
const r=await tools.file_batch({operations});if(!r.details.itemsOmitted)throw new Error("expected omitted results");
let cursor, outcomes=0;do{const page=await tools.file_result({ref:r.details.resultRef,cursor,limit:128});for(const row of page.details.records)if(row.record.phase==="result"){if(row.record.status!=="succeeded")throw new Error("lost delegated outcome");outcomes++;}cursor=page.details.nextCursor??undefined;}while(cursor);
if(outcomes!==70)throw new Error("incomplete delegated outcomes");
const denied=await callTool("file_result",{ref:${JSON.stringify(foreign)}},{allowFailure:true});if(!denied.isError)throw new Error("foreign parent journal exposed");console.log({delegatedOutcomes:outcomes,foreignDenied:denied.isError});`, "writer");
  assert.equal((result as any)?.isError, true, "Cross-task journal access closes the delegated channel");
  assert.match(JSON.stringify(result), /FILE_RESULT_BRANCH/);
  const observed = await f.observations(), calls = observed.filter(entry => entry.event === "result" && entry.name === "file_result");
  let outcomes = 0;
  for (const call of calls) if (!call.isError) {
    const page = JSON.parse(call.content.find((part: any) => part.type === "text").text);
    for (const row of page.records) if (row.record.phase === "result") { assert.equal(row.record.status, "succeeded"); outcomes++; }
  }
  assert.equal(outcomes, 70, JSON.stringify(calls));
  assert.equal(await fs.readFile(join(f.cwd, "delegated", "69"), "utf8"), "own"); assert.equal(f.requests, 2);
});
test("PowerShell-only MXC roles keep writer admission and never expose Bash", async () => {
  const { assertSubagentBatchPreflight, effectiveTools } = await import("../packages/extensions/subagent/index.ts");
  const agent: any = { name: "shell", source: "user", tools: ["powershell"] };
  const policy: any = { source: "primary", canonicalCwd: owned.root, allowMutation: true, sharedParentScope: true,
    parentExecution: { profile: { mode: "sandbox-write" } } };
  assertSubagentBatchPreflight([agent], ["shell"], [policy], false);
  assert.equal(policy.allowMutation, true, "PowerShell is a writer capability even without file tools");
  assert.throws(() => assertSubagentBatchPreflight([agent], ["shell", "shell"], [policy, { ...policy }], true), /Parallel mutation/);
  assert.deepEqual(effectiveTools({ ...agent, tools: ["bash", "powershell"] }, true, "sandbox-write"), { tools: ["powershell"], allowBash: false });
  assert.deepEqual(effectiveTools(agent, false, "read-only"), { tools: [], allowBash: false });
});

test("live sandbox parent shares one MXC owner with real read-only children and drains concurrent calls", { skip: !liveSandbox, timeout: 240000 }, async t => {
  const f = await fixture(t, "trusted-host", false, undefined, "read-only");
  assert.ok(f.session.getAllTools().some(tool => tool.name === "subagent"));
  const task = { agent: "reader", task: "Read fixture", scope: "Owned files", deliverable: "Read receipt", stopCondition: "After read", cwd: f.cwd };
  const start = performance.now();
  const result = await f.run('console.log(await tools.read({path:"sample.txt"})); console.log(await tools.ls({}));', "reader", f.cwd,
    { agent: undefined, task: undefined, tasks: [task, task] });
  assert.equal((result as any)?.isError, false, JSON.stringify(result));
  const entries = await f.observations(), owner = (f.session as any)._workspaceSandbox;
  assert.equal(entries.filter(entry => entry.event === "start").length, 2);
  assert.ok(entries.filter(entry => entry.event === "profile").every(entry => entry.profile.mode === "read-only" && !entry.profile.writable));
  assert.ok(entries.filter(entry => entry.event === "result").every(entry => !entry.isError), JSON.stringify(entries));
  assert.equal(owner.diagnostics.starts, 1); assert.equal(owner.diagnostics.highWaterMark, 1); assert.ok(owner.diagnostics.queueHighWaterMark >= 1);
  assert.equal(owner.diagnostics.reservations, 0); assert.equal(await fs.readFile(join(f.cwd, "sample.txt"), "utf8"), "marker\n");
  t.diagnostic(JSON.stringify({ mode: "read-only", children: 2, mxcStarts: 1, elapsedMs: performance.now() - start, ...owner.diagnostics }));
});

test("live sandbox-write child uses literal additional cwd and writes directly through its parent MXC owner", { skip: !liveSandbox, timeout: 240000 }, async t => {
  const f = await fixture(t, "trusted-host", false, undefined, "sandbox-write"), owner = (f.session as any)._workspaceSandbox;
  const result = await f.run(`const r=await tools.read({path:"sample.txt"}); console.log(await tools.write({path:"sample.txt",content:"child published",snapshot:r.details.snapshot})); console.log(await tools.powershell({command:"(Get-Location).Path",cwd:${JSON.stringify(f.additional)}})); console.log(await tools.write({path:"target/local.txt",content:"host workspace"})); console.log(await tools.find({path:"target",pattern:"local"}));`, "writer", f.cwd);
  assert.equal((result as any)?.isError, false, JSON.stringify(result));
  const entries = await f.observations();
  assert.equal(entries.find(entry => entry.event === "profile").profile.mode, "sandbox-write");
  const tools = entries.filter(entry => entry.event === "result" && entry.name !== "codemode");
  assert.ok(tools.every(entry => !entry.isError), JSON.stringify(entries)); assert.equal(tools.length, 5, JSON.stringify(entries));
  assert.match(JSON.stringify(tools.find(entry => entry.name === "powershell").content), /Assets 中文 ' space/);
  assert.equal(await fs.readFile(join(f.cwd, "sample.txt"), "utf8"), "child published");
  assert.equal(await fs.readFile(join(f.cwd, "target", "local.txt"), "utf8"), "host workspace");
  assert.equal(owner.diagnostics.starts, 1); assert.equal(owner.diagnostics.reservations, 0);
  t.diagnostic(JSON.stringify({ mode: "sandbox-write", parentDirectWrite: true, literalAdditionalCwd: true, privateDirectories: false, ...owner.diagnostics }));
});

test("live parent pause cancels a real child command and queued MXC request before a fresh user restart", { skip: !liveSandbox, timeout: 240000 }, async t => {
  const f = await fixture(t, "trusted-host", false, undefined, "sandbox-write"), owner = (f.session as any)._workspaceSandbox;
  const backend = owner.backend, boundary = f.runtime.executionBoundary;
  // A task-owned workspace marker confirms the real command started.
  const command = `[IO.File]::WriteAllText((Join-Path $PWD "command-started.txt"),"started"); Start-Sleep 30`;
  const running = f.run(`await tools.read({path:"sample.txt"}); await tools.powershell({command:${JSON.stringify(command)}}); await tools.write({path:"after-pause.txt",content:"must not run"});`, "writer", f.cwd);
  const observedRun = Promise.allSettled([running]);
  let started = false;
  for (let i = 0; i < 600; i++) {
    if (backend.root) {
      try { started = await fs.readFile(join(f.cwd, "command-started.txt"), "utf8") === "started"; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    if (started) break; await delay(50);
  }
  assert.equal(started, true, "MXC command must actually start before cancellation");
  const scope = f.session.agent.createDelegatedToolDispatch("parent-queued", boundary.signal, () => {}, [...(f.session as any)._toolRegistry.values()]);
  const queued = Promise.allSettled([scope.callTool("read", { path: "sample.txt" })]);
  for (let i = 0; owner.diagnostics.queued === 0 && i < 100; i++) await delay(10);
  assert.equal(owner.diagnostics.queued, 1);
  const calls = owner.diagnostics.calls;
  await boundary.pauseForUser(); await observedRun; await queued; await scope.close();
  assert.equal(boundary.requiresUserInput, true); assert.equal(owner.diagnostics.calls, calls);
  assert.equal(owner.diagnostics.process.active, false); assert.equal(owner.diagnostics.ownedArtifacts, 0);
  assert.equal(owner.diagnostics.active, 0); assert.equal(owner.diagnostics.queued, 0); assert.equal(owner.diagnostics.reservations, 0);
  await assert.rejects(fs.stat(join(f.cwd, "after-pause.txt")), { code: "ENOENT" });
  const result = await f.run('console.log(await tools.read({path:"sample.txt"}));', "reader", f.cwd);
  assert.equal((result as any)?.isError, false, JSON.stringify(result)); assert.equal(owner.diagnostics.starts, 1);
  t.diagnostic(JSON.stringify({ mxcCommandStarted: true, pausedProcessReleased: true, queuedBackendCalls: 0, afterPauseWrites: 0, reusedPolicyOwner: true }));
});

test("live MXC grep excludes workspace auth.json and read-deny paths across read-only and sandbox-write modes", { skip: !liveSandbox, timeout: 240000 }, async t => {
  for (const mode of ["read-only", "sandbox-write"] as const) {
    const f = await fixture(t, "trusted-host", false, undefined, mode, [subagent], {
      rules: [
        { tool: "read", decision: "deny", path: "private.txt" },
        { tool: "read", decision: "deny", path: "secret" },
      ],
    }, "inside-agent");
    const owner = (f.session as any)._workspaceSandbox;
    await fs.mkdir(join(f.cwd, "inside-agent", "config"), { recursive: true });
    await fs.mkdir(join(f.cwd, "secret"), { recursive: true });
    await fs.writeFile(join(f.cwd, "inside-agent", "config", "auth.json"), "live-mxc-marker-AUTH-ONLY\n");
    await fs.writeFile(join(f.cwd, "inside-agent", "config", "ok.txt"), "live-mxc-marker-AUTH-SIBLING\n");
    await fs.writeFile(join(f.cwd, "private.txt"), "live-mxc-marker-PRIVATE-ONLY\n");
    await fs.writeFile(join(f.cwd, "secret", "deep.txt"), "live-mxc-marker-SECRET-DIR\n");
    await fs.writeFile(join(f.cwd, "public.txt"), "live-mxc-marker-PUBLIC\n");

    const script = `const modes = ["content", "files", "count"];
      for (const outputMode of modes) {
        const r = await callTool("grep", { path: ".", pattern: "live-mxc-marker", outputMode }, { allowFailure: true });
        if (r.isError) throw new Error("grep failed:" + outputMode + ":" + JSON.stringify(r));
        if (r.details?.search?.coverageComplete !== true) throw new Error("incomplete:" + outputMode + ":" + JSON.stringify(r.details));
      }
      const blocked = [
        ["grep-private", await callTool("grep", { path: "private.txt", pattern: "live-mxc-marker" }, { allowFailure: true }), "POLICY_BLOCKED"],
        ["grep-secret", await callTool("grep", { path: "secret", pattern: "live-mxc-marker" }, { allowFailure: true }), "POLICY_BLOCKED"],
        ["read-private", await callTool("read", { path: "private.txt" }, { allowFailure: true }), "POLICY_BLOCKED"],
        ["grep-auth", await callTool("grep", { path: "inside-agent/config/auth.json", pattern: "live-mxc-marker" }, { allowFailure: true }), "authentication storage"],
        ["read-auth", await callTool("read", { path: "inside-agent/config/auth.json" }, { allowFailure: true }), "authentication storage"],
      ];
      for (const [label, r, expected] of blocked) {
        if (!r.isError || !JSON.stringify(r.content).includes(expected)) throw new Error(label + ":" + JSON.stringify(r));
      }
      console.log("LIVE_MXC_EXCLUSION_OK");`;
    const result = await f.run(script, "reader", f.cwd);
    assert.equal((result as any)?.isError, false, `${mode}: ${JSON.stringify(result)}`);
    const obs = await f.observations();
    const codemode = obs.find(entry => entry.event === "result" && entry.name === "codemode");
    assert.match(JSON.stringify(codemode?.content), /LIVE_MXC_EXCLUSION_OK/, `${mode}: ${JSON.stringify(codemode)}`);
    const grepResults = obs.filter(entry => entry.event === "result" && entry.name === "grep").slice(0, 3);
    assert.equal(grepResults.length, 3, mode);
    const outputModes = ["content", "files", "count"] as const;
    for (let index = 0; index < outputModes.length; index++) {
      const outputMode = outputModes[index]!;
      const entry = grepResults[index]!;
      assert.equal(entry.isError, false, `${mode}/${outputMode}: ${JSON.stringify(entry)}`);
      const text = (entry.content as Array<{ text?: string }>).map(part => part.text ?? "").join("\n");
      assert.doesNotMatch(text, /AUTH-ONLY|PRIVATE-ONLY|SECRET-DIR/, `${mode}/${outputMode}: ${text}`);
      const keptLines: Array<{ normPath: string; line: string }> = [];
      for (const rawLine of text.split("\n")) {
        if (!rawLine) continue;
        const colon = rawLine.indexOf(":");
        const recordPath = outputMode === "files" || colon < 0 ? rawLine : rawLine.slice(0, colon);
        const normPath = recordPath.replaceAll("\\", "/");
        if (normPath === "child-request.json" || normPath === "child-observation.jsonl"
          || normPath === "request.json" || normPath.endsWith("/request.json")) continue;
        const lower = normPath.toLowerCase();
        assert.notEqual(lower, "inside-agent/config/auth.json", `${mode}/${outputMode}: ${rawLine}`);
        assert.notEqual(lower, "private.txt", `${mode}/${outputMode}: ${rawLine}`);
        assert.equal(lower.startsWith("secret/"), false, `${mode}/${outputMode}: ${rawLine}`);
        keptLines.push({ normPath, line: rawLine });
      }
      const okLine = keptLines.find(item => item.normPath === "inside-agent/config/ok.txt");
      const publicLine = keptLines.find(item => item.normPath === "public.txt");
      assert.ok(okLine, `${mode}/${outputMode} missing ok.txt: ${text}`);
      assert.ok(publicLine, `${mode}/${outputMode} missing public.txt: ${text}`);
      if (outputMode === "count") {
        assert.ok(okLine.line.endsWith(":1"), `${mode}/${outputMode}: ${okLine.line}`);
        assert.ok(publicLine.line.endsWith(":1"), `${mode}/${outputMode}: ${publicLine.line}`);
      } else if (outputMode === "content") {
        assert.match(okLine.line, /AUTH-SIBLING/, `${mode}/${outputMode}: ${okLine.line}`);
        assert.match(publicLine.line, /PUBLIC/, `${mode}/${outputMode}: ${publicLine.line}`);
      }
    }
    assert.equal(owner.diagnostics.starts, 1, mode);
    assert.equal(owner.diagnostics.reservations, 0, mode);
    t.diagnostic(JSON.stringify({ mode, liveMxcExclusions: "pass", ...owner.diagnostics }));
  }
});

function assertDiscoveryCalls(entries: any[], scope: { workspace: string; directories?: string[] }) {
  const calls = entries.filter(entry => entry.event === "result" && entry.name !== "codemode");
  assert.deepEqual(calls.map(entry => entry.name), ["read", "ls", "find", "grep"], JSON.stringify(entries));
  for (const call of calls) {
    const missing = call.name === "grep" ? !getToolPath("rg", scope) : call.name === "find" && !getToolPath("fd", scope);
    assert.equal(call.isError, missing, JSON.stringify(call));
    assert.match(JSON.stringify(call.content), missing ? /is not installed outside the authorized workspaces/ : call.name === "read" ? /marker/ : /sample\.txt/);
  }
}

test("hosted child discovery succeeds bidirectionally between primary and additional workspaces without prompts", { timeout: 60000 }, async t => {
  const f = await fixture(t, "trusted-host", false, undefined, "host-restricted", [subagent], {});
  const scope = { workspace: f.cwd, directories: [f.additional] };
  t.diagnostic(JSON.stringify({ find: !!getToolPath("fd", scope), grep: !!getToolPath("rg", scope) }));
  for (const [cwd, target] of [[f.cwd, f.additional], [f.additional, f.cwd]]) {
    const result = await f.run(`const path = ${JSON.stringify(target)};
      await tools.read({path:${JSON.stringify(join(target, "sample.txt"))}});
      await tools.ls({path});
      await callTool("find",{path,pattern:"sample.txt"},{allowFailure:true});
      await callTool("grep",{path,pattern:"marker"},{allowFailure:true});`, "reader", cwd, { readOnly: true });
    assert.equal(result?.isError, false, JSON.stringify(result));
    assertDiscoveryCalls(await f.observations(cwd), scope);
  }
  assert.equal(f.dialogs, 0);
});

test("hosted host-write treats unregistered external read/ls/find/grep consistently without prompts", { timeout: 60000 }, async t => {
  const f = await fixture(t, "trusted-host", false, undefined, "host-write", [subagent], {});
  const external = join(f.root, "external-dir");
  await fs.mkdir(external);
  await fs.writeFile(join(external, "sample.txt"), "external marker\n");
  const result = await f.run(`const path = ${JSON.stringify(external)};
    await tools.read({path:${JSON.stringify(join(external, "sample.txt"))}});
    await tools.ls({path});
    await callTool("find",{path,pattern:"sample.txt"},{allowFailure:true});
    await callTool("grep",{path,pattern:"marker"},{allowFailure:true});`, "reader", f.cwd, { readOnly: true });
  assert.equal(result?.isError, false, JSON.stringify(result));
  assertDiscoveryCalls(await f.observations(), { workspace: f.cwd });
  assert.equal(f.dialogs, 0);
});

test("hosted host-restricted prompts for unregistered external ls/read and aborts under approval: never", { timeout: 60000 }, async t => {
  const interactive = await fixture(t, "trusted-host", true, undefined, "host-restricted", [subagent], {});
  const external = join(interactive.root, "external-restricted");
  await fs.mkdir(external);
  await fs.writeFile(join(external, "sample.txt"), "restricted marker\n");
  const allowed = await interactive.run(`await tools.ls({path:${JSON.stringify(external)}});
    await tools.read({path:${JSON.stringify(join(external, "sample.txt"))}});`, "reader", interactive.cwd, { readOnly: true });
  assert.equal(allowed?.isError, false, JSON.stringify(allowed));
  const calls = (await interactive.observations()).filter(entry => entry.event === "result" && entry.name !== "codemode");
  assert.deepEqual(calls.map(entry => [entry.name, entry.isError]), [["ls", false], ["read", false]], JSON.stringify(calls));
  assert.equal(interactive.dialogs, 2);

  const never = await fixture(t, "trusted-host", true, undefined, "host-restricted", [subagent], { approval: "never" });
  const externalNever = join(never.root, "external-never");
  await fs.mkdir(externalNever);
  const aborted = await never.run(`await tools.ls({path:${JSON.stringify(externalNever)}});`, "reader", never.cwd, { readOnly: true });
  assert.match(JSON.stringify(aborted), /APPROVAL_REQUIRED/);
  assert.equal(never.dialogs, 0);
});

test("hosted ls/find/grep do not reject large trees or dirs with .env, .pem, broken or cross-root symlinks", { timeout: 90000 }, async t => {
  const f = await fixture(t, "trusted-host", false, undefined, "host-write", [subagent], {});
  const large = join(f.cwd, "large-tree");
  const messy = join(f.cwd, "messy-tree");
  const broken = join(f.cwd, "broken-tree");
  const outside = join(f.root, "cross-target");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await fs.mkdir(large);
  await fs.mkdir(messy);
  await fs.mkdir(broken);
  await fs.mkdir(outside);
  try {
    for (let i = 0; i < 64; i++) {
      const parent = join(large, `d${i}`);
      mkdirSync(parent);
      for (let j = 0; j < 65; j++) mkdirSync(join(parent, `s${j}`));
    }
    await fs.writeFile(join(large, "sample.txt"), "large marker\n");
    await fs.writeFile(join(messy, "sample.txt"), "messy marker\n");
    await fs.writeFile(join(messy, ".env"), "SYNTHETIC_FIXTURE=1\n");
    await fs.writeFile(join(messy, "cert.pem"), "SYNTHETIC PEM FIXTURE\n");
    await fs.symlink(outside, join(messy, "cross-link"), linkType);
    await fs.writeFile(join(broken, "sample.txt"), "broken marker\n");
    await fs.symlink(join(f.root, "absent-target"), join(broken, "broken-link"), linkType);
    const result = await f.run(`for (const path of [${JSON.stringify(large)}, ${JSON.stringify(messy)}, ${JSON.stringify(broken)}]) {
      console.log(await tools.ls({path}));
      console.log(await callTool("find",{path,pattern:"sample.txt"},{allowFailure:true}));
      console.log(await callTool("grep",{path,pattern:"marker"},{allowFailure:true}));
    }`, "reader", f.cwd, { readOnly: true });
    assert.equal(result?.isError, false, JSON.stringify(result));
    const entries = await f.observations();
    const raw = JSON.stringify(entries);
    assert.doesNotMatch(raw, /Subagent guard|exceeds 4096|too large|environment files are hidden|private key material/);
    const calls = entries.filter(entry => entry.event === "result" && entry.name !== "codemode");
    assert.equal(calls.length, 9, JSON.stringify(calls));
    const scope = { workspace: f.cwd };
    const hasRg = !!getToolPath("rg", scope), hasFd = !!getToolPath("fd", scope);
    for (const call of calls.slice(0, 6)) {
      const missing = call.name === "grep" ? !hasRg : call.name === "find" && !hasFd;
      assert.equal(call.isError, missing, JSON.stringify(call));
    }
    // broken-tree: ls succeeds; rg/fd reach the parent tool without Subagent guard
    // (on Windows, ripgrep itself exits 2 on a dangling junction for main and subagents alike).
    const [brokenLs, brokenFind, brokenGrep] = calls.slice(6);
    assert.equal(brokenLs.isError, false, JSON.stringify(brokenLs));
    if (hasFd && brokenFind.isError) assert.doesNotMatch(JSON.stringify(brokenFind.content), /Subagent guard/);
    if (hasRg && brokenGrep.isError) assert.match(JSON.stringify(brokenGrep.content), /broken-link/);
  } finally {
    await fs.rm(broken, { recursive: true, force: true });
    await fs.rm(messy, { recursive: true, force: true });
    await fs.rm(large, { recursive: true, force: true });
  }
});

test("hosted parent relay blocks exact auth.json and ancestor copy/move/delete while excluding auth.json from ancestor grep", { timeout: 60000 }, async t => {
  const f = await fixture(t, "trusted-host", true, undefined, "host-write");
  const configDir = join(agentDir, "config");
  const configOther = join(agentDir, "config-other");
  const authPath = join(configDir, "auth.json");
  const unrelated = join(configDir, "unrelated-note.txt");
  const visibleSibling = join(configDir, "grep-visible.txt");
  const copiedIntoAgent = join(agentDir, "copied.txt");
  const configLink = join(f.cwd, "config-link");
  const fileLink = join(f.cwd, "auth-file-link.json");
  const copied = join(f.cwd, "copied-auth.json");
  const copiedDir = join(f.cwd, "copied-config-dir");
  const copiedBatchDir = join(f.cwd, "copied-batch-config-dir");
  const sentinel = JSON.stringify({ synthetic: "fixture-auth-sentinel" });
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await fs.mkdir(configOther, { recursive: true });
  await fs.writeFile(join(configOther, "note.txt"), "sibling-marker\n");
  await fs.writeFile(visibleSibling, "fixture-auth-visible-sibling\n");
  await fs.writeFile(authPath, sentinel);
  await fs.symlink(configDir, configLink, linkType);
  let hasFileLink = false;
  try {
    await fs.symlink(authPath, fileLink, "file");
    hasFileLink = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "ENOTSUP") throw error;
  }
  try {
    const checks = [
      `["read", await callTool("read",{path:${JSON.stringify(authPath)}},{allowFailure:true})]`,
      `["write", await callTool("write",{path:${JSON.stringify(authPath)},content:"x"},{allowFailure:true})]`,
      `["batch", await callTool("file_batch",{operations:[{operation:"write",path:${JSON.stringify(authPath)},mode:"overwrite",content:"x"}]},{allowFailure:true})]`,
      `["copy-src", await callTool("copy",{path:${JSON.stringify(authPath)},destination:${JSON.stringify(copied)}},{allowFailure:true})]`,
      `["copy-dir", await callTool("copy",{path:${JSON.stringify(configDir)},destination:${JSON.stringify(copiedDir)}},{allowFailure:true})]`,
      `["copy-link", await callTool("copy",{path:${JSON.stringify(configLink)},destination:${JSON.stringify(copiedDir)}},{allowFailure:true})]`,
      `["batch-copy-dir", await callTool("file_batch",{operations:[{operation:"copy",path:${JSON.stringify(configDir)},destination:${JSON.stringify(copiedBatchDir)}}]},{allowFailure:true})]`,
      `["copy-dst", await callTool("copy",{path:"sample.txt",destination:${JSON.stringify(authPath)},overwrite:true},{allowFailure:true})]`,
      `["dir-link", await callTool("read",{path:${JSON.stringify(join(configLink, "auth.json"))}},{allowFailure:true})]`,
      ...(hasFileLink ? [`["file-link", await callTool("read",{path:${JSON.stringify(fileLink)}},{allowFailure:true})]`] : []),
    ];
    const result = await f.run(`const checks = [${checks.join(",")}];
      for (const [label, res] of checks) {
        if (!res.isError || !JSON.stringify(res.content).includes("authentication storage")) throw new Error(label + ":" + JSON.stringify(res));
      }
      await tools.write({path:${JSON.stringify(unrelated)},content:"ok"});
      await tools.read({path:${JSON.stringify(unrelated)}});
      await tools.edit({path:${JSON.stringify(unrelated)},edits:[{oldText:"ok",newText:"edited"}]});
      await tools.copy({path:"sample.txt",destination:${JSON.stringify(copiedIntoAgent)},overwrite:true});
      console.log("AUTH_GUARD_OK");`, "writer");
    assert.equal(result?.isError, false, JSON.stringify(result));
    const receipt = (await f.observations()).find(entry => entry.event === "result" && entry.name === "codemode");
    assert.match(JSON.stringify(receipt?.content), /AUTH_GUARD_OK/);
    assert.equal(await fs.readFile(authPath, "utf8"), sentinel);
    assert.equal(await fs.readFile(unrelated, "utf8"), "edited");
    assert.equal(await fs.readFile(copiedIntoAgent, "utf8"), "marker\n");
    await assert.rejects(fs.stat(copied), { code: "ENOENT" });
    await assert.rejects(fs.stat(copiedDir), { code: "ENOENT" });
    await assert.rejects(fs.stat(copiedBatchDir), { code: "ENOENT" });

    const hasRg = !!getToolPath("rg", { workspace: f.cwd });
    const exactBlockedGrep = [
      `["grep-auth", await callTool("grep",{path:${JSON.stringify(authPath)},pattern:"fixture-auth"},{allowFailure:true})]`,
      `["grep-link-file", await callTool("grep",{path:${JSON.stringify(join(configLink, "auth.json"))},pattern:"fixture-auth"},{allowFailure:true})]`,
      ...(hasFileLink ? [`["grep-file-link", await callTool("grep",{path:${JSON.stringify(fileLink)},pattern:"fixture-auth"},{allowFailure:true})]`] : []),
    ];
    const readResult = await f.run(`const blocked = [${exactBlockedGrep.join(",")}];
      for (const [label, res] of blocked) {
        if (!res.isError || !JSON.stringify(res.content).includes("authentication storage")) throw new Error(label + ":" + JSON.stringify(res));
      }
      const ancestor = [
        ["grep-config", await callTool("grep",{path:${JSON.stringify(configDir)},pattern:"fixture-auth"},{allowFailure:true})],
        ["grep-agent", await callTool("grep",{path:${JSON.stringify(agentDir)},pattern:"fixture-auth"},{allowFailure:true})],
        ["grep-link", await callTool("grep",{path:${JSON.stringify(configLink)},pattern:"fixture-auth"},{allowFailure:true})],
      ];
      const globbed = await callTool("grep",{path:${JSON.stringify(configDir)},pattern:"fixture-auth",glob:"auth.json",context:2},{allowFailure:true});
      const listed = await tools.ls({path:${JSON.stringify(configDir)}});
      const sibling = await callTool("grep",{path:${JSON.stringify(configOther)},pattern:"sibling-marker"},{allowFailure:true});
      console.log(JSON.stringify({ ancestor: ancestor.map(([label, r]) => [label, !!r.isError, JSON.stringify(r.content)]), globbedErr: !!globbed.isError, globbedText: JSON.stringify(globbed.content), listed: !!listed, siblingErr: !!sibling.isError, siblingText: JSON.stringify(sibling.content) }));`, "reader", f.cwd, { readOnly: true });
    assert.equal(readResult?.isError, false, JSON.stringify(readResult));
    const readObs = await f.observations();
    assert.doesNotMatch(JSON.stringify(readObs), /fixture-auth-sentinel/);
    const grepCalls = readObs.filter(entry => entry.event === "result" && entry.name === "grep").slice(exactBlockedGrep.length);
    const [grepConfig, grepAgent, grepLink, grepGlob, siblingCall] = grepCalls;
    for (const [label, call] of [["grep-config", grepConfig], ["grep-agent", grepAgent], ["grep-link", grepLink]] as const) {
      assert.equal(call?.isError, !hasRg, `${label}: ${JSON.stringify(call)}`);
      assert.match(JSON.stringify(call?.content), hasRg ? /fixture-auth-visible-sibling/ : /is not installed outside the authorized workspaces/, label);
      assert.doesNotMatch(JSON.stringify(call?.content), /fixture-auth-sentinel/, label);
    }
    assert.equal(grepGlob?.isError, !hasRg, JSON.stringify(grepGlob));
    assert.doesNotMatch(JSON.stringify(grepGlob?.content), /fixture-auth-sentinel/);
    assert.equal(siblingCall?.isError, !hasRg, JSON.stringify(siblingCall));
    assert.match(JSON.stringify(siblingCall?.content), hasRg ? /sibling-marker/ : /is not installed outside the authorized workspaces/);
    assert.equal(f.dialogs, 0);
  } finally {
    await fs.rm(fileLink, { force: true });
    await fs.rm(configLink, { recursive: true, force: true });
    await fs.rm(authPath, { force: true });
    await fs.rm(visibleSibling, { force: true });
    await fs.rm(unrelated, { force: true });
    await fs.rm(copiedIntoAgent, { force: true });
    await fs.rm(copiedDir, { recursive: true, force: true });
    await fs.rm(copiedBatchDir, { recursive: true, force: true });
    await fs.rm(configOther, { recursive: true, force: true });
  }
});

test("hosted workspace-local agentDir allows root grep (absent or present auth.json) while blocking ancestor mutations", { timeout: 60000 }, async t => {
  const f = await fixture(t, "trusted-host", true, undefined, "host-write", [subagent], { rules: [{ tool: "*", decision: "allow" }] }, "inside-agent");
  const insideConfig = join(f.cwd, "inside-agent", "config");
  const insideAuth = join(insideConfig, "auth.json");
  const hasRg = !!getToolPath("rg", { workspace: f.cwd });
  await fs.writeFile(join(f.cwd, "normal.txt"), "workspace-grep-marker-normal\n");
  await assert.rejects(fs.stat(insideAuth), { code: "ENOENT" });

  const absentRes = await f.run(`console.log(await callTool("grep",{path:${JSON.stringify(f.cwd)},pattern:"workspace-grep-marker"},{allowFailure:true}));`, "reader", f.cwd, { readOnly: true });
  assert.equal(absentRes?.isError, false, JSON.stringify(absentRes));
  const absentGrep = (await f.observations()).filter(entry => entry.event === "result" && entry.name === "grep").at(-1);
  assert.equal(absentGrep?.isError, !hasRg, JSON.stringify(absentGrep));
  assert.match(JSON.stringify(absentGrep?.content), hasRg ? /workspace-grep-marker-normal/ : /is not installed outside the authorized workspaces/);

  await fs.mkdir(insideConfig, { recursive: true });
  await fs.writeFile(insideAuth, "workspace-grep-marker-secret\n");
  await fs.writeFile(join(insideConfig, "note.txt"), "workspace-grep-marker-sibling\n");
  const presentRes = await f.run(`console.log(await callTool("grep",{path:${JSON.stringify(f.cwd)},pattern:"workspace-grep-marker"},{allowFailure:true}));`, "reader", f.cwd, { readOnly: true });
  assert.equal(presentRes?.isError, false, JSON.stringify(presentRes));
  const presentGrep = (await f.observations()).filter(entry => entry.event === "result" && entry.name === "grep").at(-1);
  assert.equal(presentGrep?.isError, !hasRg, JSON.stringify(presentGrep));
  if (hasRg) {
    const text = JSON.stringify(presentGrep?.content);
    assert.match(text, /workspace-grep-marker-normal/);
    assert.match(text, /workspace-grep-marker-sibling/);
    assert.doesNotMatch(text, /workspace-grep-marker-secret/);
  }

  const outCopy = join(f.cwd, "out-copy");
  const outMove = join(f.cwd, "out-move");
  const mutRes = await f.run(`const checks = [
    ["copy", await callTool("copy",{path:${JSON.stringify(insideConfig)},destination:${JSON.stringify(outCopy)}},{allowFailure:true})],
    ["move", await callTool("move",{path:${JSON.stringify(insideConfig)},destination:${JSON.stringify(outMove)}},{allowFailure:true})],
    ["delete", await callTool("delete",{path:${JSON.stringify(insideConfig)},recursive:true},{allowFailure:true})],
  ];
  for (const [label, res] of checks) {
    if (!res.isError || !JSON.stringify(res.content).includes("authentication storage")) throw new Error(label + ":" + JSON.stringify(res));
  }
  console.log("INSIDE_MUTATIONS_BLOCKED");`, "writer");
  assert.equal(mutRes?.isError, false, JSON.stringify(mutRes));
  assert.equal(await fs.readFile(insideAuth, "utf8"), "workspace-grep-marker-secret\n");
  await assert.rejects(fs.stat(outCopy), { code: "ENOENT" });
  await assert.rejects(fs.stat(outMove), { code: "ENOENT" });
});

test("hosted host-auto runs workspace reads directly, routes external reads to Auto review, and keeps explicit read ask with user", { timeout: 60000 }, async t => {
  const f = await fixture(t, "trusted-host", true, undefined, "host-auto", [subagent], { rules: [{ tool: "read", decision: "ask", path: "asked.txt" }] });
  const answers = ["APPROVE: inspect external fixture", "DENY: block second external fixture"];
  const reviews: string[] = [];
  f.runtime.withSupplementalSummary = (async (_signal: AbortSignal, run: (stream: any) => Promise<unknown>) => run(async (_model: unknown, context: any) => {
    reviews.push(context.messages[0].content);
    const text = answers.shift() ?? "DENY: unexpected review";
    return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text }] }) };
  })) as any;
  const external = join(f.root, "ext-auto");
  const extOne = join(external, "one.txt");
  const extTwo = join(external, "two.txt");
  await fs.mkdir(external);
  await fs.writeFile(extOne, "external-one\n");
  await fs.writeFile(extTwo, "external-two\n");
  await fs.writeFile(join(f.cwd, "asked.txt"), "asked-content\n");

  const inside = await f.run('console.log(await tools.read({path:"sample.txt"}));', "reader", f.cwd, { readOnly: true });
  assert.equal(inside?.isError, false, JSON.stringify(inside));
  assert.equal(reviews.length, 0);
  assert.equal(f.dialogs, 0);

  const reviewed = await f.run(`const r1 = await callTool("read",{path:${JSON.stringify(extOne)}},{allowFailure:true});
    const r2 = await callTool("read",{path:${JSON.stringify(extTwo)}},{allowFailure:true});
    const r3 = await callTool("read",{path:"asked.txt"},{allowFailure:true});
    console.log(JSON.stringify({ r1: [!r1.isError, JSON.stringify(r1.content)], r2: [!r2.isError, JSON.stringify(r2.content)], r3: [!r3.isError, JSON.stringify(r3.content)] }));`, "reader", f.cwd, { readOnly: true });
  assert.equal(reviewed?.isError, false, JSON.stringify(reviewed));
  const reads = (await f.observations()).filter(entry => entry.event === "result" && entry.name === "read").slice(-3);
  assert.equal(reads[0]?.isError, false, JSON.stringify(reads[0]));
  assert.match(JSON.stringify(reads[0]?.content), /external-one/);
  assert.equal(reads[1]?.isError, true, JSON.stringify(reads[1]));
  assert.match(JSON.stringify(reads[1]?.content), /AUTO_REVIEW_DENIED/);
  assert.equal(reads[2]?.isError, false, JSON.stringify(reads[2]));
  assert.match(JSON.stringify(reads[2]?.content), /asked-content/);
  assert.equal(reviews.length, 2, "only the two external reads should hit Auto review");
  assert.equal(f.dialogs, 1, "explicit read ask must stay with the user");
});

test("hosted read deny rule excludes strict descendants during ancestor grep and blocks exact grep, ast_search, read and copy source while allowing ls and find", { timeout: 60000 }, async t => {
  const inspectorPath = join(agentDir, "agents", "inspector.md");
  await fs.writeFile(inspectorPath, "---\nname: inspector\ndescription: Owned inspector\ntools: read,grep,ast_search,ls,find,copy\n---\nInspect fixture.");
  try {
    const f = await fixture(t, "trusted-host", false, undefined, "host-write", [subagent], {
      rules: [
        { tool: "read", decision: "deny", path: "secret" },
        { tool: "read", decision: "deny", path: "private.txt" },
      ],
    }, "inside-agent");
    await fs.mkdir(join(f.cwd, "secret"));
    await fs.mkdir(join(f.cwd, "inside-agent", "config"), { recursive: true });
    await fs.writeFile(join(f.cwd, "secret", "data.ts"), 'export const token = "read-deny-marker-HIDDEN";\n');
    await fs.writeFile(join(f.cwd, "visible.ts"), 'export const ok = "read-deny-marker-VISIBLE";\n');
    await fs.writeFile(join(f.cwd, "inside-agent", "config", "auth.json"), "read-deny-marker-AUTH\n");
    await fs.writeFile(join(f.cwd, "inside-agent", "config", "ok.txt"), "read-deny-marker-SIBLING\n");
    await assert.rejects(fs.stat(join(f.cwd, "private.txt")), { code: "ENOENT" });
    const hasFd = !!getToolPath("fd", { workspace: f.cwd });
    const hasRg = !!getToolPath("rg", { workspace: f.cwd });
    const res = await f.run(`const denied = [
      ["read", await callTool("read",{path:"secret/data.ts"},{allowFailure:true})],
      ["grep-dir", await callTool("grep",{path:"secret",pattern:"read-deny-marker"},{allowFailure:true})],
      ["ast", await callTool("ast_search",{path:"secret/data.ts",pattern:"const $K = $V"},{allowFailure:true})],
      ["copy", await callTool("copy",{path:"secret/data.ts",destination:"copied-secret.ts"},{allowFailure:true})],
    ];
    for (const [label, r] of denied) {
      if (!r.isError || !JSON.stringify(r.content).includes("POLICY_BLOCKED")) throw new Error(label + ":" + JSON.stringify(r));
    }
    const grepRoot = await callTool("grep",{pattern:"read-deny-marker"},{allowFailure:true});
    const grepGlob = await callTool("grep",{path:".",pattern:"read-deny-marker",glob:"*.ts"},{allowFailure:true});
    const listed = await tools.ls({path:"secret"});
    const found = await callTool("find",{path:"secret",pattern:"data.ts"},{allowFailure:true});
    console.log(JSON.stringify({ listed: !!listed, grepRootErr: !!grepRoot.isError, grepGlobErr: !!grepGlob.isError, foundErr: !!found.isError }));`, "inspector");
    assert.equal(res?.isError, false, JSON.stringify(res));
    const obs = await f.observations();
    assert.doesNotMatch(JSON.stringify(obs), /read-deny-marker-HIDDEN|read-deny-marker-AUTH/);
    const grepCalls = obs.filter(entry => entry.event === "result" && entry.name === "grep");
    const grepRoot = grepCalls.at(-2);
    const grepGlob = grepCalls.at(-1);
    assert.equal(grepRoot?.isError, !hasRg, JSON.stringify(grepRoot));
    assert.equal(grepGlob?.isError, !hasRg, JSON.stringify(grepGlob));
    if (hasRg) {
      const rootText = JSON.stringify(grepRoot?.content);
      assert.match(rootText, /read-deny-marker-VISIBLE/);
      assert.match(rootText, /read-deny-marker-SIBLING/);
      assert.doesNotMatch(rootText, /read-deny-marker-HIDDEN|read-deny-marker-AUTH/);
      const globText = JSON.stringify(grepGlob?.content);
      assert.match(globText, /read-deny-marker-VISIBLE/);
      assert.doesNotMatch(globText, /read-deny-marker-HIDDEN/);
    }
    const findCall = obs.filter(entry => entry.event === "result" && entry.name === "find").at(-1);
    assert.equal(findCall?.isError, !hasFd, JSON.stringify(findCall));
    assert.doesNotMatch(JSON.stringify(findCall?.content), /POLICY_BLOCKED/);
    await assert.rejects(fs.stat(join(f.cwd, "copied-secret.ts")), { code: "ENOENT" });

    // Also verify existing private.txt is excluded alongside auth.json in one grep.
    await fs.writeFile(join(f.cwd, "private.txt"), "read-deny-marker-PRIVATE\n");
    const res2 = await f.run(`console.log(await callTool("grep",{path:".",pattern:"read-deny-marker"},{allowFailure:true}));`, "inspector");
    assert.equal(res2?.isError, false, JSON.stringify(res2));
    const obs2 = await f.observations();
    const grepCombined = obs2.filter(entry => entry.event === "result" && entry.name === "grep").at(-1);
    assert.equal(grepCombined?.isError, !hasRg, JSON.stringify(grepCombined));
    if (hasRg) {
      const text2 = JSON.stringify(grepCombined?.content);
      assert.match(text2, /read-deny-marker-VISIBLE/);
      assert.match(text2, /read-deny-marker-SIBLING/);
      assert.doesNotMatch(text2, /read-deny-marker-HIDDEN|read-deny-marker-AUTH|read-deny-marker-PRIVATE/);
    }
  } finally {
    await fs.rm(inspectorPath, { force: true });
  }
});

test("mid-run executionBoundary generation transition revokes an active hosted subagent and stops subsequent calls", { timeout: 60000 }, async t => {
  const f = await fixture(t, "trusted-host", true, undefined, "host-write");
  await fs.writeFile(join(f.cwd, "gate.txt"), "gate\n");
  const boundary = f.runtime.executionBoundary;
  const origBefore = f.session.agent.beforeToolCall;
  let enteredGate!: () => void;
  let releaseGate!: () => void;
  const gateReached = new Promise<void>(r => { enteredGate = r; });
  const gateDone = new Promise<void>(r => { releaseGate = r; });
  f.session.agent.beforeToolCall = async (context, signal) => {
    const args = context.toolCall.arguments as Record<string, unknown> | undefined;
    if (context.toolCall.name === "read" && typeof args?.path === "string" && args.path.endsWith("gate.txt")) {
      const stop = () => releaseGate();
      signal?.addEventListener("abort", stop, { once: true });
      boundary.signal.addEventListener("abort", stop, { once: true });
      enteredGate();
      await gateDone;
      signal?.removeEventListener("abort", stop);
      boundary.signal.removeEventListener("abort", stop);
    }
    return origBefore ? origBefore(context, signal) : undefined;
  };
  const genBefore = boundary.generation;
  const running = Promise.allSettled([f.run('await tools.write({path:"step1.txt",content:"ok"}); await callTool("read",{path:"gate.txt"},{allowFailure:true}); await tools.write({path:"step2.txt",content:"must-not-run"});', "writer")]);
  try {
    await gateReached;
    assert.equal(await fs.readFile(join(f.cwd, "step1.txt"), "utf8"), "ok");
    await boundary.transition(() => undefined);
    await running;
  } finally {
    releaseGate();
    f.session.agent.beforeToolCall = origBefore;
  }
  assert.equal(boundary.generation, genBefore + 1);
  await assert.rejects(fs.stat(join(f.cwd, "step2.txt")), { code: "ENOENT" });
  const after = await f.run('console.log(await tools.read({path:"sample.txt"}));', "reader", f.cwd, { readOnly: true });
  assert.equal(after?.isError, false, JSON.stringify(after));
});

test("hosted bash inherits parent policy without bashRiskReason, honors deny rules and rejects background: true", { timeout: 60000 }, async t => {
  const f = await fixture(t, "trusted-host", true, undefined, "host-write");
  const ok = await f.run(`console.log(await tools.bash({command:"env >/dev/null && printf 'env-ok\\\\n'"}));
    console.log(await tools.bash({command:"printf 'dotenv-ok\\\\n' # .env"}));`, "writer");
  assert.equal(ok?.isError, false, JSON.stringify(ok));
  const okObs = await f.observations();
  assert.doesNotMatch(JSON.stringify(okObs), /Subagent guard/);
  const bashCalls = okObs.filter(entry => entry.event === "result" && entry.name === "bash");
  assert.equal(bashCalls.length, 2, JSON.stringify(bashCalls));
  assert.equal(bashCalls.every(call => call.isError === false), true, JSON.stringify(bashCalls));
  assert.match(JSON.stringify(bashCalls[0].content), /env-ok/);
  assert.match(JSON.stringify(bashCalls[1].content), /dotenv-ok/);

  const denied = await fixture(t, "trusted-host", true, undefined, "host-write", [subagent], { rules: [{ tool: "bash", decision: "deny" }] });
  const denyRun = await denied.run(`console.log(await callTool("bash",{command:"printf 'nope\\\\n'"},{allowFailure:true}));`, "writer");
  assert.equal(denyRun?.isError, false, JSON.stringify(denyRun));
  const denyCall = (await denied.observations()).find(entry => entry.event === "result" && entry.name === "bash");
  assert.equal(denyCall?.isError, true, JSON.stringify(denyCall));
  assert.match(JSON.stringify(denyCall?.content), /POLICY_BLOCKED/);

  const bg = await fixture(t, "trusted-host", true, undefined, "host-write");
  const bgRun = await bg.run(`text(await callTool("bash",{command:"echo stale > stale.txt",cwd:".",background:true},{allowFailure:true}));
    text((await tools.read({path:"sample.txt"})).content);`, "writer");
  assert.equal(bgRun?.isError, false, JSON.stringify(bgRun));
  const results = (await bg.observations()).filter(entry => entry.event === "result");
  const rejected = results.find(entry => entry.name === "bash");
  assert.equal(rejected?.isError, true, JSON.stringify(results));
  assert.match(JSON.stringify(rejected.content), /foreground execution/);
  assert.equal(results.find(entry => entry.name === "read")?.isError, false);
  await assert.rejects(fs.stat(join(bg.cwd, "stale.txt")), { code: "ENOENT" });
});

test("child-guard fails closed into standalone checks unless SP_SUBAGENT_PARENT_EXECUTION=1 and hasParentExecution are both true", async () => {
  const root = await fs.realpath(await fs.mkdtemp(join(owned.root, "guard-fail-closed-")));
  const workspace = join(root, "ws"), outside = join(root, "outside");
  await fs.mkdir(workspace); await fs.mkdir(outside);
  const envKeys = ["SP_SUBAGENT_PARENT_EXECUTION", "SP_SUBAGENT_WORKSPACE", "SP_SUBAGENT_ALLOW_BASH"] as const;
  const saved = envKeys.map(key => process.env[key]);
  const cases = [
    { env: "1", files: "none" as const, hosted: false },
    { env: "1", files: "no-parent" as const, hosted: false },
    { env: "0", files: "with-parent" as const, hosted: false },
    { env: "1", files: "with-parent" as const, hosted: true },
  ];
  try {
    process.env.SP_SUBAGENT_WORKSPACE = workspace;
    process.env.SP_SUBAGENT_ALLOW_BASH = "1";
    for (const entry of cases) {
      process.env.SP_SUBAGENT_PARENT_EXECUTION = entry.env;
      const events = createEventBus();
      const runtime = entry.files === "none" ? undefined : createExtensionRuntime();
      if (runtime && entry.files === "with-parent") runtime.parentExecution = {} as any;
      const sessionFiles = runtime ? new SessionFiles(runtime, events) : undefined;
      const handlers = new Map<string, (event: any, ctx: any) => any>();
      const pi: any = { events, on: (name: string, fn: any) => { handlers.set(name, fn); } };
      try {
        childGuard(pi);
        const before = handlers.get("before_agent_start");
        assert.ok(before, JSON.stringify(entry));
        const prompt = before({ systemPrompt: "base" }, {}).systemPrompt;
        const toolCall = handlers.get("tool_call");
        if (entry.hosted) {
          assert.equal(toolCall, undefined, "hosted child must not register tool_call");
          assert.match(prompt, /Workspace file and shell operations execute in the parent/);
          assert.match(prompt, /Pi authentication storage/);
        } else {
          assert.ok(toolCall, JSON.stringify(entry));
          const ctx = { cwd: workspace };
          assert.match(toolCall({ toolName: "read", input: { path: ".env" } }, ctx)?.reason ?? "", /environment files are hidden/);
          assert.match(toolCall({ toolName: "read", input: { path: join(outside, "a.txt") } }, ctx)?.reason ?? "", /escapes the assigned workspace/);
          assert.match(toolCall({ toolName: "bash", input: { command: "env" } }, ctx)?.reason ?? "", /Subagent guard:/);
        }
      } finally {
        await sessionFiles?.dispose();
        await runtime?.executionBoundary.dispose();
      }
    }
  } finally {
    envKeys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("real CLI children inherit explicit host mode across all global defaults and use parent read tools", { timeout: 90000 }, async t => {
  for (const environment of [undefined, "trusted-host", "sandbox"] as const) {
    await t.test(String(environment), async t => {
      const f = await fixture(t, environment);
      const scope = { workspace: f.cwd };
      const available = { grep: getToolPath("rg", scope) !== null, find: getToolPath("fd", scope) !== null };
      const result = await f.run('console.log(await tools.read({path:"sample.txt"})); console.log(await callTool("grep",{pattern:"marker",path:"sample.txt"},{allowFailure:true})); console.log(await callTool("find",{pattern:"sample.txt"},{allowFailure:true})); console.log(await tools.ls({}));');
      assert.equal((result as any)?.isError, false, JSON.stringify(result));
      const entries = await f.observations();
      assert.equal(entries.find(entry => entry.event === "profile").profile.mode, "host-write");
      assert.deepEqual(entries.find(entry => entry.event === "runtime"), { event: "runtime", parent: true, files: true, tasks: false, permissions: false });
      const calls = entries.filter(entry => entry.event === "result" && entry.name !== "codemode");
      assert.deepEqual(calls.map(entry => entry.name), ["read", "grep", "find", "ls"]);
      for (const call of calls) {
        const missing = call.name === "grep" && !available.grep ? "ripgrep (rg)" : call.name === "find" && !available.find ? "fd" : undefined;
        assert.equal(call.isError, missing !== undefined, JSON.stringify(call));
        if (missing) assert.ok(JSON.stringify(call.content).includes(missing + " is not installed outside the authorized workspaces"), JSON.stringify(call));
      }
      t.diagnostic(JSON.stringify({ searchDependencies: available, parentToolCalls: calls.length }));
      assert.equal(f.dialogs, 0); assert.equal(f.requests, 2);
    });
  }
});

test("real child external delete asks parent, protected delete refuses, and full host permits explicit agent file edits", { timeout: 60000 }, async t => {
  const f = await fixture(t), outside = join(f.root, "delete.txt"), config = join(agentDir, "note.txt");
  await fs.writeFile(outside, "delete owned fixture"); await fs.writeFile(config, "old");
  const result = await f.run(`console.log(await tools.delete({path:${JSON.stringify(outside)}})); console.log(await callTool("delete", {path:${JSON.stringify(f.cwd)}}, {allowFailure:true})); console.log(await callTool("file_batch", {operations:[{operation:"write",path:${JSON.stringify(join(agentDir, "config", "auth.json"))},mode:"overwrite",content:"forbidden"}]}, {allowFailure:true})); await tools.read({path:${JSON.stringify(config)}}); console.log(await tools.write({path:${JSON.stringify(config)},content:"changed"})); console.log(await tools.bash({command:"printf 'relay cwd\\n'; pwd"}));`, "writer");
  assert.equal((result as any)?.isError, false, JSON.stringify(result));
  const entries = await f.observations();
  assert.equal(entries.find(entry => entry.event === "result" && entry.name === "write")?.isError, false, JSON.stringify(entries));
  const shell = entries.find(entry => entry.event === "result" && entry.name === "bash");
  assert.equal(shell?.isError, false, JSON.stringify(shell)); assert.match(JSON.stringify(shell.content), /project 中文 space/);
  assert.match(JSON.stringify(entries.find(entry => entry.event === "result" && entry.name === "codemode")?.content), /authentication storage/);
  await assert.rejects(fs.stat(outside), { code: "ENOENT" }); assert.equal(await fs.readFile(config, "utf8"), "changed");
  assert.equal(f.dialogs, 1); assert.match(f.notices.join("\n"), /操作未执行/);
  assert.equal(f.runtime.executionBoundary.requiresUserInput, false);
});

test("parent cwd preserves configured Bash prefixes without bypassing explicit cwd restrictions", { timeout: 60000 }, async t => {
  const f = await fixture(t, undefined, true, "printf 'configured-prefix\\n';");
  await f.run('console.log(await tools.bash({command:"printf \'ordinary-command\\n\'"})); console.log(await callTool("bash",{command:"printf \'must-not-run\\n\'",cwd:"."},{allowFailure:true}));', "writer");
  const entries = await f.observations(), shell = entries.find(entry => entry.event === "result" && entry.name === "bash");
  assert.equal(shell?.isError, false, JSON.stringify(entries));
  assert.match(JSON.stringify(shell.content), /configured-prefix.*ordinary-command/);
  assert.match(JSON.stringify(entries.find(entry => entry.event === "result" && entry.name === "codemode")?.content), /SHELL_CWD_UNSUPPORTED/);
});

test("native delegated writer admission uses parent scope instead of disjoint assigned directories", async t => {
  const f = await fixture(t), first = join(f.root, "first"), second = join(f.root, "second");
  await fs.mkdir(first); await fs.mkdir(second);
  const result = await f.run('await tools.write({path:"must-not-exist.txt",content:"no"});', "writer", first, { background: true });
  assert.match(JSON.stringify(result), /Parent-routed writers.*foreground/);
  await assert.rejects(fs.stat(join(first, "child-observation.jsonl")), { code: "ENOENT" });
  // The production delegation materializes scheduler scope for both native grants.
  const call = { type: "tool_call", toolName: "subagent", toolCallId: "scoped-batch", input: {
    tasks: [{ agent: "writer", task: "one", cwd: first }, { agent: "writer", task: "two", cwd: second }],
  } };
  const { assertBackgroundWorkspace, consumeDelegatedTaskPolicies } = await import("../packages/extensions/subagent/delegation.ts");
  const { assertSubagentBatchPreflight } = await import("../packages/extensions/subagent/index.ts");
  const { SubagentScheduler } = await import("../packages/coding-agent/src/core/tasks/scheduler.ts");
  const ctx = f.session.extensionRunner.createContext();
  const authorization = await f.runtime.nativePermissions!.authorize(call as any, ctx);
  const scheduler = new SubagentScheduler({ maxConcurrent: 2, maxTasks: 4 });
  try {
    const policies = consumeDelegatedTaskPolicies(call.input, [first, second], f.cwd, call.toolCallId);
    assert.equal(policies.every(policy => policy.sharedParentScope), true);
    assert.throws(() => scheduler.reserve(policies), /overlapping/);
    assert.equal(scheduler.reserved, 0);
    assert.throws(() => assertBackgroundWorkspace(policies[0], f.cwd), /foreground/);
    assertSubagentBatchPreflight([{ name: "reader", source: "user" } as any], ["reader", "reader"], policies, true);
    assert.equal(policies.every(policy => !policy.allowMutation), true, "default read-only role tools do not become writer reservations");
    scheduler.reserve(policies).release();
    assertBackgroundWorkspace(policies[0], f.cwd);
  } finally { authorization.release(); scheduler.dispose(); }
});

test("a real child stops before effects when parent approval UI is unavailable", { timeout: 60000 }, async t => {
  const f = await fixture(t, undefined, false), outside = join(f.root, "keep.txt"); await fs.writeFile(outside, "unchanged");
  const result = await f.run(`await tools.delete({path:${JSON.stringify(outside)}}); await tools.write({path:"after.txt",content:"no"});`, "writer");
  assert.match(JSON.stringify(result), /APPROVAL_REQUIRED/);
  assert.equal(await fs.readFile(outside, "utf8"), "unchanged"); await assert.rejects(fs.stat(join(f.cwd, "after.txt")), { code: "ENOENT" });
  assert.equal((await f.observations()).filter(entry => entry.event === "request").length, 1);
});

test("assigned cwd is not a new workspace: real child D5 pauses parent and preserves the initiating reason", { timeout: 60000 }, async t => {
  const f = await fixture(t, undefined, true, undefined, "host-restricted"), childCwd = join(f.root, "assigned outside"); await fs.mkdir(childCwd);
  const existing = join(childCwd, "existing.txt"); await fs.writeFile(existing, "unchanged");
  const result = await f.run('console.log(await tools.write({path:"new.txt",content:"completed"})); await tools.write({path:"existing.txt",content:"forbidden"}); await tools.write({path:"after.txt",content:"no"});', "writer", childCwd);
  assert.equal(await fs.readFile(existing, "utf8"), "unchanged"); assert.equal(await fs.readFile(join(childCwd, "new.txt"), "utf8"), "completed");
  await assert.rejects(fs.stat(join(childCwd, "after.txt")), { code: "ENOENT" });
  assert.equal(f.runtime.executionBoundary.requiresUserInput, true); assert.equal(f.requests, 1);
  assert.match(JSON.stringify(result), /EXTERNAL_FILE_WRITE_BLOCKED/); assert.match(f.notices.join("\n"), /整轮任务已暂停/);
});
