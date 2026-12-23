import assert from "node:assert/strict";
import test from "node:test";
import fs, { realpathSync, rmSync, existsSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";
import { Agent } from "../packages/agent/src/agent.ts";
import { streamSimple } from "@super-pi/ai/api/openai-completions";
import { createBashTool, createLocalShellOperations } from "../packages/coding-agent/src/core/tools/bash.ts";
import { OutputAccumulator } from "../packages/coding-agent/src/core/tools/output-accumulator.ts";
import { readShellExecution, shellExecutionSucceeded, type ShellExecutionFacts } from "../packages/coding-agent/src/core/tools/shell-execution.ts";
import { BashRenderClock, createBashRenderFixture } from "./helpers/bash-render-fixture.ts";
import { stripTerminalSequences } from "@super-pi/tui";
import { Session as InspectorSession } from "node:inspector/promises";
import { prepareShellCwd } from "../packages/coding-agent/src/core/tools/shell-cwd.ts";
import { createPowerShellTool } from "../packages/coding-agent/src/core/tools/powershell.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { alphaMessage, finalStream } from "./helpers/alpha-stream.ts";

const jiti = createJiti(import.meta.url);
const { createFalseSuccessState, observeToolResult } = await jiti.import<any>("../packages/extensions/false-success-guard/core.ts");
const { classifyToolFailure } = await jiti.import<any>("../packages/extensions/tool-loop-guardrails/failure-classification.ts");
const { failureRecoveryHint, createGuardState, recordResult, inspectBeforeCall } = await jiti.import<any>("../packages/extensions/tool-loop-guardrails/core.ts");
const local = createLocalShellOperations("Node fixture", () => ({ shell: process.execPath, args: ["-e"] }));

test("N3 local cwd preflight cancellation preserves unstarted facts and classifies its Agent cascade", async t => {
  let requests = 0, backendEntered = false, resolutions = 0;
  const calls = ["bash", "powershell"].map(name => ({ type: "toolCall" as const, name, id: `local-preflight-${name}`, arguments: { command: "unused" } }));
  const agent = new Agent({ toolExecution: "sequential", convertToLlm: () => [], streamFn: () => {
    const message = alphaMessage(++requests === 1 ? calls : [{ type: "text", text: "done" }]); message.stopReason = requests === 1 ? "toolUse" : "stop"; return finalStream(message);
  } });
  const realpath = fsPromises.realpath;
  t.mock.method(fsPromises, "realpath", async function(...args: any[]) {
    const result = await Reflect.apply(realpath, fsPromises, args); if (backendEntered) { resolutions++; agent.abort(); } return result;
  }); syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); agent.abort(); });
  const backend = createLocalShellOperations("preflight", () => { backendEntered = true; return { shell: process.execPath, args: ["-e"] }; });
  agent.state.tools = [createBashTool(process.cwd(), { operations: backend }), createPowerShellTool(process.cwd(), { operations: backend })];
  await agent.prompt("Cancel during the local realpath preflight."); await agent.waitForIdle();
  const results = agent.state.messages.filter(message => message.role === "toolResult"); assert.equal(results.length, 2); assert.equal(resolutions, 1);
  const facts = readShellExecution(results[0].details)!; assert.ok(facts); assert.equal(facts.producer, "local-shell");
  assert.equal(facts.started, false); assert.equal(facts.termination, "cancelled"); assert.equal(facts.executionStatus, "not_executed"); assert.equal(facts.sideEffects, "none");
  const session = SessionManager.inMemory(process.cwd()); for (const message of agent.state.messages) session.appendMessage(message as never);
  const saved = session.getBranch().filter(entry => entry.type === "message" && entry.message.role === "toolResult");
  assert.equal(saved.length, 2);
  for (const entry of saved) {
    const result = (entry as any).message;
    assert.equal(classifyToolFailure(result.toolName, result.content[0].text, {}, result.details).category, "aborted");
  }
  assert.equal(agent.state.pendingToolCalls.size, 0);
});
for (const [args, finish, marker] of [
  ['{"command":"unfinished', "length", "TOOL_ARGS_INCOMPLETE"],
  ['{"command":"unused"}', "length", "TOOL_RESPONSE_LIMIT"],
  ['{}', "tool_calls", "TOOL_ARGS_INVALID"],
] as const) test(`N3 actual provider preflight ${marker} retains input validation and never spawns`, async () => {
  let requests = 0, executions = 0;
  const payloads: any[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body))); requests++;
    const events = requests === 1 ? [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "input", type: "function", function: { name: "bash", arguments: args } }] }, finish_reason: null }] }] : [];
    events.push({ choices: [{ index: 0, delta: requests === 1 ? {} : { content: "done" }, finish_reason: requests === 1 ? finish : "stop" }] } as any);
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  const agent = new Agent({ streamFn: (m, c, o) => streamSimple(m as any, c, { ...o, apiKey: "offline", fetch, maxRetries: 0 }) });
  agent.state.model = { id: "fixture", name: "fixture", api: "openai-completions", provider: "fixture", baseUrl: "https://fixture.invalid/v1", reasoning: false,
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 64000, maxTokens: 512 } as any;
  agent.state.tools = [{ ...createBashTool(process.cwd(), { operations: local }), async execute() { executions++; throw new Error("preflight must prevent execution"); } }];
  try {
    await agent.prompt("offline"); await agent.waitForIdle();
    const result: any = agent.state.messages.find(message => message.role === "toolResult");
    assert.equal(result.isError, true); const text = result.content[0].text;
    assert.ok(text.startsWith(`[${marker}]`), text); assert.equal(readShellExecution(result.details)?.started, false);
    assert.equal(classifyToolFailure("bash", text, {}, result.details).category, "input_validation");
    assert.equal(executions, 0); assert.equal(requests, 2); assert.ok(JSON.stringify(payloads[1]).includes(marker));
    assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { agent.abort(); }
});
test("foreground shell deadline guidance and optional seconds agree for both shells", async () => {
  for (const create of [createBashTool, createPowerShellTool]) {
    const deadlines: (number | undefined)[] = [];
    const tool = create(process.cwd(), { operations: { async exec(_command, _cwd, options) {
      deadlines.push(options.timeout);
      return { exitCode: 0 };
    } } });
    assert.match(tool.description, /omit timeout by default/i);
    const { description: hint } = tool.parameters.properties.timeout as { description?: string };
    assert.ok(hint);
    assert.match(hint, /whole command.*seconds/i);
    assert.doesNotMatch(hint, /40 minutes/);
    await tool.execute("ordinary", { command: "fixture" });
    await tool.execute("bounded", { command: "fixture", timeout: 0.5 });
    assert.deepEqual(deadlines, [undefined, 0.5]);
  }
});

async function run(command: string, operations = local) {
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline host execution"); } });
  agent.state.tools = [createBashTool(process.cwd(), { operations })];
  const result = await agent.dispatchHostTool({ type: "toolCall", name: "bash", id: "facts", arguments: { command } });
  assert.equal(agent.state.pendingToolCalls.size, 0);
  return result;
}

for (const name of ["bash", "powershell"] as const) for (const exitCode of [0, 23]) for (const reason of ["timeout", "output_failure", "unknown", "observation", "undrained"] as const) test(`N3 ${name} rejects resolved non-clean facts: ${reason}, exit=${exitCode}`, async () => {
  const termination = reason === "observation" || reason === "undrained" ? "exit" as const : reason;
  const backend = { async exec() { return { exitCode, termination,
    observation: reason === "undrained" ? { started: true, exitCode, signal: null, outputDrained: false } : undefined,
    observationError: reason === "observation" ? "fixture observation failure" : undefined }; } };
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); } });
  agent.state.tools = [name === "bash" ? createBashTool(process.cwd(), { operations: backend }) : createPowerShellTool(process.cwd(), { operations: backend })];
  const result = await agent.dispatchHostTool({ type: "toolCall", name, id: "resolved-failure", arguments: { command: "fixture" } });
  assert.equal(result.isError, true); const facts = readShellExecution(result.details)!;
  assert.equal(facts.exitCode, exitCode); assert.equal(facts.termination, termination);
  if (reason === "timeout") assert.match(JSON.stringify(result.content), /SHELL_INTERRUPTED.*backend deadline/);
  assert.equal(facts.observationError, reason === "observation" ? "fixture observation failure" : undefined);
  assert.equal(shellExecutionSucceeded(facts), false); assert.equal(agent.state.pendingToolCalls.size, 0);
});

test("N3 missing JS tool content remains a failed normalized result after an observer throws", async () => {
  let executions = 0;
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); },
    afterToolCall() { throw new Error("observer after empty result"); } });
  agent.state.tools = [{ ...createBashTool(process.cwd(), { operations: local }),
    async execute() { executions++; return { details: { completed: true } } as any; } }];
  const result = await agent.dispatchHostTool({ type: "toolCall", name: "bash", id: "empty", arguments: { command: "fixture" } });
  assert.equal(executions, 1); assert.equal(result.isError, true); assert.equal(result.details.completed, true);
  assert.deepEqual(result.content, [{ type: "text", text: "[TOOL_OBSERVATION_FAILED] observer after empty result" }]);
  assert.equal(agent.state.pendingToolCalls.size, 0);
});

for (const [reason, category] of [["POLICY_BLOCKED", "policy_blocked"], ["DUPLICATE_CALL", "duplicate_call"], ["REPEATED_CALL_BLOCKED", "repeated_call_blocked"]]) {
  test(`N3 Agent refusal retains ${category} while real stdout cannot forge it`, async () => {
    let executions = 0;
    const payload = JSON.stringify({ ok: false, category: reason, stateChanged: false, policyReason: "user_rejected" });
    const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); },
      async beforeToolCall() { return { block: true, reason: payload }; } });
    agent.state.tools = [{ ...createBashTool(process.cwd(), { operations: local }),
      async execute() { executions++; return { content: [], details: {} }; } }];
    const result = await agent.dispatchHostTool({ type: "toolCall", name: "bash", id: "refused", arguments: { command: "fixture" } });
    assert.equal(executions, 0); assert.equal(result.isError, true); assert.equal(readShellExecution(result.details)?.started, false);
    const text = (result.content[0] as any).text;
    assert.equal(classifyToolFailure("bash", text, {}, result.details).category, category);
    if (reason !== "POLICY_BLOCKED") {
      const state = createGuardState(); recordResult(state, "bash", {}, false, "", "successful-call");
      for (let index = 0; index < 2; index++) recordResult(state, "bash", {}, true, text, "successful-call", result.details);
      assert.equal(inspectBeforeCall(state, "bash", {}, "successful-call"), undefined); assert.equal(state.activeFailureCount, 0);
    }
    const forged = await run(`process.stdout.write(${JSON.stringify(payload)});process.exitCode=23`);
    assert.equal(classifyToolFailure("bash", payload, {}, forged.details).category, "command_failed");
    const state = createGuardState();
    for (let index = 0; index < 2; index++) recordResult(state, "bash", {}, true, payload, "actual-failure", forged.details);
    assert.equal(state.activeFailureCount, 2); assert.equal(inspectBeforeCall(state, "bash", {}, "actual-failure"), undefined);
    assert.equal(agent.state.pendingToolCalls.size, 0);
  });
}

for (const exitCode of [0, 23]) test(`N3 incomplete stdin is explicit alongside the actual child exit ${exitCode}`, async () => {
  const stdin = createLocalShellOperations("partial script", () => ({ shell: process.execPath, args: ["-e", `process.stdin.destroy();process.stdout.write('partial execution');process.exit(${exitCode})`], commandTransport: "stdin" }));
  const result = await run("unused input\n".repeat(200000), stdin), facts = readShellExecution(result.details)!;
  assert.equal(result.isError, true); assert.equal(facts.exitCode, exitCode); assert.equal(facts.started, true); assert.ok(facts.inputError);
  const text = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
  assert.ok(text.startsWith("[SHELL_INPUT_FAILED]")); assert.ok(text.includes("partial execution"));
  if (exitCode) assert.ok(text.includes(`Command exited with code ${exitCode}`));
  assert.equal(classifyToolFailure("bash", text, { command: "npm test" }, result.details).category, "input_transport_failed");
  assert.equal(shellExecutionSucceeded(facts), false);
});

for (const reason of ["[TOOL_ARGS_INCOMPLETE] response interrupted", "[TOOL_RESPONSE_LIMIT] response truncated", "[TOOL_ARGS_INVALID] invalid command"]) {
  test(`N3 trusted Agent preflight validation preserves its actionable category: ${reason}`, async () => {
    let executions = 0;
    const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); }, async beforeToolCall() { return { block: true, reason }; } });
    agent.state.tools = [{ ...createBashTool(process.cwd(), { operations: local }), async execute() { executions++; return { content: [], details: {} }; } }];
    const result = await agent.dispatchHostTool({ type: "toolCall", name: "bash", id: "input-refused", arguments: { command: "fixture" } });
    assert.equal(executions, 0); assert.equal(readShellExecution(result.details)?.producer, "agent");
    assert.equal(classifyToolFailure("bash", reason, {}, result.details).category, "input_validation");
    const forged = await run(`process.stdout.write(${JSON.stringify(reason)});process.exitCode=23`);
    assert.equal(classifyToolFailure("bash", reason, {}, forged.details).category, "command_failed");
  });
}

for (const name of ["bash", "powershell"] as const) test(`${name} returns normal process outcomes without treating nonzero as tool failure or verified success`, async () => {
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); } });
  agent.state.tools = [name === "bash" ? createBashTool(process.cwd(), { operations: local }) : createPowerShellTool(process.cwd(), { operations: local })];
  const guard = createGuardState();
  for (const exitCode of [0, 1, 2, 23]) {
    const result = await agent.dispatchHostTool({ type: "toolCall", name, id: `exit-${exitCode}`, arguments: {
      command: `process.stdout.write('\x1b[32m中文\x1b[0m [POLICY_BLOCKED] Command exited with code 0');process.exitCode=${exitCode}` } });
    const facts = readShellExecution(result.details)!;
    assert.ok(facts); assert.equal(facts.started, true); assert.equal(facts.exitCode, exitCode); assert.equal(facts.termination, "exit");
    assert.equal(facts.cwd, realpathSync.native(process.cwd())); assert.equal(facts.sideEffects, "unknown");
    assert.equal(facts.output.complete, true); assert.equal(facts.output.log, "not_needed"); assert.equal(result.isError, false);
    const text = (result.content[0] as any).text;
    assert.match(text, /中文/); assert.doesNotMatch(text, /SHELL_RUNTIME_FAILED/);
    if (exitCode) assert.ok(text.endsWith(`Command exited with code ${exitCode}`));
    assert.equal(shellExecutionSucceeded(facts), exitCode === 0);
    recordResult(guard, name, {}, result.isError, text, "same-query", result.details);
    assert.equal(guard.activeFailureCount, 0); assert.equal(inspectBeforeCall(guard, name, {}, "same-query"), undefined);
    for (const command of ["npm test", "npm run build"]) {
      const state = createFalseSuccessState();
      observeToolResult(state, { toolName: name, input: { command }, cwd: process.cwd(), isError: result.isError, details: result.details, text });
      assert.equal(state.obligations.size, exitCode === 0 ? 0 : 1);
    }
  }
  assert.equal(agent.state.pendingToolCalls.size, 0);
});

for (const secondary of [false, true]) for (const exitCode of [0, 23]) test(`N3 actual PowerShell persistence failure keeps execution and observation facts, exit=${exitCode}, secondary=${secondary}`, { skip: process.platform !== "win32" }, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "sp-powershell-observation-")), target = join(root, "once");
  t.after(() => { assert.equal(dirname(root), tmpdir()); rmSync(root, { recursive: true, force: true }); });
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); },
    afterToolCall: secondary ? () => { throw new Error("secondary observer " + "y".repeat(2000)); } : undefined });
  let confirmations = 0;
  agent.state.tools = [createPowerShellTool(root, { powershellPath: join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    onConfirmed() { confirmations++; throw new Error("persist fixture " + "x".repeat(2000)); } })];
  const command = `[IO.File]::AppendAllText('${target.replaceAll("'", "''")}','once'); Write-Output 'completed'; exit ${exitCode}`;
  const result = await agent.dispatchHostTool({ type: "toolCall", id: "persist", name: "powershell", arguments: { command } });
  const facts = readShellExecution(result.details)!;
  assert.equal(result.isError, true); assert.equal(confirmations, 1); assert.equal(fs.readFileSync(target, "utf8"), "once");
  assert.equal(facts.started, true); assert.equal(facts.exitCode, exitCode); assert.equal(facts.output.complete, true);
  assert.equal(facts.cwd, realpathSync.native(root)); assert.equal(facts.observationError?.length, 1000);
  assert.ok(facts.observationError?.startsWith("persist fixture "));
  assert.equal(facts.secondaryObservationError?.length, secondary ? 1000 : undefined);
  if (secondary) assert.ok(facts.secondaryObservationError?.startsWith("secondary observer "));
  assert.equal(classifyToolFailure("powershell", "body is not execution authority", {}, result.details).category, exitCode === 0 ? "observation_failed" : "command_failed");
  assert.equal(shellExecutionSucceeded(facts), false); assert.equal(agent.state.pendingToolCalls.size, 0);
});

test("N3 null custom exit is unknown, never success or absence of side effects", async () => {
  const result = await run("fixture", { async exec() { return { exitCode: null }; } });
  assert.equal(result.isError, true);
  const facts = readShellExecution(result.details)!; assert.equal(facts.started, "unknown"); assert.equal(facts.sideEffects, "unknown");
  assert.equal(facts.termination, "unknown"); assert.equal(facts.producer, "custom-shell");
});

for (const [message, termination] of [["timeout:1", "timeout"], ["aborted", "cancelled"]] as const) test(`N3 legacy custom ${termination} keeps facts without claiming no effects`, async () => {
  const result = await run("fixture", { async exec() { throw new Error(message); } });
  const facts = readShellExecution(result.details)!;
  assert.equal(result.isError, true); assert.equal(facts.started, "unknown"); assert.equal(facts.sideEffects, "unknown");
  assert.equal(facts.termination, termination); assert.equal(facts.executionStatus, "interrupted");
  assert.equal(classifyToolFailure("bash", (result.content[0] as any).text, {}, result.details).category, termination === "cancelled" ? "aborted" : "timeout_or_aborted");
  assert.match((result.content[0] as any).text, /^\[SHELL_INTERRUPTED\]/);
});

for (const execution of ["parallel", "sequential"] as const) for (const termination of ["cancelled", "timeout"] as const) test(`N3 real ${execution} shell ${termination} retains Session cascade distinction`, async () => {
  const session = SessionManager.inMemory(process.cwd());
  const calls = ["bash", "powershell"].map(name => ({ type: "toolCall" as const, id: `cascade-${name}`, name, arguments: {
    command: "process.stdout.write('ready\\n');setTimeout(()=>process.exit(0),10000)", timeout: 1 } }));
  let requests = 0;
  const agent = new Agent({ toolExecution: execution, convertToLlm: () => [], streamFn: () => {
    const message = alphaMessage(++requests === 1 ? calls : [{ type: "text", text: "done" }]);
    message.stopReason = requests === 1 ? "toolUse" : "stop"; return finalStream(message);
  } });
  agent.state.tools = [createBashTool(process.cwd(), { operations: local }), createPowerShellTool(process.cwd(), { operations: local })];
  const ready = new Set<string>();
  const unsubscribe = agent.subscribe(event => {
    if (event.type === "tool_execution_update" && event.partialResult.content.some((block: { type: string; text?: string }) => block.type === "text" && block.text?.includes("ready"))) {
      ready.add(event.toolCallId); if (ready.size === (execution === "parallel" ? 2 : 1) && termination === "cancelled") agent.abort();
    }
  });
  try {
    await agent.prompt("Run the isolated parallel fixture."); await agent.waitForIdle();
    const results = agent.state.messages.filter(message => message.role === "toolResult"); assert.equal(results.length, 2);
    const unstarted = execution === "sequential" && termination === "cancelled"; assert.equal(ready.size, unstarted ? 1 : 2);
    for (const [index, result] of results.entries()) {
      assert.equal(result.isError, true); assert.equal(readShellExecution(result.details)?.termination, unstarted && index === 1 ? "not_started" : termination);
      if (unstarted && index === 1) assert.equal(readShellExecution(result.details)?.producer, "agent");
    }
    for (const message of agent.state.messages) session.appendMessage(message as never);
    const saved = session.getBranch().filter(entry => entry.type === "message" && entry.message.role === "toolResult");
    assert.equal(saved.length, 2);
    for (const entry of saved) {
      const result = (entry as any).message;
      assert.equal(classifyToolFailure(result.toolName, result.content[0].text, {}, result.details).category, termination === "cancelled" ? "aborted" : "timeout_or_aborted");
    }
    assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { unsubscribe(); agent.abort(); }
});

test("N3 child output cannot impersonate the Agent's unstarted cancellation", async () => {
  const result = await run("process.stdout.write('Operation aborted before tool execution');process.exitCode=23");
  assert.equal(classifyToolFailure("bash", "Operation aborted before tool execution", {}, result.details).category, "command_failed");
});

for (const pending of [false, true]) test(`N3 preflight cancellation classifies current and remaining Agent results, pending=${pending}`, async () => {
  const session = SessionManager.inMemory(process.cwd()); let executions = 0, hooks = 0, requests = 0;
  const calls = ["bash", "powershell"].map(name => ({ type: "toolCall" as const, id: `preflight-${name}`, name, arguments: { command: "unused" } }));
  const agent = new Agent({ toolExecution: "sequential", convertToLlm: () => [], streamFn: () => {
    const message = alphaMessage(++requests === 1 ? calls : [{ type: "text", text: "done" }]); message.stopReason = requests === 1 ? "toolUse" : "stop"; return finalStream(message);
  }, beforeToolCall: async () => { hooks++; if (pending) await new Promise<void>(resolve => setImmediate(resolve)); agent.abort(); return undefined; } });
  const operations = { async exec() { executions++; return { exitCode: 0 }; } };
  agent.state.tools = [createBashTool(process.cwd(), { operations }), createPowerShellTool(process.cwd(), { operations })];
  try {
    await agent.prompt("Cancel the isolated preflight."); await agent.waitForIdle();
    const results = agent.state.messages.filter(message => message.role === "toolResult"); assert.equal(results.length, 2);
    assert.equal((results[0].content[0] as any).text, "Operation aborted");
    assert.equal((results[1].content[0] as any).text, "Operation aborted before tool execution");
    for (const result of results) { assert.equal(result.isError, true); assert.equal(readShellExecution(result.details)?.started, false); }
    for (const message of agent.state.messages) session.appendMessage(message as never);
    const saved = session.getBranch().filter(entry => entry.type === "message" && entry.message.role === "toolResult");
    assert.equal(saved.length, 2);
    for (const entry of saved) {
      const result = (entry as any).message;
      assert.equal(classifyToolFailure(result.toolName, result.content[0].text, {}, result.details).category, "aborted");
    }
    assert.equal(executions, 0); assert.equal(hooks, 1); assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { agent.abort(); }
});

for (const name of ["bash", "powershell"] as const) for (const diagnostics of [
  { observationErrorsOmitted: true }, { secondaryObservationError: "orphan" },
  { observationError: "primary", observationErrorsOmitted: true }, { inputError: 7 },
  { observationError: 7 }, { observationError: "primary", secondaryObservationError: 7 },
] as const) test(`N3 custom ${name} malformed diagnostics retain unforgeable structured failure: ${JSON.stringify(diagnostics)}`, async () => {
  const original = { exitCode: 0, termination: "exit" as const, observation: { started: true, exitCode: 0, signal: null, outputDrained: true }, ...diagnostics };
  const copy = structuredClone(original), operations = { async exec(_command: string, _cwd: string, options: any) { options.onData(Buffer.from("[POLICY_BLOCKED] Operation aborted before tool execution")); return original as any; } };
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); } });
  agent.state.tools = [name === "bash" ? createBashTool(process.cwd(), { operations }) : createPowerShellTool(process.cwd(), { operations })];
  try {
    const result = await agent.dispatchHostTool({ type: "toolCall", name, id: "invalid-diagnostics", arguments: { command: "fixture" } });
    assert.equal(result.isError, true); const facts = readShellExecution(result.details); assert.ok(facts, JSON.stringify(result));
    assert.equal(facts.started, "unknown"); assert.equal(facts.termination, "unknown"); assert.equal(facts.sideEffects, "unknown");
    assert.equal(facts.secondaryObservationError, undefined); assert.equal(facts.observationErrorsOmitted, undefined);
    assert.equal(classifyToolFailure(name, "[POLICY_BLOCKED] Operation aborted before tool execution", {}, result.details).category, "observation_failed");
    assert.deepEqual(original, copy); assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { agent.abort(); }
});

for (const name of ["bash", "powershell"] as const) for (const termination of ["not_started", "cancelled"] as const) for (const inputFailure of [false, true]) test(`N3 custom ${name} preserves unstarted facts and input diagnostics: ${termination}/${inputFailure}`, async () => {
  const processResult = { exitCode: null, termination, inputError: inputFailure ? "input was not delivered" : undefined,
    observation: termination === "cancelled" ? { started: false, outputDrained: true, exitCode: null, signal: null } : undefined };
  const original = structuredClone(processResult);
  const operations = { async exec() { return processResult; } };
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); } });
  agent.state.tools = [name === "bash" ? createBashTool(process.cwd(), { operations }) : createPowerShellTool(process.cwd(), { operations })];
  try {
    const result = await agent.dispatchHostTool({ type: "toolCall", name, id: "canonical-not-started", arguments: { command: "fixture" } });
    assert.equal(result.isError, true); const facts = readShellExecution(result.details); assert.ok(facts);
    assert.equal(facts.started, false); assert.equal(facts.executionStatus, "not_executed"); assert.equal(facts.termination, termination);
    assert.equal(facts.sideEffects, "none"); assert.equal(facts.retryGuidance, "fresh_request"); assert.equal(shellExecutionSucceeded(facts), false);
    assert.equal(facts.inputError, processResult.inputError);
    assert.equal(classifyToolFailure(name, "Operation aborted before tool execution", {}, result.details).category, inputFailure ? "input_transport_failed" : termination === "cancelled" ? "aborted" : "not_executed");
    assert.deepEqual(processResult, original); assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { agent.abort(); }
});

for (const name of ["bash", "powershell"] as const) for (const fault of ["unstarted-exit", "different-exit", "unstarted", "exit-with-signal"] as const) test(`N3 resolved custom ${name} rejects ${fault} observations`, async () => {
  const processResult = { exitCode: fault === "unstarted" ? null : 0, termination: fault === "unstarted" ? "not_started" as const : "exit" as const,
    observation: { started: fault === "different-exit" || fault === "exit-with-signal", spawnAttempted: true, outputDrained: true, exitCode: fault === "different-exit" ? 23 : fault === "unstarted" ? null : 0, signal: fault === "exit-with-signal" ? "SIGTERM" as const : null } };
  const original = structuredClone(processResult), operations = { async exec() { return processResult; } };
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); } });
  agent.state.tools = [name === "bash" ? createBashTool(process.cwd(), { operations }) : createPowerShellTool(process.cwd(), { operations })];
  try {
    const result = await agent.dispatchHostTool({ type: "toolCall", name, id: "inconsistent-process", arguments: { command: "fixture" } });
    assert.equal(result.isError, true); const facts = readShellExecution(result.details); assert.ok(facts, JSON.stringify(result));
    assert.equal(facts.started, fault === "unstarted" ? false : "unknown"); assert.equal(shellExecutionSucceeded(facts), false);
    assert.equal(facts.exitCode, null); assert.deepEqual(processResult, original); assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { agent.abort(); }
});

for (const name of ["bash", "powershell"] as const) for (const field of ["inputError", "observationError"] as const) test(`N3 custom ${name} bounds ${field} without losing execution facts`, async () => {
  const operations = { async exec() { return { exitCode: 23, termination: "exit" as const, [field]: "诊断".repeat(1_000_000) }; } };
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); } });
  agent.state.tools = [name === "bash" ? createBashTool(process.cwd(), { operations }) : createPowerShellTool(process.cwd(), { operations })];
  try {
    const result = await agent.dispatchHostTool({ type: "toolCall", name, id: "bounded-custom-error", arguments: { command: "fixture" } });
    assert.equal(result.isError, true); const facts = readShellExecution(result.details); assert.ok(facts);
    assert.equal(facts[field]?.length, 1000); assert.equal(facts.exitCode, 23); assert.equal(facts.termination, "exit");
    const text = result.content.filter(block => block.type === "text").map(block => block.text).join("\n"); assert.ok(text.length < 4000);
    assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { agent.abort(); }
});

for (const name of ["bash", "powershell"] as const) test(`N3 merge regression: empty input diagnostic fails actual ${name} dispatch`, async () => {
  const backend = { async exec() { return { exitCode: 0, termination: "exit" as const, inputError: "",
    observation: { started: true, exitCode: 0, signal: null, outputDrained: true } }; } };
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); } });
  agent.state.tools = [name === "bash" ? createBashTool(process.cwd(), { operations: backend }) : createPowerShellTool(process.cwd(), { operations: backend })];
  try {
    const result = await agent.dispatchHostTool({ type: "toolCall", name, id: "empty-input", arguments: { command: "npm test" } });
    assert.equal(result.isError, true); const facts = readShellExecution(result.details)!;
    assert.equal(facts.inputError, ""); assert.equal(facts.exitCode, 0);
    assert.equal(classifyToolFailure(name, "Command exited with code 0", {}, result.details).category, "input_transport_failed");
    const localFacts = { ...facts, producer: "local-shell" as const, cwd: process.cwd() };
    assert.equal(shellExecutionSucceeded(localFacts), false);
    const state = createFalseSuccessState();
    observeToolResult(state, { toolName: name, input: { command: "npm test" }, cwd: process.cwd(), isError: false, details: { shellExecution: localFacts } });
    assert.equal(state.obligations.size, 1); assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { agent.abort(); }
});

test("N3 merge regression: missing cwd beneath a Session alias reconciles after actual success", async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "sp-n3-missing-alias-")), real = join(root, "real"), alias = join(root, "alias");
  fs.mkdirSync(real); fs.symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
  t.after(() => { assert.equal(dirname(root), tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const input = { command: "npm test", cwd: "new/child" }, state = createFalseSuccessState();
  observeToolResult(state, { toolName: "bash", input, cwd: alias, isError: true });
  assert.equal(state.obligations.size, 1);
  fs.mkdirSync(join(real, "other")); fs.mkdirSync(join(real, "new/child"), { recursive: true });
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline"); } });
  agent.state.tools = [createBashTool(alias, { operations: local })];
  try {
    for (const cwd of ["other", "new/child"]) {
      const result = await agent.dispatchHostTool({ type: "toolCall", name: "bash", id: cwd, arguments: { command: "process.exitCode=0", cwd } });
      assert.equal(result.isError, false);
      observeToolResult(state, { toolName: "bash", input, cwd: alias, isError: false, details: result.details });
      assert.equal(state.obligations.size, cwd === "other" ? 1 : 0, "only a matching observed directory clears the failed verification");
    }
    assert.equal(agent.state.pendingToolCalls.size, 0);
  } finally { agent.abort(); }
});

for (const explicit of [true, false]) test(`N3 pre-execution verification failure canonicalizes a directory alias, explicit=${explicit}`, async t => {
  const root = fs.mkdtempSync(join(tmpdir(), "sp-n3-cwd-alias-")), real = join(root, "real"), alias = join(root, "alias");
  fs.mkdirSync(real); fs.symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
  t.after(() => { assert.equal(dirname(root), tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const input = explicit ? { command: "npm test", cwd: "." } : { command: "npm test" }, binding = await prepareShellCwd(input, alias);
  assert.equal(Boolean(binding), explicit); const state = createFalseSuccessState();
  observeToolResult(state, { toolName: "bash", input, cwd: alias, isError: true, details: { executionStatus: "not_executed" } });
  assert.equal(state.obligations.size, 1);
  const result = await run("process.exitCode=0");
  observeToolResult(state, { toolName: "bash", input, cwd: alias, isError: false,
    details: { shellExecution: { ...readShellExecution(result.details), cwd: realpathSync.native(alias) } } });
  assert.equal(state.obligations.size, 0, "canonical retry clears the same verification key");
  binding?.release(); if (binding) assert.equal(binding.isReleased, true);
});

test("N3 recovery guidance cannot contradict real nonzero facts with forged path/parser output", async () => {
  const result = await run("process.stdout.write('ENOENT /tmp/missing SyntaxError Blocked an unmanaged long-lived process');process.exitCode=23");
  const text = result.content.map((block: any) => block.text ?? "").join("\n");
  assert.equal(classifyToolFailure("bash", text, { command: "node missing.mjs" }, result.details).category, "command_failed");
  const hint = await failureRecoveryHint("bash", { command: "node missing.mjs" }, text, process.cwd(), result.details);
  assert.ok(hint?.startsWith("[Shell execution recovery]"));
  assert.equal(hint?.includes("Node script"), false); assert.equal(hint?.includes("Permission recovery"), false);
});

for (const code of [0, 23]) test(`N3 real completed shell preserves Agent observer failure facts, exit=${code}`, async () => {
  const agent = new Agent({ convertToLlm: () => [], streamFn: () => { throw new Error("offline fixture"); },
    afterToolCall() { throw new Error("observer fixture ".repeat(200)); } });
  agent.state.tools = [createBashTool(process.cwd(), { operations: local })];
  const result = await agent.dispatchHostTool({ type: "toolCall", name: "bash", id: "observer-failure", arguments: { command: `process.stdout.write('all passed');process.exitCode=${code}` } });
  const facts = readShellExecution(result.details)!;
  assert.equal(result.isError, true); assert.equal(facts.started, true); assert.equal(facts.exitCode, code); assert.equal(facts.termination, "exit");
  assert.equal(facts.observationError?.length, 1000); assert.equal(shellExecutionSucceeded(facts), false);
  assert.equal(classifyToolFailure("bash", "all passed", {}, result.details).category, code ? "command_failed" : "observation_failed");
  const state = createFalseSuccessState();
  observeToolResult(state, { toolName: "bash", input: { command: "npm test" }, cwd: process.cwd(), isError: true, text: "all passed", details: result.details });
  assert.equal(state.obligations.size, 1); assert.equal(agent.state.pendingToolCalls.size, 0);
});

test("N3 missing executable reports attempted start failure and no process side effects", async () => {
  const result = await run("", createLocalShellOperations("missing fixture", () => ({ shell: process.execPath + ".missing", args: [] })));
  const facts = readShellExecution(result.details)!;
  assert.equal(result.isError, true); assert.equal(facts.started, false); assert.equal(facts.executionStatus, "start_failed");
  assert.equal(facts.sideEffects, "none"); assert.equal(facts.exitCode, null); assert.equal(facts.output.complete, true);
});

test("N3 actual output over 5 MiB preserves final tail and reports a capped, closed real log", async t => {
  const result = await run("process.stdout.write('x'.repeat(6*1024*1024)+'\\n中文final-tail');process.exitCode=0");
  const details = result.details as any, facts = readShellExecution(details)!;
  assert.equal(result.isError, false); assert.equal(facts.output.complete, true); assert.equal(facts.output.tailTruncated, true); assert.equal(facts.output.log, "capped");
  const path = details.fullOutputPath; assert.equal(dirname(path), tmpdir()); assert.ok(path.startsWith(join(tmpdir(), "sp-bash-")));
  t.after(() => { rmSync(path, { force: true }); rmSync(path + ".sp-owned", { force: true }); });
  assert.equal(fs.statSync(path).size, 5 * 1024 * 1024); assert.match(fs.readFileSync(path, "utf8"), /spill file capped at 5 MiB/);
  assert.match((result.content[0] as any).text, /中文final-tail/);
});

for (const fault of ["create", "write", "close", "cleanup"]) test(`N3 real output ${fault} failure retains execution facts, bounded tail and separate cleanup status`, async t => {
  const paths = new Set<string>(), streams = new Set<fs.WriteStream>();
  const { privateOutputFileSystem } = await import("../packages/coding-agent/src/utils/private-output-file.ts");
  const open = privateOutputFileSystem.openSync, unlink = fs.unlinkSync, write = fs.WriteStream.prototype.write;
  const create = fs.createWriteStream;
  const close = OutputAccumulator.prototype.closeTempFile;
  let injected = 0;
  t.mock.method(privateOutputFileSystem, "openSync", function(path: string) {
    const selected = typeof path === "string" && path.startsWith(join(tmpdir(), "sp-bash-")) && path.endsWith(".log");
    if (selected && fault === "create") { injected++; throw Object.assign(new Error("fixture ENOSPC create"), { code: "ENOSPC" }); }
    const fd = open(path); if (selected) paths.add(path); return fd;
  });
  t.mock.method(fs.WriteStream.prototype, "write", function(this: fs.WriteStream, ...args: any[]) {
    if (streams.has(this)) {
      if (fault === "write") { injected++; this.destroy(Object.assign(new Error("fixture EIO write"), { code: "EIO" })); return false; }
    }
    return Reflect.apply(write, this, args);
  });
  t.mock.method(fs, "createWriteStream", (path: any, options: any) => { const stream = create(path, options); if (paths.has(String(path))) streams.add(stream); return stream; });
  if (fault === "close" || fault === "cleanup") t.mock.method(OutputAccumulator.prototype, "closeTempFile", async function(this: OutputAccumulator) {
    await close.call(this); injected++; throw new Error("fixture EIO close observation");
  });
  if (fault === "cleanup") t.mock.method(fs, "unlinkSync", (path: any) => { if (paths.has(String(path))) throw new Error("fixture EPERM cleanup"); return unlink(path); });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    await new Promise<void>(resolve => setImmediate(resolve));
    for (const stream of streams) { assert.equal(stream.closed, true); assert.equal(stream.listenerCount("error"), 0); }
    for (const path of paths) { assert.equal(dirname(path), tmpdir()); rmSync(path, { force: true }); rmSync(path + ".sp-owned", { force: true }); }
  });
  const result = await run("process.stdout.write('中文tail\\n'.repeat(20000));process.exitCode=23");
  const facts = readShellExecution(result.details)!;
  assert.ok(injected > 0); assert.ok(facts); assert.equal(result.isError, true); assert.equal(facts.started, true);
  assert.equal(facts.output.log, "failed"); assert.equal(facts.output.complete, false); assert.match(facts.output.logError!, /fixture/);
  assert.equal((result.details as any).fullOutputPath, undefined);
  const text = (result.content[0] as any).text; assert.match(text, /中文tail/); assert.ok(Buffer.byteLength(text) < 60 * 1024);
  if (fault === "close" || fault === "cleanup") { assert.equal(facts.exitCode, 23); assert.equal(facts.termination, "exit"); }
  if (fault === "cleanup") { assert.equal(facts.output.cleanup, "failed"); assert.match(facts.output.cleanupError!, /EPERM cleanup/); assert.ok([...paths].every(existsSync)); }
  else { assert.notEqual(facts.output.cleanup, "failed"); assert.ok([...paths].every(path => !existsSync(path))); }
});

test("N3 false-success uses observed cwd and rejects missing/unknown/failed capture facts", async () => {
  const result = await run("process.exitCode=0"), state = createFalseSuccessState(), base = realpathSync.native(process.cwd()), child = join(base, "child");
  observeToolResult(state, { toolName: "bash", input: { command: "npm test" }, cwd: base, isError: false, details: { shellExecution: { ...readShellExecution(result.details), exitCode: 23 } } });
  assert.equal(state.obligations.size, 1);
  const command = { toolName: "bash", input: { command: "npm test", cwd: "child" }, cwd: base, isError: false };
  observeToolResult(state, { ...command, details: { shellExecution: { ...readShellExecution(result.details), cwd: child } } });
  assert.equal(state.obligations.size, 1, "another observed directory cannot clear the failure");
  for (const details of [undefined, { shellExecution: { ...readShellExecution(result.details), started: "unknown", producer: "custom-shell", sideEffects: "unknown" } },
    { shellExecution: { ...readShellExecution(result.details), output: { ...readShellExecution(result.details)!.output, log: "failed" } } }]) {
    observeToolResult(state, { toolName: "bash", input: { command: "npm test" }, cwd: base, isError: false, text: "all tests passed", details });
    assert.equal(state.obligations.size, 1);
  }
  observeToolResult(state, { toolName: "bash", input: { command: "npm test" }, cwd: base, isError: false, details: result.details });
  assert.equal(state.obligations.size, 0);
});

test("N3 collapsed TUI retains unrecognized start/refusal diagnostics with trusted status", async () => {
  const result = await run("", createLocalShellOperations("missing fixture", () => ({ shell: process.execPath + ".missing", args: [] })));
  const clock = new BashRenderClock(), f = createBashRenderFixture(clock);
  try {
    f.result.content = result.content as any; f.result.details = result.details; f.component.updateResult(f.result, false, true);
    let view = stripTerminalSequences(f.component.render(120).join("\n"));
    assert.ok(view.includes("Shell: start_failed")); assert.ok(view.includes("ENOENT"));
    f.result.content = [{ type: "text", text: "User refused this request. Obtain fresh approval." }];
    f.result.details = { shellExecution: { ...readShellExecution(result.details), executionStatus: "not_executed" } };
    f.component.updateResult(f.result, false, true);
    view = stripTerminalSequences(f.component.render(120).join("\n"));
    assert.ok(view.includes("Shell: not_executed")); assert.ok(view.includes("User refused this request"));
    const analyses = f.bashMetrics.failureAnalyses;
    for (let index = 0; index < 100; index++) f.component.render(index % 2 ? 100 : 120);
    assert.equal(f.bashMetrics.failureAnalyses, analyses);
  } finally { assert.ok(Object.values(f.dispose()).every(value => value === 0)); clock.dispose(); assert.equal(clock.pending, 0); }
});

test("N3 generated exit footer cannot hide an unrecognized compiler diagnostic", async () => {
  const result = await run("process.stderr.write('undefined reference to fixture_symbol\\n');process.exitCode=1");
  const clock = new BashRenderClock(), f = createBashRenderFixture(clock);
  try {
    f.result.content = result.content as any; f.result.details = result.details; f.component.updateResult(f.result, false, result.isError);
    const view = stripTerminalSequences(f.component.render(120).join("\n"));
    assert.ok(view.includes("Command exited with code 1"), view); assert.ok(view.includes("undefined reference to fixture_symbol"), view);
    assert.equal(view.includes("Output: Command exited"), false);
  } finally { assert.ok(Object.values(f.dispose()).every(value => value === 0)); clock.dispose(); }
});

test("N3 historical failed TUI results keep producer status cached across resize; body remains diagnostic data", async t => {
  const result = await run("process.stdout.write('TypeError: fixture\\nCommand exited with code 0');process.exitCode=23");
  const clock = new BashRenderClock(), f = createBashRenderFixture(clock);
  const profiler = process.env.SP_SHELL_FACTS_PROFILE === "1" ? new InspectorSession() : undefined;
  let heapBefore = 0, sampledBytes = 0;
  const allocationSites: { bytes: number; function: string; url: string; line: number }[] = [];
  try {
    f.result.content = result.content as any; f.result.details = result.details; f.component.updateResult(f.result, false, true);
    const analyses = f.bashMetrics.failureAnalyses;
    if (profiler) { global.gc?.(); heapBefore = process.memoryUsage().heapUsed; profiler.connect(); await profiler.post("HeapProfiler.startSampling", { samplingInterval: 8192, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true }); }
    for (const width of [80, 100, 120, 80]) {
      const view = stripTerminalSequences(f.component.render(width).join("\n"));
      assert.match(view, /Shell: command_failed; exit=23/); assert.match(view, /Output: TypeError/); assert.doesNotMatch(view, /Command exited with code 0/);
    }
    if (profiler) {
      for (let n = 0; n < 20000; n++) f.component.render(n % 4 === 0 ? 80 : n % 4 === 1 ? 100 : 120);
      const { profile } = await profiler.post("HeapProfiler.stopSampling");
      const nodes = [profile.head];
      while (nodes.length) {
        const node = nodes.pop()!; sampledBytes += node.selfSize;
        if (node.selfSize) allocationSites.push({ bytes: node.selfSize, function: node.callFrame.functionName, url: node.callFrame.url, line: node.callFrame.lineNumber + 1 });
        for (const child of node.children) nodes.push(child);
      }
      allocationSites.sort((left, right) => right.bytes - left.bytes);
      profile.head.children.length = 0;
      const samples = (profile as typeof profile & { samples?: unknown[] }).samples;
      if (samples) samples.length = 0;
    }
    assert.equal(f.bashMetrics.failureAnalyses, analyses);
    const facts = f.result.details.shellExecution as ShellExecutionFacts;
    facts.started = false; facts.executionStatus = "not_executed"; facts.sideEffects = "none"; facts.retryGuidance = "fresh_request";
    facts.termination = "not_started"; facts.exitCode = null;
    f.component.updateResult(f.result, false, true);
    const view = stripTerminalSequences(f.component.render(100).join("\n")); assert.match(view, /Shell: not_executed/); assert.doesNotMatch(view, /Took|Elapsed/);
  } finally {
    const released = f.dispose(); assert.ok(Object.values(released).every(value => value === 0)); clock.dispose();
    if (profiler) {
      profiler.disconnect(); await new Promise<void>(resolve => setImmediate(resolve)); global.gc?.();
      t.diagnostic(JSON.stringify({ benchmark: "shell-facts-real-result-render", node: process.version, renders: 20000, sampledBytes,
        sampledBytesPerRender: sampledBytes / 20000, allocationSites: allocationSites.slice(0, 8), heapBefore, heapAfterRelease: process.memoryUsage().heapUsed, repeatedFailureAnalyses: 0, released, pendingTimers: clock.pending }));
    }
  }
});
