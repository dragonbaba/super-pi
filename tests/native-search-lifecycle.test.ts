import assert from "node:assert/strict";
import cp from "node:child_process";
import { getEventListeners, once } from "node:events";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { rgPath } from "@vscode/ripgrep";
import { createFindTool } from "../packages/coding-agent/src/core/tools/find.ts";
import { runNativeSearch } from "../packages/coding-agent/src/core/tools/native-search-process.ts";
import { WindowsSearchJob, windowsShellJobDiagnostics } from "../packages/coding-agent/src/utils/windows-shell-job.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

test("find waits for the real search child to close before reporting cancellation", async t => {
  const owner = createOwnedTaskFixture("find-cancel-");
  t.after(owner.cleanup);
  const bin = join(owner.root, "bin"), cwd = join(owner.root, "project");
  mkdirSync(bin); mkdirSync(cwd);
  const executable = join(bin, process.platform === "win32" ? "fd.exe" : "fd");
  copyFileSync(rgPath, executable);
  const controller = new AbortController();
  const original = cp.spawn, oldAgent = process.env.SP_CODING_AGENT_DIR;
  process.env.SP_CODING_AGENT_DIR = owner.root;
  let closed = false, completion: Promise<unknown> | undefined;
  cp.spawn = ((exe: string, args: string[], options: cp.SpawnOptions) => {
    if (args[0] !== "--glob") return original(exe, args, options);
    const child = original(process.execPath, ["-e", "setTimeout(()=>{}, 3000)"], options);
    child.once("close", () => { closed = true; });
    completion = once(child, "close");
    child.once("spawn", () => controller.abort());
    return child;
  }) as typeof cp.spawn;
  syncBuiltinESMExports();
  try {
    await assert.rejects(createFindTool(cwd).execute("find", { pattern: "*" }, controller.signal), /Operation aborted/);
    assert.equal(closed, true);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally {
    cp.spawn = original; syncBuiltinESMExports();
    if (oldAgent === undefined) delete process.env.SP_CODING_AGENT_DIR; else process.env.SP_CODING_AGENT_DIR = oldAgent;
    await completion;
  }
});

const winJob = process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64");

test("short searches, errors and subsequent launches retain their own outcomes", async t => {
  const owner = createOwnedTaskFixture("rg-short-");
  t.after(owner.cleanup);
  writeFileSync(join(owner.root, "input"), "match\n".repeat(5));
  const initial = windowsShellJobDiagnostics();
  const run = (pattern: string, line: (value: string) => void | boolean) =>
    runNativeSearch("ripgrep", rgPath, ["--no-config", "--", pattern, "input"], owner.root, undefined, undefined, line);
  assert.equal((await run("absent", () => {})).code, 1);
  assert.equal(windowsShellJobDiagnostics().cleanupChecks, initial.cleanupChecks);
  assert.match((await run("[", () => {})).stderr, /regex parse error/);
  await assert.rejects(runNativeSearch("fd", join(owner.root, "missing"), [], owner.root, undefined, undefined, () => {}), /ENOENT/);
  let seen = 0;
  const short = await run("match", () => ++seen === 5);
  assert.equal(short.limited, true);
  assert.equal(seen, 5);
  assert.equal((await run("match", () => {})).code, 0);
  const stats = windowsShellJobDiagnostics();
  assert.equal(stats.handles, initial.handles);
  assert.equal(stats.processHandles, initial.processHandles);
  if (winJob) assert.ok(stats.created > initial.created);
});

test("stopping a launcher terminates its live descendant even without further output", { timeout: 15000 }, async () => {
  const wrapper = `
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", "console.log(process.pid); setTimeout(() => {}, 8000)"],
      { stdio: ["ignore", process.stdout, process.stderr], windowsHide: true });
  `;
  const controller = new AbortController();
  let descendant = 0;
  const pending = runNativeSearch("ripgrep", process.execPath, ["-e", wrapper], undefined, undefined, controller.signal, line => {
    descendant = Number(line);
    controller.abort();
  });
  await assert.rejects(pending, /Operation aborted/);
  assert.ok(Number.isSafeInteger(descendant) && descendant > 0);
  assert.throws(() => process.kill(descendant, 0), { code: "ESRCH" });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("POSIX cancellation retains the group after its leader exits", { skip: process.platform === "win32", timeout: 15000 }, async () => {
  const wrapper = `
    const child = require("node:child_process").spawn(process.execPath,
      ["-e", "console.log(process.pid); setTimeout(() => {}, 8000)"],
      { stdio: ["ignore", process.stdout, process.stderr] });
    child.unref();
    process.exit(0);
  `;
  const controller = new AbortController();
  let descendant = 0;
  const pending = runNativeSearch("fd", process.execPath, ["-e", wrapper], undefined, undefined, controller.signal, line => {
    descendant = Number(line);
    controller.abort();
  });
  await assert.rejects(pending, /Operation aborted/);
  assert.ok(Number.isSafeInteger(descendant) && descendant > 0);
  assert.throws(() => process.kill(descendant, 0), { code: "ESRCH" });
});

test("close cannot settle before the single stop completes", { skip: !winJob }, async t => {
  const original = WindowsSearchJob.prototype.stop;
  let started!: () => void, release!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0, settled = false;
  t.mock.method(WindowsSearchJob.prototype, "stop", async function (this: WindowsSearchJob) {
    calls++;
    const error = await original.call(this);
    started();
    await gate;
    return error;
  });
  const ctrl = new AbortController();
  const pending = runNativeSearch("ripgrep", process.execPath, ["-e", "console.log('match'); setTimeout(()=>{}, 3000)"],
    undefined, undefined, ctrl.signal, () => true).finally(() => { settled = true; });
  try {
    await Promise.race([start, pending]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    ctrl.abort();
  } finally { release(); }
  await assert.rejects(pending, /Operation aborted/);
  assert.equal(calls, 1);
});

test("cancellation during Job preparation leaves no handle and launches nothing", { skip: !winJob }, async t => {
  const prepare = WindowsSearchJob.prepare;
  const ctrl = new AbortController();
  const initial = windowsShellJobDiagnostics();
  t.mock.method(WindowsSearchJob, "prepare", async () => {
    const job = await prepare();
    ctrl.abort();
    return job;
  });
  await assert.rejects(runNativeSearch("fd", "missing", [], undefined, undefined, ctrl.signal, () => {}),
    { name: "Error", message: "Operation aborted" });
  assert.equal(windowsShellJobDiagnostics().handles, initial.handles);
});

test("unavailable Job falls back to System32 cleanup without losing a valid last match", { skip: !winJob }, async t => {
  t.mock.method(WindowsSearchJob.prototype, "attach", () => false);
  const initial = windowsShellJobDiagnostics();
  const result = await runNativeSearch("ripgrep", process.execPath, ["-e", "console.log('last')"],
    undefined, undefined, undefined, line => line === "last");
  assert.equal(result.limited, true);
  assert.equal(windowsShellJobDiagnostics().handles, initial.handles);
});
