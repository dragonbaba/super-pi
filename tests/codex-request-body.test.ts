import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import { zstdDecompressSync } from "node:zlib";
import { createHash } from "node:crypto";
import { createOpenAICodexTransportOwner, buildOpenAICodexRequestBody } from "../packages/ai/src/api/openai-codex-responses.ts";
import { isRequestBodyTooLarge } from "../packages/ai/src/utils/request-body-size.ts";
import { codexModel, codexToken, sseFrames, textEvents } from "./helpers/responses-sse-fixture.ts";
import type { TestContext } from "node:test";
import { persistentDeadline, ultraStep } from "../packages/ai/src/codex-modes.ts";
import { InMemoryCredentialStore } from "../packages/ai/src/auth/credential-store.ts";
import type { Context, Model } from "../packages/ai/src/types.ts";
import { ModelRuntime } from "../packages/coding-agent/src/core/model-runtime.ts";
import { alphaHeadless, alphaModelRuntime, ALPHA_MODEL } from "./helpers/alpha-session.ts";
import { CodemodeController } from "../packages/coding-agent/src/core/codemode.ts";

const artifact={type:"compaction",encrypted_content:"wire-artifact"};
const replacement = { checkpointId: "saved", scope: "fixture", items: [artifact], version: 2 as const, reservedTokens: 1 };
const compactEvents=[{type:"response.output_item.done",output_index:0,item:artifact},{type:"response.completed",response:{id:"compacted",status:"completed",output:[artifact]}}];
function sockets(t:TestContext, reply?: (sequence: number) => unknown[], compactionReply: unknown[] = compactEvents){
  const original=globalThis.WebSocket,frames:string[]=[],bodies:any[]=[],instances:Socket[]=[];
  let mode:"success"|"hold"|"size"|"network"|"missing-id"|"limit"|"late-limit"|"late-missing-id"|"after-output-size"="success";
  let responseHeaders: Record<string,string> | undefined;
  class Socket {
    readonly handshake: Headers;
    closeReason?: string;
    readyState=0;readonly listeners=new Map<string,Set<(event:any)=>void>>();
    constructor(_url: string, init: { headers: Record<string,string> }){this.handshake=new Headers(init.headers);instances.push(this);queueMicrotask(()=>{this.readyState=1;this.emit("open",{});});}
    addEventListener(type:string,listener:(event:any)=>void){let set=this.listeners.get(type);if(!set)this.listeners.set(type,set=new Set());set.add(listener);}
    removeEventListener(type:string,listener:(event:any)=>void){this.listeners.get(type)?.delete(listener);}
    emit(type:string,event:any){for(const listener of this.listeners.get(type)??[])listener(event);}
    send(frame:string){
      frames.push(frame);const body=JSON.parse(frame);bodies.push(body);
      queueMicrotask(()=>{
        if(mode==="hold")return;
        if(mode==="size"||mode==="after-output-size"){
          if(mode==="after-output-size")this.emit("message",{data:JSON.stringify(textEvents()[0])});
          this.readyState=3;this.emit("close",{code:1009,reason:"message too big",wasClean:true});return;
        }
        if(mode==="network"){this.emit("error",new Error("synthetic network error"));return;}
        if(mode!=="success"){
          if(mode.startsWith("late-"))this.emit("message",{data:JSON.stringify(textEvents()[0])});
          const code=mode.endsWith("limit")?"websocket_connection_limit_reached":"previous_response_not_found";
          mode="success";this.emit("message",{data:JSON.stringify({type:"error",code,message:code})});return;
        }
        const events=body.input?.some((item:any)=>item.type==="compaction_trigger")?compactionReply:reply?.(frames.length) ?? textEvents();
        if(responseHeaders)this.emit("message",{data:JSON.stringify({type:"response.metadata",headers:responseHeaders})});
        for(const event of events)this.emit("message",{data:JSON.stringify(event)});
      });
    }
    close(_code?:number,reason?:string){this.closeReason=reason;this.readyState=3;}
  }
  globalThis.WebSocket=Socket as unknown as typeof WebSocket;
  t.after(()=>{globalThis.WebSocket=original;});
  return {frames,bodies,instances,metadata(headers: Record<string,string>){responseHeaders=headers;},mode(next:typeof mode){mode=next;}};
}

const model={...codexModel,contextWindow:1000000};
const context={messages:[{role:"user" as const,content:"synthetic 中文😀 "+"x".repeat(32768),timestamp:0}]};
function success():Response{return new Response(sseFrames(textEvents()),{headers:{"content-type":"text/event-stream"}});}

test("every built-in Codex route replaces on the same WS without a compaction ID, resumes from the new reply and compacts again", async t => {
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const noId = [compactEvents[0], { type: "response.completed", response: { status: "completed", output: [artifact] } }];
  const f = sockets(t, n => {
    const events = structuredClone(textEvents()) as any[];
    events[0].item.id = events[2].item.id = "msg_" + n;
    events.at(-1).response.id = "normal_" + n;
    return events;
  }, noId);
  const models = runtime.getModels().filter(m => m.api === "openai-codex-responses") as Model<"openai-codex-responses">[];
  assert.ok(models.some(m => !m.id.includes("astra")));
  for (const target of models) {
    const owner = createOpenAICodexTransportOwner();
    try {
      const before = f.instances.length;
      const options = { apiKey: codexToken(), sessionId: "fixture-" + target.id, transport: "websocket-cached" as const,
        codexRemoteCompaction: true, maxRetries: 0, fetch: async () => { throw Error("unexpected HTTP"); } };
      const current: Context = { messages: [{role:"user",content:"start",timestamp:1}] };
      const first = await owner.stream(target, current, options).result();
      assert.equal(first.stopReason, "stop", first.errorMessage);
      current.messages.push(first);
      for (let generation = 1; generation <= 2; generation++) {
        const preview = buildOpenAICodexRequestBody(target, current, options, options.sessionId);
        const compact = await owner.compact(target, preview, options);
        assert.deepEqual(compact.compactionItem, artifact);
        assert.match(f.bodies.at(-1).previous_response_id, /^normal_/);
        current.responsesHistory = { ...replacement, checkpointId: "generation-" + generation };
        current.messages = [{role:"user",content:"next",timestamp:2}];
        current.systemPrompt = "Updated instructions " + generation;
        current.tools = [{ name: "tool" + generation, description: "synthetic", parameters: Type.Object({}) }];
        const reply = await owner.stream(target, current, options).result();
        assert.equal(reply.stopReason, "stop", reply.errorMessage);
        assert.equal(reply.codexRequestTrace?.fullReason, "compaction-replacement");
        const body = f.bodies.at(-1);
        assert.equal(body.previous_response_id, undefined);
        assert.equal(body.input.filter((item: any) => item.type === "compaction").length, 1);
        assert.equal(f.instances.length, before + 1, "no reconnect for changed settings");
        current.messages.push(reply, {role:"user",content:"follow",timestamp:3});
        const follow = await owner.stream(target, current, options).result();
        assert.equal(follow.stopReason, "stop", follow.errorMessage);
        assert.equal(f.bodies.at(-1).previous_response_id, reply.responseId);
        assert.equal(f.bodies.at(-1).input.length, 1);
        current.messages.push(follow);
      }
    } finally { await owner.dispose(); }
  }
  t.diagnostic("Codex WS routes " + models.length);
});

for (const transport of ["websocket-cached", "sse"] as const) for (const grammar of [true, false]) {
  test(`post-compaction ${transport} preserves ${grammar ? "custom" : "function"} call boundaries and result format`, async t => {
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
    const model = runtime.getModels().find(m => m.api === "openai-codex-responses" && (m as Model<"openai-codex-responses">).compat?.supportsOpenAIGrammarTools) as Model<"openai-codex-responses">;
    assert.ok(model);
    const owner = createOpenAICodexTransportOwner();
    const code = new CodemodeController(() => {});
    t.after(() => code.close());
    t.after(() => owner.dispose());
    const item = grammar
      ? { type: "custom_tool_call", name: "codemode", id: "ctc_1", call_id: "call_1", input: "text(42)" }
      : { type: "function_call", name: "plain", id: "fc_1", call_id: "call_1", arguments: "{}", status: "completed" };
    const events = [
      { type: "response.output_item.added", output_index: 0, item: grammar ? {...item, input: ""} : {...item, arguments: ""} },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "ordinary", status: "completed", output: [item] } },
    ];
    const f = sockets(t, n => n === 1 ? events : textEvents());
    const bodies: any[] = transport === "sse" ? [] : f.bodies;
    const options = { transport, apiKey: codexToken(), sessionId: "pairs", codexRemoteCompaction: true, maxRetries: 0,
      fetch: async (_: unknown, init?: RequestInit) => {
        const raw = init!.body!;
        const body = JSON.parse(typeof raw === "string" ? raw : zstdDecompressSync(raw as Uint8Array).toString());
        bodies.push(body);
        return new Response(sseFrames(body.input.some((i: any) => i.type === "compaction_trigger") ? compactEvents :
          bodies.length === 1 ? events : textEvents()), {headers: {"content-type":"text/event-stream"}});
      } };
    const context: Context = { messages: [{role:"user",content:"next",timestamp:1}], responsesHistory: replacement,
      tools: [grammar ? code.definition : { name: "plain", description: "fixture", parameters: Type.Object({}) }] };
    const reply = await owner.stream(model, context, options).result();
    assert.equal(reply.stopReason, "toolUse", reply.errorMessage);
    const call = reply.content[0];
    assert.ok(call.type === "toolCall");
    context.messages.push(JSON.parse(JSON.stringify(reply)), {role:"toolResult", toolCallId:call.id, toolName:call.name,
      content:[{type:"text",text:"42"}], isError:false, timestamp:2});
    const preview = buildOpenAICodexRequestBody(model, context, options, options.sessionId);
    const replay = preview.input!.at(-2) as any;
    assert.equal(replay.type, item.type);
    assert.equal(replay.id, item.id);
    if (grammar) assert.equal(replay.input, item.input);
    else assert.equal(replay.status, "completed");
    const follow = await owner.stream(model, context, options).result();
    assert.equal(follow.stopReason, "stop", follow.errorMessage);
    const second = bodies[1];
    assert.equal(second.previous_response_id, transport === "sse" ? undefined : "ordinary");
    assert.equal(second.input.at(-1).type, item.type + "_output");
    assert.equal(second.input.at(-1).output, "42");
    context.messages.push(follow);
    const result = await owner.compact(model, buildOpenAICodexRequestBody(model, context, options, options.sessionId), options);
    assert.deepEqual(result.compactionItem, artifact);
    assert.equal(bodies.length, 3);
  });
}

test("Swarm yields a paired result before a private wake or user interjection on Codex continuation", async t => {
  const item = { type: "function_call", name: "swarm", id: "fc_wait", call_id: "call_wait", arguments: '{"action":"wait"}', status: "completed" };
  const f = sockets(t, n => n === 1 ? [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_wait", status: "completed", output: [item] } },
  ] : textEvents());
  const options = { apiKey: codexToken(), sessionId: "swarm", transport: "websocket-cached" as const, maxRetries: 0 };
  const ctx: Context = { messages: [{ role: "user", content: "inspect", timestamp: 1 }],
    tools: [{ name: "swarm", description: "fixture", parameters: Type.Object({ action: Type.String() }) }] };
  const owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const first = await owner.stream(model, ctx, options).result();
  const call = first.content[0];
  assert.ok(call.type === "toolCall");
  ctx.messages.push(first, { role: "toolResult", toolCallId: call.id, toolName: call.name,
    content: [{ type: "text", text: '{"waiting":true}' }], isError: false, timestamp: 2 },
    { role: "user", content: "Private Swarm status", timestamp: 3 });
  const second = await owner.stream(model, ctx, options).result();
  assert.equal(second.stopReason, "stop", second.errorMessage);
  assert.equal(f.bodies[1].previous_response_id, "resp_wait");
  assert.deepEqual(f.bodies[1].input.map((i: any) => i.call_id ?? i.role), ["call_wait", "user"]);
  assert.equal(f.bodies[1].input[0].type, "function_call_output");
  assert.deepEqual(f.bodies[1].input[1].content, [{ type: "input_text", text: "Private Swarm status" }]);
  const fresh = createOpenAICodexTransportOwner();
  t.after(() => fresh.dispose());
  ctx.messages[3] = { role: "user", content: "interjection", timestamp: 4 };
  const full = await fresh.stream(model, ctx, options).result();
  assert.equal(full.stopReason, "stop", full.errorMessage);
  assert.equal(f.bodies[2].previous_response_id, undefined);
  assert.deepEqual(f.bodies[2].input.filter((i: any) => i.call_id).map((i: any) => [i.type, i.call_id]),
    [["function_call", "call_wait"], ["function_call_output", "call_wait"]]);
  assert.deepEqual(f.bodies[2].input.at(-1).content, [{ type: "input_text", text: "interjection" }]);
});

test("a failed save leaves no orphan boundary, committed SSE replay verifies the artifact after hooks", async t => {
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const opts = { apiKey: codexToken(), sessionId: "save-gap", transport: "websocket-cached" as const,
    codexRemoteCompaction: true, maxRetries: 0 };
  const first = await owner.stream(model, context, opts).result();
  const plain: Context = { messages: [...context.messages, first] };
  await owner.compact(model, buildOpenAICodexRequestBody(model, plain, opts, opts.sessionId), opts);
  const next = await owner.stream(model, plain, opts).result();
  assert.equal(next.stopReason, "stop", next.errorMessage);
  assert.equal(f.bodies.at(-1).previous_response_id, undefined);
  let sent = 0;
  const committed = { ...plain, responsesHistory: replacement };
  const sse = { ...opts, transport: "sse" as const, fetch: async () => { sent++; return success(); } };
  for (const mutation of ["missing", "duplicate", "tamper", "oldId"]) {
    const result = await owner.stream(model, committed, { ...sse, onPayload: (body: any) => {
      if (mutation === "missing") body.input.shift();
      if (mutation === "duplicate") body.input.push({ ...artifact, encrypted_content: "other" });
      if (mutation === "tamper") body.input[0].encrypted_content = "modified";
      if (mutation === "oldId") body.previous_response_id = "compacted";
    } }).result();
    assert.match(result.errorMessage!, /post-compaction continuation/);
  }
  assert.equal(sent, 0);
  assert.equal((await owner.stream(model, committed, sse).result()).stopReason, "stop");
  assert.equal(sent, 1);
});

test("native Astra retains CodeMode pairs and cache identity over 32 turns, reconnect and compaction", async t => {
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const model = runtime.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
  assert.equal(model.api, "openai-codex-responses");
  const code = new CodemodeController(() => {});
  const owner = createOpenAICodexTransportOwner();
  t.after(() => code.close());
  t.after(() => owner.dispose());
  const f = sockets(t, sequence => {
    const tool = sequence % 2 === 1;
    const item = tool
      ? { type: "custom_tool_call", id: "ctc_" + sequence, call_id: "call_" + sequence, name: "codemode", input: "text(" + sequence + ")" }
      : { type: "message", id: "msg_" + sequence, role: "assistant", content: [{ type: "output_text", text: "done", annotations: [] }] };
    return [
      { type: "response.output_item.added", output_index: 0, item: tool ? { ...item, input: "" } : { ...item, content: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_" + sequence, status: "completed", output: [item] } },
    ];
  });
  const observed: number[] = [];
  const options = { apiKey: codexToken(), sessionId: "astra-long", transport: "websocket-cached" as const,
    codexRemoteCompaction: true, maxRetries: 0, onRequestBodyBytes(bytes: number) { observed.push(bytes); },
    fetch: async () => { throw new Error("unexpected HTTP replay"); } };
  const systemPrompt = "Synthetic stable instructions 中文\n".repeat(512);
  const history: Context = { systemPrompt, messages: [], tools: [code.definition] };
  for (let turn = 0; turn < 32; turn++) {
    const sequence = turn * 2 + 1;
    history.messages.push({ role: "user", content: "Request " + turn, timestamp: sequence });
    const request = await owner.stream(model, history, options).result();
    assert.equal(request.stopReason, "toolUse", request.errorMessage);
    const call = request.content[0];
    assert.ok(call?.type === "toolCall");
    assert.equal(call.name, "codemode");
    assert.equal(call.arguments.code, "text(" + sequence + ")");
    history.messages.push(request, { role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false,
      content: [{ type: "text", text: "result " + sequence + " 中文 " + "x".repeat(1024) }], timestamp: sequence });
    // Cut the connection with a tool call outstanding. The full reconstruction
    // must carry each historical pair, including this latest result, exactly once.
    if (turn === 15) f.instances[0]!.close();
    const answer = await owner.stream(model, history, options).result();
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
    history.messages.push(answer);
    const output = f.bodies.at(-1).input.at(-1);
    assert.equal(output.type, "custom_tool_call_output");
    assert.equal(output.call_id, "call_" + sequence);
    assert.ok(JSON.stringify(output.output).includes("result " + sequence + " 中文"));
  }
  assert.equal(f.instances.length, 2);
  assert.equal(f.frames.length, 64);
  for (let index = 0; index < f.bodies.length; index++) {
    const body = f.bodies[index];
    assert.equal(body.prompt_cache_key, options.sessionId);
    assert.deepEqual(body.tools, f.bodies[0].tools);
    assert.equal(body.tools[0].name, "codemode");
    if (index === 0 || index === 31) {
      assert.equal(body.previous_response_id, undefined);
      assert.deepEqual(body.input[0], { role: "developer", content: systemPrompt });
      const pairs = body.input.filter((item: any) => item.call_id).map((item: any) => [item.type, item.call_id]);
      const expected = [];
      for (let id = 1; id <= index; id += 2) expected.push(["custom_tool_call", "call_" + id], ["custom_tool_call_output", "call_" + id]);
      assert.deepEqual(pairs, expected);
    } else {
      assert.equal(body.previous_response_id, "resp_" + index);
      assert.equal(body.input.length, 1);
      if (index % 2 === 0) assert.equal(body.input[0].role, "user");
    }
  }
  const payload = buildOpenAICodexRequestBody(model, history, options, options.sessionId);
  assert.deepEqual((await owner.compact(model, payload, options)).compactionItem, artifact);
  assert.equal(f.bodies.at(-1).previous_response_id, "resp_64");
  const next = { role: "user" as const, content: "After compaction", timestamp: 1 };
  const resumed: Context = { ...history, messages: [next], responsesHistory: replacement };
  const continued = await owner.stream(model, resumed, options).result();
  assert.equal(continued.stopReason, "stop", continued.errorMessage);
  assert.equal(f.bodies.at(-1).previous_response_id, undefined);
  assert.deepEqual(f.bodies.at(-1).input, [{ role: "developer", content: systemPrompt }, artifact, { role: "user", content: [{type:"input_text",text:next.content}] }]);
  assert.equal(f.frames.length, 66);
  for (const body of f.bodies.slice(64)) {
    assert.equal(body.prompt_cache_key, options.sessionId);
    assert.deepEqual(body.tools, f.bodies[0].tools);
  }
  assert.deepEqual(observed, f.frames.map(frame => Buffer.byteLength(frame)));
  t.diagnostic(JSON.stringify({ frames: f.frames.length, initialBytes: observed[0], reconnectBytes: observed[31],
    compactionBytes: observed[64], resumedBytes: observed[65] }));
  await owner.dispose();
  for (const value of Object.values(owner.diagnostics)) assert.equal(value, 0);
  for (const socket of f.instances) for (const listeners of socket.listeners.values()) assert.equal(listeners.size, 0);
});

test("Ultra uses xhigh and delegates only with an available direct subagent tool", async t => {
  const rt = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const model = rt.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const options = { apiKey: codexToken(), sessionId: "ultra", transport: "websocket-cached" as const,
    codexMode: "ultra" as const, maxRetries: 0, fetch: async () => { throw new Error("unexpected HTTP"); } };
  const context: Context = { systemPrompt: "stable", messages: [{ role: "user", content: "review", timestamp: 1 }] };
  const solo = buildOpenAICodexRequestBody(model, context, options, options.sessionId);
  assert.equal(solo.reasoning?.effort, "xhigh");
  assert.doesNotMatch(JSON.stringify(solo), /ultra_mode/);
  context.tools = [{ name: "subagent", description: "delegate", parameters: Type.Object({ task: Type.String() }) }];
  const disabled = buildOpenAICodexRequestBody(model, context, { ...options, toolChoice: "none" }, options.sessionId);
  assert.doesNotMatch(JSON.stringify(disabled), /ultra_mode/);
  const reply = await owner.streamSimple(model, context, options).result();
  assert.equal(reply.stopReason, "stop", reply.errorMessage);
  assert.equal(reply.providerThinkingLevel, "xhigh");
  assert.equal(reply.codexUltraDelegation, true);
  const initial = f.bodies[0], guidance = initial.input.at(-1);
  assert.equal(initial.reasoning.effort, "xhigh");
  assert.equal(initial.tools[0].name, "subagent");
  assert.equal(guidance.role, "developer");
  assert.match(guidance.content[0].text, /proactively delegate.*permissions/);
  context.messages.push(reply, { role: "user", content: "next", timestamp: 2 });
  const ordinary = await owner.streamSimple(model, context, { ...options, codexMode: undefined, reasoning: "xhigh" }).result();
  assert.equal(ordinary.stopReason, "stop", ordinary.errorMessage);
  assert.equal(ordinary.codexUltraDelegation, undefined);
  assert.equal(f.bodies[1].previous_response_id, "resp_1");
  assert.deepEqual(f.bodies[1].input.map((item: any) => item.role), ["user"]);
  const replaced = buildOpenAICodexRequestBody(model, { ...context, responsesHistory: replacement },
    { ...options, codexMode: "persistent" }, options.sessionId);
  assert.ok(replaced.input!.some(item => JSON.stringify(item) === JSON.stringify(guidance)));
  assert.deepEqual((replaced.input as any[]).at(-2), { type: "configuration_update", reasoning: { effort: "disabled" } });
  assert.match((replaced.input!.at(-1) as any).content[0].text, /^<persistent_mode>/);
  const patched = buildOpenAICodexRequestBody(model, { ...context, messages: [], responsesHistory: replacement }, options, options.sessionId);
  assert.deepEqual(patched.input, [initial.input[0], artifact, guidance]);
});

test("Ultra respects final payload tool visibility and restores delegation on the next eligible step", async t => {
  const rt = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const model = rt.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const context: Context = { tools: [{ name: "subagent", description: "delegate", parameters: Type.Object({}) }], messages: [] };
  for (const change of ["remove", "disable", "defer", "other", "note", "allow", "required", "exclude", "deferred-list", "keep"]) {
    context.messages.push({ role: "user", content: change, timestamp: Date.now() });
    const reply = await owner.streamSimple(model, context, { apiKey: codexToken(), sessionId: "ultra-hook",
      transport: "websocket-cached", codexMode: "ultra", maxRetries: 0, onPayload: (payload: any) => {
        if (change === "remove") return { ...payload, tools: [] };
        if (change === "disable") payload.tool_choice = "none";
        if (change === "defer") payload.tools[0].defer_loading = true;
        if (change === "other") payload.tool_choice = { type: "function", name: "read" };
        if (["allow", "required", "exclude", "deferred-list"].includes(change)) {
          payload.tool_choice = { type: "allowed_tools", mode: change === "required" ? "required" : "auto",
            tools: [{ type: "function", name: "read" }] };
          if (change !== "exclude") payload.tool_choice.tools.push({ type: "function", name: "subagent" });
          if (change === "deferred-list") payload.tools[0].defer_loading = true;
        }
        if (change === "note") {
          payload.tools = [];
          payload.input.push({ role: "developer", content: "custom note" });
        }
      } }).result();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    const eligible = ["keep", "allow", "required"].includes(change);
    assert.equal(reply.codexUltraDelegation, eligible, change);
    const input = f.bodies.at(-1).input;
    if (change === "note") {
      assert.equal(input.at(-1).content, "custom note");
      assert.equal(input.at(-2).role, "user");
    } else assert.equal(input.at(-1).role, eligible ? "developer" : "user");
    context.messages.push(reply);
  }
});

test("Persistent survives trailing developer notes, clock restoration and deliberate removal", async t => {
  const rt = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const model = rt.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const context: Context = { systemPrompt: "stable", messages: [] };
  const started = Date.now() - 1000;
  const notes = [{ role: "developer", content: "first" }, { role: "developer", content: "second" }];
  for (const step of ["full", "clock", "patch", "remove", "recover"]) {
    const user = { role: "user" as const, content: step, timestamp: Date.now() };
    if (step === "patch") { context.messages = []; context.responsesHistory = replacement; }
    context.messages.push(user);
    const reply = await owner.streamSimple(model, context, { apiKey: codexToken(), sessionId: "persistent-hook",
      transport: "websocket-cached", codexMode: "persistent", codexTurnStartedAt: started, maxRetries: 0,
      onPayload: (body: any) => {
        if (step === "remove") body.input.pop();
        body.input.push(...notes);
      } }).result();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    const input = f.bodies.at(-1).input;
    assert.deepEqual(input.slice(-2), notes, step);
    const current = input.at(-3);
    if (step === "remove") {
      assert.equal(current.role, "user");
      assert.equal(reply.codexPersistentDeadline, undefined);
      assert.equal(reply.codexPersistentClockOnly, undefined);
    } else {
      assert.equal(reply.codexPersistentDeadline, started + 86_400_000, step);
      assert.equal(!!reply.codexPersistentClockOnly, step === "clock", step);
      assert.match(current.content[0].text, step === "clock" ? /^<current_time_reminder>/ : /^<persistent_mode>/);
      if (step === "patch") assert.deepEqual(input.slice(0, -3), [{ role: "developer", content: "stable" },
        artifact, { role: "user", content: [{type:"input_text",text:user.content}] }]);
    }
    context.messages.push(reply);
  }
});

test("replacement history keeps current Ultra guidance exactly once", async () => {
  const rt = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const model = rt.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
  const body = buildOpenAICodexRequestBody(model, { responsesHistory: replacement, messages: [{role:"user", content:"next",timestamp:1}],
    tools: [{name:"subagent",description:"delegate",parameters:Type.Object({})}] }, {codexMode:"ultra"}, "ultra");
  assert.deepEqual(body.input!.at(-1), ultraStep());
  assert.deepEqual(body.input![0], artifact);
  assert.equal(body.input!.length, 3);
});

test("Persistent survives a full agent turn and a journal round trip without changing the global default", async t => {
  const rt = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const model = rt.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const headless = await alphaHeadless(alphaModelRuntime((_model, context, options) =>
    owner.streamSimple(model, context, { ...options, apiKey: codexToken(), transport: "websocket-cached",
      maxRetries: 0, fetch: async () => { throw new Error("no HTTP"); } })));
  t.after(() => headless.release());
  const { session } = headless;
  await session.setModel(model);
  const original = session.settingsManager.getDefaultThinkingLevel();
  session.setThinkingLevel("persistent");
  await session.prompt("single answer");
  assert.equal(f.frames.length, 1);
  assert.equal(f.bodies[0].reasoning.effort, "disabled");
  const journal = session.sessionManager.buildSessionContext();
  assert.equal(journal.thinkingLevel, "persistent");
  const message = journal.messages.at(-1);
  assert.ok(message?.role === "assistant" && message.codexPersistentDeadline);
  assert.equal(session.settingsManager.getDefaultThinkingLevel(), original);
  session.setThinkingLevel("ultra");
  await session.prompt("next without tools");
  const solo = session.sessionManager.buildSessionContext().messages.at(-1);
  assert.ok(solo?.role === "assistant");
  assert.equal(solo.codexUltraDelegation, false);
  assert.equal(solo.codexPersistentDeadline, undefined);
  assert.equal(solo.providerThinkingLevel, "xhigh");
  assert.ok(Number.isFinite(solo.durationMs));
  await session.setModel(ALPHA_MODEL);
  assert.equal(session.thinkingLevel, "off");
  assert.ok(!session.getAvailableThinkingLevels().includes("persistent"));
});

test("Persistent preserves the deadline and clock across deltas, reconnect, compaction, and effort changes", async t => {
  const rt = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const astra = rt.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const start = Date.now() - 1000, hour = 3_600_000;
  assert.equal(persistentDeadline(start + 12 * hour - 1, start), start + 24 * hour);
  assert.equal(persistentDeadline(start + 12 * hour, start), start + 36 * hour);
  assert.equal(persistentDeadline(start + 25 * hour, start), start + 49 * hour);
  const options = { apiKey: codexToken(), sessionId: "persistent", transport: "websocket-cached" as const,
    codexMode: "persistent" as const, codexTurnStartedAt: start, maxRetries: 0, codexRemoteCompaction: true,
    fetch: async () => { throw new Error("unexpected HTTP replay"); } };
  const context: Context = { systemPrompt: "Stable prefix", messages: [] };
  for (let i = 0; i < 3; i++) {
    context.messages.push({ role: "user", content: "step " + i, timestamp: start + i });
    if (i === 2) f.instances[0].close();
    const reply = await owner.streamSimple(astra, context, options).result();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.equal(reply.providerThinkingLevel, "disabled");
    assert.equal(reply.codexPersistentDeadline, start + 24 * hour);
    assert.equal(f.bodies[i].reasoning.effort, "disabled");
    const tail = f.bodies[i].input.at(-1);
    assert.equal(tail.role, "developer");
    assert.ok(tail.content[0].text.includes(new Date(reply.timestamp).toISOString()));
    assert.ok(tail.content[0].text.includes(new Date(start + 24 * hour).toISOString()));
    context.messages.push(JSON.parse(JSON.stringify(reply)));
  }
  assert.equal(f.bodies[1].previous_response_id, "resp_1");
  assert.equal(f.bodies[1].input.length, 2);
  assert.match(f.bodies[1].input.at(-1).content[0].text, /^<current_time_reminder>/);
  assert.equal(f.bodies[2].input.filter((item: any) => item.content?.[0]?.text?.startsWith("<persistent_mode>")).length, 1);
  assert.equal(f.bodies[2].previous_response_id, undefined);
  assert.deepEqual(f.bodies[2].input.slice(0, 3), f.bodies[0].input);
  // Both previews represent the same next request, even if the clock ticks between builds.
  const previewTime = Date.now() + 1000;
  t.mock.method(Date, "now", () => previewTime);
  const payload = buildOpenAICodexRequestBody(astra, context, options, options.sessionId);
  const last = context.messages.at(-1)!;
  const patched = buildOpenAICodexRequestBody(astra, { ...context, messages: [last], responsesHistory: replacement }, options, options.sessionId);
  const restored = patched.input as any[];
  assert.match(restored[2].content[0].text, /^<persistent_mode>/, "an artifact by itself does not supply a policy");
  assert.ok(restored[2].content[0].text.endsWith(f.bodies[2].input.at(-1).content[0].text));
  assert.equal(last.role === "assistant" && last.codexPersistentClockOnly, true, "journal retained the clock only");
  assert.deepEqual(restored.slice(0, 2), [payload.input![0], artifact]);
  assert.equal(restored[3].role, "assistant");
  assert.deepEqual(restored.at(-1), payload.input!.at(-1));
  assert.ok(restored.at(-1).content[0].text.includes(new Date(previewTime).toISOString()));
  assert.match(restored.at(-1).content[0].text, /^<current_time_reminder>/);
  const standard = buildOpenAICodexRequestBody(astra, context, { reasoningEffort: "medium" }, options.sessionId);
  assert.deepEqual(standard.input!.at(-1), { type: "configuration_update", reasoning: { effort: "medium" } });
  const other = { ...astra, baseUrl: "https://fixture.invalid" };
  assert.throws(() => buildOpenAICodexRequestBody(other, context, options, undefined), /native Codex/);
  const external = buildOpenAICodexRequestBody(other, context, { reasoningEffort: "high" }, undefined);
  assert.doesNotMatch(JSON.stringify(external), /persistent_mode|disabled/);
  await owner.dispose();
  for (const value of Object.values(owner.diagnostics)) assert.equal(value, 0);
});

test("Persistent renews once after sleep and reuses that budget through tool results and steering", async t => {
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const model = runtime.getModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;
  const hour = 3600000, start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const history: Context = { messages: [] };
  const options = { apiKey: codexToken(), sessionId: "late-renewal", transport: "websocket-cached" as const,
    codexMode: "persistent" as const, codexTurnStartedAt: start, maxRetries: 0 };
  for (const [offset, deadline, policy] of [[0, 24, true], [23, 47, true], [24, 47, false], [35, 59, true]] as const) {
    now = start + offset * hour;
    if (offset === 24) {
      history.messages.push({role: "toolResult", toolCallId: "call_1|fc_1", toolName: "note",
        content: [{type: "text", text: "done"}], isError: false, timestamp: now});
    } else history.messages.push({role: "user", content: "steer", timestamp: now});
    const result = await owner.streamSimple(model, history, options).result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.equal(result.codexPersistentDeadline, start + deadline * hour);
    assert.equal(f.bodies.at(-1).input.at(-1).content[0].text.startsWith("<persistent_mode>"), policy);
    if (offset === 23) {
      result.content = [{type: "toolCall", id: "call_1|fc_1", name: "note", arguments: {}}];
      result.stopReason = "toolUse";
    }
    if (offset === 24) assert.ok(f.bodies.at(-1).input.some((item: any) => item.type === "function_call_output" && item.call_id === "call_1"));
    history.messages.push(result);
  }
});

const leadingDeveloperModels = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"];
for (const id of leadingDeveloperModels) test(id + " preserves stable developer instructions across full, delta and compaction requests", async t => {
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const route = { ...model, id, reasoning: true, baseUrl: "https://chatgpt.com/backend-api" };
  const base = { ...context, systemPrompt: "Stable fixture instructions" };
  const observed: { instructionsHash: string }[] = [];
  const options = { apiKey: codexToken(), transport: "websocket-cached" as const, sessionId: "placement", maxRetries: 0, codexRemoteCompaction: true,
    onEffectiveDispatch: (o: { instructionsHash: string }) => { observed.push(o); } };
  const first = await owner.stream(route, base, options).result();
  assert.equal(first.stopReason, "stop", first.errorMessage);
  const developer = { role: "developer", content: base.systemPrompt };
  assert.deepEqual(f.bodies[0].input[0], developer);
  assert.equal(f.bodies[0].instructions, "You are a helpful assistant.");
  const next = { ...base, messages: [...base.messages, first, { role: "user" as const, content: "Next", timestamp: 1 }] };
  const second = await owner.stream(route, next, options).result();
  assert.equal(second.stopReason, "stop", second.errorMessage);
  assert.equal(f.bodies[1].previous_response_id, first.responseId);
  assert.equal(f.bodies[1].input.length, 1);
  assert.equal(observed[1]!.instructionsHash, observed[0]!.instructionsHash);
  assert.equal(first.codexRequestTrace?.history, "unavailable");
  assert.deepEqual(second.codexRequestTrace, { transport: "websocket-delta", instructions: "leading-developer", history: "prefix-retained", adapterBuild: "source" });
  const rewritten = { ...next, messages: [{ ...base.messages[0]!, content: "Edited prior user message" }, ...next.messages.slice(1)] };
  const replay = await owner.stream(route, rewritten, options).result();
  assert.equal(replay.stopReason, "stop", replay.errorMessage);
  assert.deepEqual(replay.codexRequestTrace, { transport: "websocket-full", instructions: "leading-developer", history: "changed", firstChangedItem: 2, adapterBuild: "source" });
  f.instances[0]!.close();
  const reconnected = await owner.stream(route, next, options).result();
  assert.equal(reconnected.stopReason, "stop", reconnected.errorMessage);
  assert.equal(f.bodies.at(-1).previous_response_id, undefined);
  assert.deepEqual(f.bodies.at(-1).input[0], developer);
  assert.equal(f.bodies.at(-1).input.filter((item: any) => item.role === "developer").length, 1);
  assert.ok(!f.frames.some(frame => frame.includes("codexRequestTrace")), "local diagnostics never enter the provider request");
  const compactOptions = { ...options, sessionId: "placement-compaction" };
  const regular = await owner.stream(route, base, compactOptions).result();
  const compactBody = buildOpenAICodexRequestBody(route, { ...base, messages: [...base.messages, regular] }, compactOptions, compactOptions.sessionId);
  const compacted = await owner.compact(route, compactBody, compactOptions);
  assert.deepEqual(compacted.compactionItem, artifact);
  const resumedContext: Context = { ...base, messages: [{role:"user",content:"Continue",timestamp:1}], responsesHistory: replacement };
  const compatible = buildOpenAICodexRequestBody({ ...route, compat: { supportsDeveloperRole: false } }, resumedContext, options, undefined);
  assert.equal(compatible.instructions, base.systemPrompt);
  assert.deepEqual(compatible.input, [artifact, { role: "user", content: [{type:"input_text",text:"Continue"}] }]);
  const changed = await owner.stream(route, { ...resumedContext, systemPrompt: "Changed instructions" }, compactOptions).result();
  assert.equal(changed.stopReason, "stop", changed.errorMessage);
  assert.equal(f.bodies.at(-1).previous_response_id, undefined);
  assert.equal(f.bodies.at(-1).input[0].content, "Changed instructions");
  const resumed = await owner.stream(route, resumedContext, compactOptions).result();
  assert.equal(resumed.stopReason, "stop", resumed.errorMessage);
  const last = f.bodies.at(-1);
  if (last.previous_response_id) assert.deepEqual(last.input, [{ role: "user", content: "Continue" }]);
  else assert.deepEqual(last.input[0], developer);
  const other = buildOpenAICodexRequestBody({ ...route, baseUrl: model.baseUrl }, base, options, undefined);
  assert.equal(other.instructions, base.systemPrompt);
  assert.equal(buildOpenAICodexRequestBody({ ...route, reasoning: false }, base, options, undefined).instructions, base.systemPrompt);
  assert.equal(buildOpenAICodexRequestBody({ ...route, id: "legacy" }, base, options, undefined).instructions, base.systemPrompt);
});

for(const compressed of [false,true])test(`Codex SSE observes final body and JSON bytes, compressed=${compressed}`,async t=>{
  if(!compressed){const original=process.getBuiltinModule;t.mock.method(process,"getBuiltinModule",function(id:string){const module=original(id);return id==="node:zlib"?{...module,zstdCompressSync:undefined}:module;});}
  const owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());
  const observed:number[][]=[];let uploads=0;
  const result=await owner.stream(model,context,{apiKey:codexToken(),transport:"sse",maxRetries:0,
    onRequestBodyBytes:(wire,json)=>{observed.push([wire,json!]);},
    fetch:async(_url,init)=>{
      uploads++;assert.equal(observed.length,uploads,"observation precedes the attempted send");
      const zipped=new Headers(init?.headers).get("content-encoding")==="zstd";
      assert.equal(zipped,compressed);
      const json=zipped?zstdDecompressSync(init!.body as Uint8Array).toString():init!.body as string;
      assert.deepEqual(observed.at(-1),[zipped?(init!.body as Uint8Array).byteLength:Buffer.byteLength(json),Buffer.byteLength(json)]);
      return success();
    }}).result();
  assert.equal(result.stopReason,"stop",result.errorMessage);assert.equal(uploads,1);assert.equal(observed.length,1);
  assert.equal(result.codexRequestTrace?.transport, "sse"); assert.equal(result.codexRequestTrace?.history, "unavailable");
});

for(const body of [null,JSON.stringify({error:{code:"request_too_large",message:"request_too_large"}})])test(`Codex HTTP 413 is not replayed, bodyless=${body===null}`,async t=>{
  const owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());let uploads=0,observed=0;
  const result=await owner.stream(model,context,{apiKey:codexToken(),transport:"sse",maxRetries:1,
    onRequestBodyBytes:()=>{observed++;},fetch:async()=>{uploads++;return new Response(body,{status:413});}}).result();
  assert.equal(result.stopReason,"error");assert.equal(uploads,1);assert.equal(observed,1);
  assert.equal(isRequestBodyTooLarge(result),true);assert.match(result.errorMessage!,/413/);
});

test("Codex observer failure blocks SSE without transport retry",async t=>{
  const owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());let uploads=0,observed=0;
  const result=await owner.stream(model,context,{apiKey:codexToken(),transport:"sse",maxRetries:1,
    onRequestBodyBytes:()=>{observed++;throw new Error("synthetic measurement failure");},fetch:async()=>{uploads++;return success();}}).result();
  assert.equal(result.stopReason,"error");assert.equal(uploads,0);assert.equal(observed,1);
  assert.match(result.errorMessage!,/^Request preparation blocked:.*synthetic measurement failure/);
});

for(const status of [400,500])for(const field of ["code","type"] as const)test(`Codex preserves an explicit body-size ${field} with generic prose, HTTP ${status}`,async t=>{
  const owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());let uploads=0;
  const result=await owner.stream(model,context,{apiKey:codexToken(),transport:"sse",maxRetries:1,
    fetch:async()=>{uploads++;return new Response(JSON.stringify({error:{[field]:"request_too_large",message:"synthetic failure"}}),{status,headers:{"retry-after-ms":"0"}});}}).result();
  assert.equal(uploads,1);assert.equal(isRequestBodyTooLarge(result),true);assert.match(result.errorMessage!,/synthetic failure/);
  assert.doesNotMatch(result.errorMessage!,/HTTP 413/,"preserve the actual non-413 status boundary");
});

test("Codex WS counts actual full/delta frames and preserves continuation on observer failure",async t=>{
  const f=sockets(t),owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());
  const observed:number[][]=[];let rejectObserver=false,http=0;
  const options={apiKey:codexToken(),sessionId:"wire-delta",transport:"auto" as const,maxRetries:0,
    onRequestBodyBytes:(wire:number,json?:number)=>{if(rejectObserver)throw new Error("local observer failed");observed.push([wire,json!]);},
    fetch:async()=>{http++;return success();}};
  const first=await owner.stream(model,context,options).result();assert.equal(first.stopReason,"stop",first.errorMessage);
  assert.deepEqual(observed[0],[Buffer.byteLength(f.frames[0]!),Buffer.byteLength(f.frames[0]!)]);
  const next={messages:[...context.messages,first,{role:"user" as const,content:"next 中文😀",timestamp:1}]};
  rejectObserver=true;
  const rejected=await owner.stream(model,next,options).result();assert.match(rejected.errorMessage!,/^Request preparation blocked:/);
  assert.equal(f.frames.length,1);assert.equal(http,0);assert.equal(owner.diagnostics.cached,1);
  rejectObserver=false;
  const last=await owner.stream(model,next,options).result();assert.equal(last.stopReason,"stop",last.errorMessage);
  assert.equal(f.bodies[1].previous_response_id,first.responseId);assert.equal(f.bodies[1].input.length,1);
  assert.deepEqual(observed[1],[Buffer.byteLength(f.frames[1]!),Buffer.byteLength(f.frames[1]!)]);
  assert.ok(observed[1]![0]!<observed[0]![0]!);assert.equal(http,0);
});

for(const mode of ["network","size","after-output-size"] as const)test(`Codex before-output fallback measures each attempted transport: ${mode}`,async t=>{
  const f=sockets(t),owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());f.mode(mode);
  const observed:number[][]=[];let http=0;
  const result=await owner.stream(model,context,{apiKey:codexToken(),transport:"auto",maxRetries:0,
    onRequestBodyBytes:(wire,json)=>{observed.push([wire,json!]);},fetch:async(_url,init)=>{http++;assert.equal(observed.at(-1)![0],(init!.body as Uint8Array).byteLength);return success();}}).result();
  assert.equal(f.frames.length,1);assert.equal(observed[0]![0],Buffer.byteLength(f.frames[0]!));
  if(mode==="after-output-size"){
    assert.equal(result.stopReason,"error");assert.equal(http,0);assert.equal(observed.length,1);assert.equal(isRequestBodyTooLarge(result),true);
  }else{
    assert.equal(result.stopReason,"stop",result.errorMessage);assert.equal(http,1);assert.equal(observed.length,2);
    if(mode==="size")assert.ok(observed[1]![0]!<observed[0]![0]!);
  }
});

test("Codex 1009 does not replace a small delta with a larger full-history fallback",async t=>{
  const f=sockets(t),owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());let http=0;
  const largeContext={messages:[{...context.messages[0]!,content:Array.from({length:512},(_,i)=>createHash("sha256").update(String(i)).digest("hex")).join("")}]};
  const options={apiKey:codexToken(),sessionId:"wire-size-delta",transport:"auto" as const,maxRetries:0,fetch:async()=>{http++;return success();}};
  const first=await owner.stream(model,largeContext,options).result();assert.equal(first.stopReason,"stop");
  f.mode("size");
  const second=await owner.stream(model,{messages:[...largeContext.messages,first,{role:"user",content:"x",timestamp:1}]},options).result();
  assert.equal(second.stopReason,"error");assert.equal(isRequestBodyTooLarge(second),true);assert.equal(http,0);
  assert.equal(owner.getDebugStats(options.sessionId)?.sseFallbacks,0);
  assert.equal(owner.getDebugStats(options.sessionId)?.websocketFallbackActive,false);
  f.mode("success");
  const recovered=await owner.stream(model,{messages:[{role:"user",content:"smaller next request",timestamp:2}]},options).result();
  assert.equal(recovered.stopReason,"stop",recovered.errorMessage);assert.equal(http,0,"rejected size fallback must not latch SSE for the next request");
});

test("Codex missing response ID retains existing full-request recovery and measures both frames",async t=>{
  const f=sockets(t),owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());const observed:number[]=[];
  const options={apiKey:codexToken(),sessionId:"wire-missing-id",transport:"auto" as const,maxRetries:0,onRequestBodyBytes:(bytes:number)=>{observed.push(bytes);}};
  const first=await owner.stream(model,context,options).result();assert.equal(first.stopReason,"stop");f.mode("missing-id");
  const second=await owner.stream(model,{messages:[...context.messages,first,{role:"user",content:"next",timestamp:1}]},options).result();
  assert.equal(second.stopReason,"stop",second.errorMessage);assert.equal(f.frames.length,3);
  assert.equal(second.codexRequestTrace?.fullReason, "previous-response-unavailable");
  assert.deepEqual(observed,f.frames.map(frame=>Buffer.byteLength(frame)));
  assert.ok(f.bodies[1].previous_response_id);assert.equal(f.bodies[2].previous_response_id,undefined);
});

for(const transport of ["sse","auto"] as const)test(`Codex compaction meters final upload and local observer failure preserves commitment: ${transport}`,async t=>{
  const f=sockets(t),owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());let rejectObserver=false,http=0;
  const observed:number[][]=[];
  const options={apiKey:codexToken(),sessionId:"wire-compaction-"+transport,transport,maxRetries:0,codexRemoteCompaction:true,
    onRequestBodyBytes:(wire:number,json?:number)=>{if(rejectObserver)throw new Error("compaction observer failed");observed.push([wire,json!]);},
    fetch:async(_url:unknown,init?:RequestInit)=>{http++;const body=typeof init!.body==="string"?init!.body:zstdDecompressSync(init!.body as Uint8Array).toString();assert.equal(observed.at(-1)![1],Buffer.byteLength(body));return new Response(sseFrames(JSON.parse(body).input.some((item:any)=>item.type==="compaction_trigger")?compactEvents:textEvents()),{headers:{"content-type":"text/event-stream"}});}};
  const first=await owner.stream(model,context,options).result();assert.equal(first.stopReason,"stop",first.errorMessage);
  const payload=buildOpenAICodexRequestBody(model,{messages:[...context.messages,first]},options,options.sessionId) as Record<string,unknown>;
  rejectObserver=true;await assert.rejects(owner.compact(model,payload,options),/compaction observer failed/);
  assert.equal(owner.diagnostics.commitments,1);assert.equal(owner.diagnostics.consumed,0);
  assert.equal(transport==="sse"?http:f.frames.length,1);
  rejectObserver=false;assert.deepEqual((await owner.compact(model,payload,options)).compactionItem,artifact);
  assert.equal(observed.length,2);assert.equal(owner.diagnostics.consumed,1);
  if(transport==="auto"){
    const continued=await owner.stream(model,context,{...options,onPayload:body=>({...body as Record<string,unknown>,input:[artifact,{role:"user",content:[{type:"input_text",text:"after compaction"}]}]})}).result();
    assert.equal(continued.stopReason,"stop",continued.errorMessage);assert.equal(f.bodies.at(-1).previous_response_id,undefined);assert.deepEqual(f.bodies.at(-1).input[0],artifact);
    assert.equal(f.bodies.at(-1).input.length,2);assert.equal(http,0);
  }
});

for(const failure of ["network",503,401] as const)test(`Codex SSE retry policy remains bounded for ${failure}`,async t=>{
  const owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());let attempts=0,observations=0;
  const result=await owner.stream(model,context,{apiKey:codexToken(),transport:"sse",maxRetries:1,
    onRequestBodyBytes:()=>{observations++;},fetch:async()=>{
      attempts++;
      if(attempts===1){if(failure==="network")throw new TypeError("synthetic connection failure");return new Response("synthetic error",{status:failure,headers:{"retry-after-ms":"0"}});}
      return success();
    }}).result();
  assert.equal(attempts,failure===401?1:2);assert.equal(observations,attempts);
  assert.equal(result.stopReason,failure===401?"error":"stop",result.errorMessage);
});

for(const transport of ["sse","auto"] as const)for(const invalidation of ["abort","reset"] as const)test(`Codex observer ${invalidation} prevents a late ${transport} write`,async t=>{
  const f=sockets(t),owner=createOpenAICodexTransportOwner(),controller=new AbortController();t.after(()=>owner.dispose());let http=0;
  const result=await owner.stream(model,context,{apiKey:codexToken(),transport,signal:controller.signal,maxRetries:0,
    onRequestBodyBytes:()=>{if(invalidation==="abort")controller.abort();else owner.reset();},fetch:async()=>{http++;return success();}}).result();
  assert.equal(result.stopReason,"aborted");assert.equal(http,0);assert.equal(f.frames.length,0);
  await owner.dispose();assert.equal(owner.diagnostics.cached,0);assert.equal(owner.diagnostics.commitments,0);
});

test("Codex post-compaction preflight and 1009 retain the provider boundary",async t=>{
  const f=sockets(t),owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());let http=0,observations=0;
  const options={apiKey:codexToken(),sessionId:"wire-compacted-boundary",transport:"auto" as const,maxRetries:0,codexRemoteCompaction:true,
    onRequestBodyBytes:()=>{observations++;},fetch:async()=>{http++;return success();}};
  const first=await owner.stream(model,context,options).result();assert.equal(first.stopReason,"stop");
  const payload=buildOpenAICodexRequestBody(model,{messages:[...context.messages,first]},options,options.sessionId) as Record<string,unknown>;
  await owner.compact(model,payload,options);assert.equal(observations,2);
  const committed = { ...context, responsesHistory: { checkpointId: "saved", scope: "fixture", version: 2 as const, items: [artifact], reservedTokens: 1 } };
  const invalid=await owner.stream(model,committed,{...options,onPayload:b=>({...b as object,input:[]})}).result();assert.match(invalid.errorMessage!,/post-compaction continuation boundary/);
  assert.equal(observations,2,"preflight rejected before creating/sending a frame");assert.equal(owner.diagnostics.cached,1);
  const onPayload=(body:unknown)=>({...body as Record<string,unknown>,input:[artifact,{role:"user",content:[{type:"input_text",text:"after compaction"}]}]});
  const controller=new AbortController();
  const aborted=await owner.stream(model,committed,{...options,onPayload,signal:controller.signal,onRequestBodyBytes:()=>{observations++;controller.abort();}}).result();
  assert.equal(aborted.stopReason,"aborted");assert.equal(f.frames.length,2);assert.equal(owner.diagnostics.cached,1);
  f.mode("size");
  const rejected=await owner.stream(model,committed,{...options,onPayload}).result();
  assert.equal(rejected.stopReason,"stop",rejected.errorMessage);assert.equal(http,1);
  assert.equal(observations,5);assert.equal(f.bodies.at(-1).previous_response_id,undefined);assert.deepEqual(f.bodies.at(-1).input[0],artifact);
  assert.equal(owner.getDebugStats(options.sessionId)?.sseFallbacks,1);
});

test("Codex pre-send compaction observer abort preserves a reusable live commitment",async t=>{
  const f=sockets(t),owner=createOpenAICodexTransportOwner();t.after(()=>owner.dispose());
  const options={apiKey:codexToken(),sessionId:"wire-compaction-abort",transport:"auto" as const,maxRetries:0,codexRemoteCompaction:true};
  const first=await owner.stream(model,context,options).result();assert.equal(first.stopReason,"stop");
  const payload=buildOpenAICodexRequestBody(model,{messages:[...context.messages,first]},options,options.sessionId) as Record<string,unknown>;
  const controller=new AbortController();
  await assert.rejects(owner.compact(model,payload,{...options,signal:controller.signal,onRequestBodyBytes:()=>controller.abort()}),/abort/i);
  assert.equal(f.frames.length,1);assert.equal(owner.diagnostics.consumed,0);assert.equal(owner.diagnostics.commitments,1);
  assert.equal(owner.diagnostics.cached,1);assert.equal(f.instances[0]!.readyState,1);
  assert.deepEqual((await owner.compact(model,payload,options)).compactionItem,artifact);
  assert.equal(f.frames.length,2);assert.equal(f.bodies[1].previous_response_id,first.responseId);
});

for (const transport of ["auto", "sse"] as const) for (const gap of ["skip", "repair"] as const)
test(`Codex replay proof counts transformed messages for ${gap} over ${transport}`, async t => {
  const unsigned = () => {
    const events: any[] = structuredClone(textEvents());
    // No output_item.done, so the text delta has no signature.
    return [events[0], events[1], events[3]];
  };
  const wire = sockets(t, unsigned), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const options = { apiKey: codexToken(), sessionId: "cursor-" + gap, transport, maxRetries: 0, codexRemoteCompaction: true,
    fetch: async (_url: unknown, init?: RequestInit) => {
      const body = typeof init!.body === "string" ? init!.body : zstdDecompressSync(init!.body as Uint8Array).toString();
      return new Response(sseFrames(JSON.parse(body).input.some((item: any) => item.type === "compaction_trigger") ? compactEvents : unsigned()),
        {headers:{"content-type":"text/event-stream"}});
    } };
  const user = {role: "user" as const, content: "message", timestamp: 2};
  const assistant = { role: "assistant", api: model.api, model: model.id, provider: model.provider, timestamp: 1,
    stopReason: gap === "skip" ? "aborted" : "toolUse", content: [{ type: "toolCall", name: "note", id: "note|fc_note", arguments: {} }] };
  const messages: any[] = [user, assistant, user];
  const first = await owner.stream(model, {messages}, options).result();
  assert.equal(first.stopReason, "stop", first.errorMessage);
  assert.equal((first.content[0] as any).textSignature, undefined);
  messages.push(first);
  const body = buildOpenAICodexRequestBody(model, { messages }, options, options.sessionId);
  assert.equal((body.input as any[]).at(-1).id, gap === "skip" ? "msg_pi_2" : "msg_pi_4");
  if (transport === "auto") {
    const next = await owner.stream(model, {messages: [...messages, user]}, options).result();
    assert.equal(next.stopReason, "stop", next.errorMessage);
    assert.equal(wire.bodies[1].previous_response_id, first.responseId);
    assert.equal(wire.bodies[1].input.length, 1);
  } else {
    assert.deepEqual((await owner.compact(model, body, options)).compactionItem, artifact);
  }
});

test("active Codex WS keeps its original age through compaction and resumes deltas after rotation", async t => {
  const f = sockets(t, n => {
    const events = structuredClone(textEvents()) as any[];
    events[0].item.id = events[2].item.id = "msg_" + n;
    events.at(-1).response.id = "reply_" + n;
    return events;
  });
  const owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const options = { apiKey: codexToken(), sessionId: "age", transport: "websocket-cached" as const,
    codexRemoteCompaction: true, maxRetries: 0, fetch: async () => { throw Error("unexpected HTTP"); } };
  const start = Date.now(), minute = 60_000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  const current: Context = { messages: [] };
  async function turn(offset: number) {
    now = start + offset;
    current.messages.push({ role: "user", content: "turn " + offset, timestamp: now });
    const reply = await owner.stream(model, current, options).result();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    current.messages.push(reply);
    return reply;
  }
  const first = await turn(0);
  now = start + 12 * minute;
  const preview = buildOpenAICodexRequestBody(model, current, options, options.sessionId);
  assert.deepEqual((await owner.compact(model, preview, options)).compactionItem, artifact);
  assert.equal(f.bodies.at(-1).previous_response_id, first.responseId);
  current.responsesHistory = replacement;
  current.messages = [];
  let previous = await turn(12 * minute + 1);
  assert.equal(previous.codexRequestTrace?.fullReason, "compaction-replacement");
  for (const offset of [24 * minute, 36 * minute, 48 * minute, 55 * minute + 9317, 59 * minute - 1]) {
    const reply = await turn(offset);
    assert.equal(reply.codexRequestTrace?.transport, "websocket-delta", String(offset));
    assert.equal(f.bodies.at(-1).previous_response_id, previous.responseId);
    assert.equal(f.bodies.at(-1).input.length, 1);
    previous = reply;
  }
  assert.equal(f.instances.length, 1);
  const rotated = await turn(59 * minute);
  assert.equal(f.instances[0].closeReason, "connection_age_limit");
  assert.equal(rotated.codexRequestTrace?.transport, "websocket-full");
  assert.equal(rotated.codexRequestTrace?.history, "compaction");
  assert.equal(rotated.codexRequestTrace?.fullReason, "connection-age-limit");
  assert.equal(rotated.codexRequestTrace?.previousConnectionAgeMs, 59 * minute);
  assert.equal(f.bodies.at(-1).previous_response_id, undefined);
  assert.equal(f.bodies.at(-1).prompt_cache_key, options.sessionId);
  assert.deepEqual(f.bodies.at(-1).input[0], artifact);
  const follow = await turn(59 * minute + 1);
  assert.equal(follow.codexRequestTrace?.transport, "websocket-delta");
  assert.equal(follow.codexRequestTrace?.fullReason, undefined);
  assert.equal(follow.codexRequestTrace?.previousConnectionAgeMs, undefined);
  assert.equal(f.bodies.at(-1).previous_response_id, rotated.responseId);
  assert.equal(f.bodies.at(-1).input.length, 1);
  assert.equal(f.instances.length, 2);
});

test("a reply starting 25 seconds before server expiry completes once on a fresh socket", async t => {
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const options = { apiKey: codexToken(), sessionId: "near-limit", transport: "auto" as const, maxRetries: 0,
    fetch: async () => { throw Error("unexpected HTTP"); } };
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const first = await owner.stream(model, context, options).result();
  const next: Context = { messages: [...context.messages, first, { role: "user", content: "next", timestamp: 1 }] };
  now = start + 3_575_000;
  f.mode("hold");
  const pending = owner.stream(model, next, options).result();
  await new Promise(resolve => setImmediate(resolve));
  const receiving = f.instances.at(-1)!;
  const events = structuredClone(textEvents()) as any[];
  events[0].item.id = events[2].item.id = "msg_fresh";
  events.at(-1).response.id = "reply_fresh";
  receiving.emit("message", { data: JSON.stringify(events[0]) });
  f.mode("success");
  now += 25_677;
  if (receiving === f.instances[0]) {
    receiving.emit("message", { data: JSON.stringify({ type: "error", code: "websocket_connection_limit_reached",
      message: "Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue." }) });
  } else {
    for (const event of events.slice(1)) receiving.emit("message", { data: JSON.stringify(event) });
  }
  const second = await pending;
  assert.equal(second.stopReason, "stop", second.errorMessage);
  assert.equal(f.frames.length, 2);
  assert.equal(f.instances.length, 2);
  assert.equal(f.bodies[1].previous_response_id, undefined);
  assert.equal(second.codexRequestTrace?.previousConnectionAgeMs, 3_575_000);
  assert.equal(second.codexRequestTrace?.fullReason, "connection-age-limit");
  assert.notEqual(second.responseId, first.responseId);
  next.messages.push(second, { role: "user", content: "follow", timestamp: now });
  const follow = await owner.stream(model, next, options).result();
  assert.equal(follow.codexRequestTrace?.transport, "websocket-delta");
  assert.equal(f.bodies[2].previous_response_id, second.responseId);
  assert.equal(f.bodies[2].input.length, 1);
});

for (const expired of [false, true]) test("compaction retains its committed socket up to the hard limit, expired=" + expired, async t => {
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const options = { apiKey: codexToken(), sessionId: "compact-age", transport: "websocket-cached" as const,
    codexRemoteCompaction: true, maxRetries: 0, fetch: async () => { throw Error("unexpected HTTP"); } };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = await owner.stream(model, context, options).result();
  const preview = buildOpenAICodexRequestBody(model, { messages: [...context.messages, first] }, options, options.sessionId);
  now += expired ? 3_600_000 : 3_550_000;
  if (expired) {
    await assert.rejects(owner.compact(model, preview, options), /connection expired/);
    assert.equal(f.bodies.length, 1);
    assert.equal(f.instances[0].closeReason, "compaction_connection_expired");
  } else {
    assert.deepEqual((await owner.compact(model, preview, options)).compactionItem, artifact);
    assert.equal(f.bodies[1].previous_response_id, first.responseId);
  }
  assert.equal(f.instances.length, 1);
});

test("crossing the age limit does not interrupt a busy socket or lend its continuation", async t => {
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const options = { apiKey: codexToken(), sessionId: "busy-age", transport: "auto" as const, maxRetries: 0 };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = await owner.stream(model, context, options).result();
  const next = { messages: [...context.messages, first, { role: "user" as const, content: "next", timestamp: 1 }] };
  now += 3_539_999;
  f.mode("hold");
  const active = owner.stream(model, next, options).result();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.bodies[1].previous_response_id, first.responseId);
  now += 60_001;
  f.mode("success");
  const concurrent = await owner.stream(model, next, options).result();
  assert.equal(concurrent.codexRequestTrace?.fullReason, "connection-busy");
  assert.equal(f.bodies[2].previous_response_id, undefined);
  assert.equal(f.instances[0].readyState, 1);
  assert.equal(f.instances[1].readyState, 3);
  for (const event of textEvents()) f.instances[0].emit("message", { data: JSON.stringify(event) });
  assert.equal((await active).stopReason, "stop");
  const after = await owner.stream(model, next, options).result();
  assert.equal(after.codexRequestTrace?.fullReason, "connection-age-limit");
  assert.equal(f.bodies[3].previous_response_id, undefined);
  assert.equal(f.instances[0].closeReason, "connection_age_limit");
});

test("a saved checkpoint alone cannot identify why a Codex request was full", async t => {
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const options = { apiKey: codexToken(), sessionId: "saved", transport: "auto" as const, maxRetries: 0 };
  const current = { ...context, responsesHistory: replacement };
  const fresh = await owner.stream(model, current, options).result();
  assert.equal(fresh.codexRequestTrace?.fullReason, "new-connection");
  f.instances[0].readyState = 3;
  const closed = await owner.stream(model, current, options).result();
  assert.equal(closed.codexRequestTrace?.fullReason, "connection-closed");
  const changed = await owner.stream(model, current, { ...options, headers: { "x-fixture": "changed" } }).result();
  assert.equal(changed.codexRequestTrace?.fullReason, "connection-changed");
  const sse = await owner.stream(model, current, { ...options, transport: "sse", fetch: async () => success() }).result();
  assert.equal(sse.codexRequestTrace?.history, "compaction");
  assert.equal(sse.codexRequestTrace?.fullReason, undefined);
});

for (const mode of ["limit", "late-limit", "late-missing-id"] as const) {
  test("Codex WS recovery only before response output for " + mode, async t => {
    const f = sockets(t), owner = createOpenAICodexTransportOwner();
    t.after(() => owner.dispose());
    const options = { apiKey: codexToken(), sessionId: "limit", transport: "auto" as const, maxRetries: 0,
      fetch: async () => { throw Error("unexpected HTTP"); } };
    const first = await owner.stream(model, context, options).result();
    const messages = [...context.messages, first, { role: "user" as const, content: "next", timestamp: 1 }];
    f.mode(mode);
    const second = await owner.stream(model, { messages }, options).result();
    assert.equal(f.bodies[1].previous_response_id, first.responseId);
    if (mode !== "limit") {
      assert.equal(second.stopReason, "error");
      assert.equal(f.frames.length, 2);
      return;
    }
    assert.equal(second.stopReason, "stop", second.errorMessage);
    assert.equal(second.codexRequestTrace?.fullReason, "server-connection-limit");
    assert.equal(f.frames.length, 3);
    assert.equal(f.bodies[2].previous_response_id, undefined);
    assert.equal(f.instances.length, 2);
  });
}

test("Codex preserves stream-only continuation and identifies semantic changes", async t => {
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const options = { apiKey: codexToken(), sessionId: "settings", transport: "auto" as const };
  const first = await owner.stream(model, context, options).result();
  assert.equal(first.codexRequestTrace?.fullReason, "new-connection");
  const next = { messages: [...context.messages, first] };
  const second = await owner.stream(model, next, { ...options, onPayload(body) {
    return { ...body as object, stream_options: { include_usage: true } };
  } }).result();
  assert.equal(f.bodies[1].previous_response_id, first.responseId);
  const third = await owner.stream(model, { messages: [...next.messages, second] }, { ...options, temperature: 0.5 }).result();
  assert.equal(third.codexRequestTrace?.changedSetting, "temperature");
  assert.equal(f.bodies[2].previous_response_id, undefined);
});

test("Codex HTTP routing stays within one turn and cache meter preserves absent and zero", async t => {
  const owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const token = "synthetic-turn-state";
  const route = { ...model, baseUrl: "https://chatgpt.com/backend-api" };
  const received: (string | null)[] = [];
  let cached: number | undefined;
  const options = { apiKey: codexToken(), sessionId: "routing", transport: "sse" as const, codexTurnScope: {}, fetch: async (_url: unknown, init?: RequestInit) => {
    received.push(new Headers(init?.headers).get("x-codex-turn-state"));
    const events = textEvents();
    events[events.length - 1] = { type: "response.completed", response: { id: "r", status: "completed", usage: {
      input_tokens: 100, input_tokens_details: { cached_tokens: cached } } } };
    return new Response(sseFrames(events), { headers: { "x-codex-turn-state": received.length === 1 ? token : "later-value" } });
  }};
  const first = await owner.streamSimple(route, context, options).result();
  assert.equal(first.usage.cacheReadReported, false);
  cached = 0;
  const second = await owner.stream(route, context, options).result();
  assert.equal(second.usage.cacheReadReported, true);
  assert.equal(second.usage.cacheRead, 0);
  cached = 80;
  const third = await owner.stream(route, context, options).result();
  assert.equal(third.usage.cacheRead, 80);
  await owner.stream(route, context, { ...options, codexTurnScope: {} }).result();
  await owner.stream(model, context, options).result();
  await owner.stream(route, context, options).result();
  assert.deepEqual(received, [null, token, token, null, null, null]);
  assert.ok(!JSON.stringify(second).includes(token));
});

test("Codex 12h retention is explicit and restricted to supported routes", () => {
  for (const id of leadingDeveloperModels) {
    const route = { ...model, id, baseUrl: "https://chatgpt.com/backend-api" };
    const body = (m: typeof route, o: Parameters<typeof buildOpenAICodexRequestBody>[2]) => buildOpenAICodexRequestBody(m, context, o, "session");
    assert.equal(body(route, { cacheRetention: "long" }).prompt_cache_options, undefined);
    const capable = { ...route, id: "explicit-capability-fixture", compat: { supportsLongCacheRetention: true } };
    assert.deepEqual(body(capable, { cacheRetention: "long" }).prompt_cache_options, { ttl: "12h" });
    assert.deepEqual(body(capable, { env: { SP_CACHE_RETENTION: "long" } }).prompt_cache_options, { ttl: "12h" });
    for (const cacheRetention of ["none", "short"] as const)
      assert.equal(body(capable, { cacheRetention, env: { SP_CACHE_RETENTION: "long" } }).prompt_cache_options, undefined);
    assert.equal(body({ ...capable, baseUrl: model.baseUrl }, { cacheRetention: "long" }).prompt_cache_options, undefined);
    assert.equal(body({ ...route, id: "older" }, { cacheRetention: "long" }).prompt_cache_options, undefined);
  }
});

test("Codex WebSocket reconnect reuses the first server route within a turn and releases it at the next turn", async t => {
  const f = sockets(t), owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const route = { ...model, baseUrl: "https://chatgpt.com/backend-api" };
  const options = { apiKey: codexToken(), sessionId: "reconnect", codexTurnScope: {} };
  const header = "x-codex-turn-state";
  f.metadata({ "X-Codex-Turn-State": "fixture-route" });
  const first = await owner.stream(route, context, options).result();
  const next = { messages: [...context.messages, first] };
  f.metadata({ [header]: "unused-later-token" });
  const second = await owner.stream(route, next, options).result();
  assert.equal(f.bodies[1].previous_response_id, first.responseId);
  assert.equal(f.bodies[1].client_metadata[header], "fixture-route");
  assert.ok(!JSON.stringify(second).includes("fixture-route"));
  f.instances[0]!.close();
  await owner.stream(route, next, options).result();
  assert.equal(f.instances[1]!.handshake.get(header), "fixture-route");
  assert.equal(f.bodies[2].client_metadata[header], "fixture-route");
  await owner.stream(route, next, { ...options, codexTurnScope: {} }).result();
  assert.equal(f.instances[2]!.handshake.get(header), null);
  assert.equal(f.bodies[3].client_metadata, undefined);
});

for (const mode of ["plain", "observed", "session"] as const) test("SSE serializes one outbound body for " + mode, async t => {
  const owner = createOpenAICodexTransportOwner();
  t.after(() => owner.dispose());
  const original = JSON.stringify;
  let payload: any, bodies = 0, inputs = 0, observed = 0, wireHash = "", observedHash: string | undefined;
  t.mock.method(JSON, "stringify", function(value: unknown, ...args: any[]) {
    if (payload && value === payload) bodies++;
    if (payload && value === payload.input) inputs++;
    return Reflect.apply(original, JSON, [value, ...args]);
  });
  const result = await owner.stream(model, { ...context, systemPrompt: "sent instructions" }, {
    apiKey: codexToken(), transport: "sse", sessionId: mode === "session" ? "commitment" : undefined,
    onPayload(body) { payload = body; },
    fetch: async (_url, init) => {
      const sent = typeof init!.body === "string" ? init!.body : zstdDecompressSync(init!.body as Uint8Array);
      wireHash = createHash("sha256").update(sent).digest("hex");
      payload.instructions = "changed after serialization";
      return success();
    },
    onEffectiveDispatch: mode === "observed" ? observation => {
      observed++;
      observedHash = observation.requestTransformOutputHash;
    } : undefined,
  }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(bodies, 1);
  assert.equal(inputs, mode === "session" ? 1 : 0);
  assert.equal(observed, mode === "observed" ? 1 : 0);
  if (mode === "observed") assert.equal(observedHash, wireHash);
  assert.equal(owner.diagnostics.commitments, mode === "session" ? 1 : 0);
});
