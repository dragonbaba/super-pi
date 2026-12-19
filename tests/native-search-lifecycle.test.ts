import assert from "node:assert/strict";
import cp from "node:child_process";
import { getEventListeners, once } from "node:events";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { rgPath } from "@vscode/ripgrep";
import { createFindTool, createFindToolDefinition } from "../packages/coding-agent/src/core/tools/find.ts";
import { createGrepToolDefinition } from "../packages/coding-agent/src/core/tools/grep.ts";
import { runNativeSearch } from "../packages/coding-agent/src/core/tools/native-search-process.ts";
import { killTrackedDetachedChildren, windowsTaskkillPath } from "../packages/coding-agent/src/utils/shell.ts";
import { WindowsSearchJob, windowsShellJobDiagnostics } from "../packages/coding-agent/src/utils/windows-shell-job.ts";
import { initTheme, theme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";
import { DEFAULT_MAX_BYTES } from "../packages/coding-agent/src/core/tools/truncate.ts";

test("search stderr drains oversized UTF-8, retaining both diagnostics and complete small output", async () => {
  const whole = Math.floor((DEFAULT_MAX_BYTES - 9) / 3);
  for (const count of [4, whole, whole + 1, DEFAULT_MAX_BYTES * 2]) {
    const code = `const bytes = Buffer.from("first" + "界".repeat(${count}) + "last"); process.stderr.write(bytes.subarray(0, 6)); setTimeout(() => { process.stderr.write(bytes.subarray(6)); process.exitCode = 2; }, 20)`;
    const result = await runNativeSearch("ripgrep", process.execPath, ["-e", code], process.cwd(), undefined, undefined, () => {});
    assert.equal(result.code, 2);
    assert.equal(result.limited, false);
    assert.equal(result.cleanupError, undefined);
    if (count <= whole) assert.equal(result.stderr, "first" + "界".repeat(count) + "last");
    else {
      assert.ok(Buffer.byteLength(result.stderr) <= DEFAULT_MAX_BYTES + 100);
      assert.ok(result.stderr.startsWith("first界") && result.stderr.endsWith("界last"));
      assert.ok(result.stderr.includes("stderr truncated"));
      assert.ok(!result.stderr.includes("�"));
    }
  }
});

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

test("search previews show cleanup warnings once across line and summary boundaries", () => {
  initTheme("dark");
  for (const tool of [createFindToolDefinition(process.cwd()), createGrepToolDefinition(process.cwd())]) {
    const find = tool.name === "find";
    for (const count of find ? [1, 17, 18, 19, 20, 21] : [100, 101]) {
      const files = Array.from({ length: count }, (_, i) => `file-${i + 1}.ts`);
      for (const cleanupError of ["Tree cleanup unconfirmed", "Tree cleanup unconfirmed\nHandle failure", "Reset\r\nClosed"]) {
        const details = { cleanupError, files, fileCount: count, matchCount: count };
        const extra = cleanupError.includes("\r") ? ". Limit reached" : "";
        const text = `${files.join("\n")}\n\n[${cleanupError}${extra}]`;
        for (const expanded of [false, true]) {
          const result = tool.renderResult!({ content: [{ type: "text", text }], details },
            { expanded, isPartial: false }, theme, { showImages: false, state: {} } as never);
          const preview = result.render(120).join("\n");
          for (const line of cleanupError.split(/\r?\n/)) assert.equal(preview.split(line).length, 2, `${tool.name} ${count} ${expanded}: ${line}`);
          if (extra && (expanded || count !== 100)) assert.ok(preview.includes(extra));
          if (find) assert.equal(preview.includes("file-21.ts"), expanded && count === 21);
          if (count === 101) assert.equal(preview.includes("file-101.ts"), expanded);
        }
      }
    }
  }
});

test("cancellation during grep discovery takes precedence over a missing executable", async t => {
  const owner = createOwnedTaskFixture("grep-discovery-");
  t.after(owner.cleanup);
  const oldPath = process.env.PATH, oldAgent = process.env.SP_CODING_AGENT_DIR;
  process.env.SP_CODING_AGENT_DIR = process.env.PATH = owner.root;
  t.after(() => {
    if (oldAgent === undefined) delete process.env.SP_CODING_AGENT_DIR; else process.env.SP_CODING_AGENT_DIR = oldAgent;
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
  });
  const grep = createGrepToolDefinition(owner.root);
  const ctrl = new AbortController();
  const run = (signal?: AbortSignal) => grep.execute("missing", { pattern: "x" }, signal, undefined, undefined!);
  const pending = run(ctrl.signal);
  ctrl.abort();
  await assert.rejects(pending, /Operation aborted/);
  await assert.rejects(run(), /ripgrep .*is not installed/);
});

test("pipe errors respect the stop boundary without suppressing live errors or reentering stop", async t => {
  const original = cp.spawn;
  let child: cp.ChildProcess;
  t.mock.method(cp, "spawn", (exe: string, args: string[], opts: cp.SpawnOptions) => {
    const launched = original(exe, args, opts);
    if (exe === process.execPath) child = launched;
    return launched;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const run = (consume: () => boolean) => runNativeSearch("ripgrep", process.execPath, ["-e", "console.log('match')"],
    undefined, undefined, undefined, consume);
  const reset = new Error("read ECONNRESET");
  await assert.rejects(run(() => {
    child.stderr!.emit("error", reset);
    return false;
  }), /ECONNRESET/);
  let injected = 0;
  const result = await run(() => {
    // pause is synchronous inside reader.close, before the cleanup Promise exists.
    child.stdout!.once("pause", () => { injected++; child.stdout!.emit("error", reset); });
    return true;
  });
  assert.equal(injected, 1);
  assert.equal(result.limited, true);
  assert.equal((await run(() => false)).code, 0);
});

test("stderr reset during Job cleanup preserves the original rg error", { skip: !winJob }, async t => {
  const original = cp.spawn, stop = WindowsSearchJob.prototype.stop;
  let child: cp.ChildProcess;
  t.mock.method(cp, "spawn", (exe: string, args: string[], opts: cp.SpawnOptions) => child = original(exe, args, opts));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let injected = false;
  t.mock.method(WindowsSearchJob.prototype, "stop", function (this: WindowsSearchJob) {
    queueMicrotask(() => { injected = child.stderr!.emit("error", new Error("late reset")); });
    return stop.call(this);
  });
  const result = await runNativeSearch("ripgrep", rgPath, ["--no-config", "["], undefined, undefined, undefined, () => {});
  assert.equal(injected, true);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /regex parse error/);
});

test("find keeps partial results and both tools report secondary cleanup failures", { skip: !winJob }, async t => {
  const owner = createOwnedTaskFixture("search-failure-");
  t.after(owner.cleanup);
  const bin = join(owner.root, "bin"), cwd = join(owner.root, "project");
  mkdirSync(bin); mkdirSync(cwd);
  for (const file of ["rg.exe", "fd.exe"]) copyFileSync(rgPath, join(bin, file));
  const original = cp.spawn, oldAgent = process.env.SP_CODING_AGENT_DIR;
  process.env.SP_CODING_AGENT_DIR = owner.root;
  t.after(() => {
    cp.spawn = original; syncBuiltinESMExports();
    if (oldAgent === undefined) delete process.env.SP_CODING_AGENT_DIR; else process.env.SP_CODING_AGENT_DIR = oldAgent;
  });
  let partial = true;
  cp.spawn = ((exe: string, args: string[], options: cp.SpawnOptions) => {
    if (args[0] !== "--glob") return original(exe, args, options);
    return original(process.execPath, ["-e", `if (${partial}) console.log("main.ts"); console.error("fd failed"); process.exitCode = 1;`], options);
  }) as typeof cp.spawn;
  syncBuiltinESMExports();
  const stop = WindowsSearchJob.prototype.stop;
  t.mock.method(WindowsSearchJob.prototype, "stop", async function (this: WindowsSearchJob) {
    await stop.call(this);
    return "cleanup probe";
  });
  const find = createFindTool(cwd);
  const match = await find.execute("partial", { pattern: "*" });
  assert.match(JSON.stringify(match.content), /main\.ts.*cleanup probe/);
  assert.match(match.details?.cleanupError ?? "", /cleanup probe/);
  partial = false;
  await assert.rejects(find.execute("empty", { pattern: "*" }), /fd failed[\s\S]*cleanup probe/);
  const grep = createGrepToolDefinition(cwd);
  await assert.rejects(grep.execute("invalid", { pattern: "[" }, undefined, undefined, undefined!), /regex parse error[\s\S]*cleanup probe/);
});

test("abort during abnormal cleanup takes precedence over a thrown stop error", { skip: !winJob }, async t => {
  const ctrl = new AbortController(), stop = WindowsSearchJob.prototype.stop;
  t.mock.method(WindowsSearchJob.prototype, "stop", async function (this: WindowsSearchJob) {
    await stop.call(this);
    ctrl.abort();
    throw new Error("close failure");
  });
  await assert.rejects(runNativeSearch("ripgrep", rgPath, ["--no-config", "["], undefined, undefined, ctrl.signal, () => {}),
    (error: Error) => error.message === "Operation aborted" && String(error.cause).includes("close failure"));
});

test("normal cleanup failure is visible alongside valid output and does not affect the next launch", { skip: !winJob }, async t => {
  const finish = WindowsSearchJob.prototype.finish;
  t.mock.method(WindowsSearchJob.prototype, "finish", function (this: WindowsSearchJob) {
    finish.call(this);
    throw new Error("finish failure");
  }, { times: 1 });
  const run = () => runNativeSearch("fd", process.execPath, ["-e", "console.log('main.ts')"], undefined, undefined, undefined, () => {});
  assert.match((await run()).cleanupError ?? "", /finish failure/);
  assert.equal((await run()).cleanupError, undefined);
});

for (const code of [0, 2]) test(`POSIX closes a silent same-group descendant after launcher exit ${code}`,
  { skip: process.platform === "win32", timeout: 15000 }, async () => {
    const wrapper = `
      const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},8000)"], {stdio: "ignore"});
      console.log(child.pid); child.unref(); process.exitCode = ${code};
    `;
    let pid = 0;
    const result = await runNativeSearch("fd", process.execPath, ["-e", wrapper], undefined, undefined, undefined, line => { pid = Number(line); });
    assert.equal(result.code, code);
    assert.equal(result.cleanupError, undefined);
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });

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

test("tree cleanup requires a local drive-rooted SystemRoot", () => {
  assert.equal(windowsTaskkillPath("D:/Windows"), "D:\\Windows\\System32\\taskkill.exe");
  for (const root of ["", "\\Windows", "D:Windows", "//server/share/Windows"]) {
    assert.equal(windowsTaskkillPath(root), "C:\\Windows\\System32\\taskkill.exe");
  }
});

test("unavailable Job waits for System32 cleanup and preserves a match on exit 128", { skip: !winJob }, async t => {
  t.mock.method(WindowsSearchJob.prototype, "attach", () => false);
  const initial = windowsShellJobDiagnostics();
  const spawn = cp.spawn;
  let child: cp.ChildProcess | undefined, calls = 0;
  t.mock.method(cp, "spawn", (exe: string, args: string[], opts: cp.SpawnOptions) => {
    if (exe === process.execPath) return child = spawn(exe, args, opts);
    calls++;
    assert.equal(exe, windowsTaskkillPath());
    assert.deepEqual(args, ["/F", "/T", "/PID", String(child?.pid)]);
    assert.equal(child?.stdout?.destroyed, false);
    assert.ok(child?.stdout?.listenerCount("error"));
    queueMicrotask(() => child!.stdout!.emit("error", new Error("late reset")));
    return spawn(process.execPath, ["-e", "process.exitCode = 128"], opts);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = await runNativeSearch("ripgrep", process.execPath, ["-e", "console.log('last');setTimeout(()=>{},3000)"],
    undefined, undefined, undefined, line => line === "last");
  assert.equal(result.limited, true);
  assert.equal(calls, 1);
  assert.match(result.cleanupError ?? "", /taskkill exit=128/);
  assert.equal(child?.stdout?.listenerCount("error"), 0);
  assert.equal(windowsShellJobDiagnostics().handles, initial.handles);
});

test("Windows Job close is idempotent across normal and abnormal cleanup", { skip: !winJob }, async () => {
  const initial = windowsShellJobDiagnostics();
  const normal = await WindowsSearchJob.prepare();
  assert.ok(normal);
  normal.finish(); normal.finish();
  assert.equal(await normal.stop(), undefined);
  const stopped = await WindowsSearchJob.prepare();
  assert.ok(stopped);
  const pending = stopped.stop();
  assert.equal(stopped.stop(), pending);
  stopped.finish();
  assert.equal(await pending, undefined);
  assert.equal(windowsShellJobDiagnostics().handles, initial.handles);
});

test("unconfirmed POSIX cleanup retains only the group until disappearance or shutdown", { skip: process.platform === "win32" }, async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const kills: number[] = [];
  let disappeared = false;
  t.mock.method(process, "kill", (pid: number, signal: string | number) => {
    if (signal === 0 && disappeared) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    if (signal === "SIGKILL") kills.push(pid);
    throw Object.assign(new Error("unconfirmed"), { code: "EPERM" });
  });
  for (disappeared of [false, true]) {
    let pid = 0;
    const result = await runNativeSearch("fd", process.execPath, ["-e", "console.log(process.pid)"],
      undefined, undefined, undefined, line => { pid = Number(line); });
    assert.match(result.cleanupError ?? "", /not confirmed/);
    assert.ok(pid > 0);
    assert.deepEqual(kills, [-pid]);
    t.mock.timers.tick(1000);
    killTrackedDetachedChildren();
    assert.deepEqual(kills, disappeared ? [-pid] : [-pid, -pid]);
    kills.length = 0;
  }
});
