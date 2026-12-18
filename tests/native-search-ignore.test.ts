import assert from "node:assert/strict";
import cp from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, delimiter, dirname, join, parse, sep } from "node:path";
import test from "node:test";
import { rgPath } from "@vscode/ripgrep";
import { createFindTool } from "../packages/coding-agent/src/core/tools/find.ts";
import { createGrepToolDefinition } from "../packages/coding-agent/src/core/tools/grep.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

test("native grep and find opt in only outside Git, including single files and worktree markers", async t => {
  const fixture = createOwnedTaskFixture("grep-ignore-");
  t.after(fixture.cleanup);
  const root = join(fixture.root, "project"), src = join(root, "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(root, ".gitignore"), "*.log\ndist/\nignored/*\n!ignored/keep.txt\n");
  for (const name of ["src/main.ts", "src/debug.log", "src/dist/out.ts", "ignored/keep.txt", "ignored/drop.txt"]) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), "needle\n");
  }
  const oldPath = process.env.PATH, oldAgent = process.env.SP_CODING_AGENT_DIR;
  mkdirSync(join(fixture.root, "bin"));
  copyFileSync(rgPath, join(fixture.root, "bin", process.platform === "win32" ? "fd.exe" : "fd"));
  process.env.PATH = dirname(rgPath) + delimiter + (oldPath ?? "");
  process.env.SP_CODING_AGENT_DIR = fixture.root;
  const access = fs.access, spawn = cp.spawn;
  const probes: string[] = [], commands: string[][] = [];
  let cancelProbe: AbortController | undefined;
  t.after(() => {
    cp.spawn = spawn; fs.access = access; syncBuiltinESMExports();
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldAgent === undefined) delete process.env.SP_CODING_AGENT_DIR; else process.env.SP_CODING_AGENT_DIR = oldAgent;
  });
  // .task-tmp lives inside the checkout. Hide ancestor Git markers only from the
  // JS boundary check. rg still sees the checkout, so assert the actual argv too.
  fs.access = async (path, mode) => {
    if (typeof path === "string" && basename(path) === ".git") {
      probes.push(path);
      cancelProbe?.abort();
      if (!path.startsWith(root + sep)) throw Object.assign(new Error("absent"), { code: "ENOENT" });
    }
    return access(path, mode);
  };
  cp.spawn = ((command: string, args: string[], options: cp.SpawnOptions) => {
    commands.push(args);
    // CI has no fd dependency. Capture the production fd argv and run a real child.
    if (args[0] === "--glob") return spawn(process.execPath, ["-e", "console.log('main.ts')"], options);
    return spawn(command, args, options);
  }) as typeof cp.spawn;
  syncBuiltinESMExports();
  const grep = createGrepToolDefinition(root);
  const find = createFindTool(root);
  async function checkFind(outside: boolean) {
    probes.length = 0; commands.length = 0;
    await find.execute("ignore-find", { path: "src", pattern: "*.ts" });
    assert.equal(commands.length, 1);
    assert.equal(commands[0]![0], "--glob");
    assert.equal(commands[0]!.includes("--no-require-git"), outside);
    assert.equal(commands[0]!.includes("--no-ignore-parent"), false);
  }
  async function search(path: string, outside: boolean) {
    probes.length = 0; commands.length = 0;
    const result = await grep.execute("ignore", { path, pattern: "needle" }, undefined, undefined, undefined!);
    assert.equal(commands.length, 1);
    assert.equal(commands[0]!.includes("--no-require-git"), outside);
    assert.equal(commands[0]!.includes("--no-ignore-parent"), false);
    return result.details?.files;
  }
  await checkFind(true);
  assert.deepEqual(await search("src", true), ["main.ts"]);
  assert.equal(probes.at(-1), join(parse(src).root, ".git"));
  assert.deepEqual(await search("src/debug.log", true), ["debug.log"]);
  assert.equal(probes[0], join(src, ".git"));
  assert.deepEqual(await search("ignored", true), ["keep.txt"]);
  writeFileSync(join(root, ".git"), "gitdir: ../worktree\n");
  await checkFind(false);
  assert.deepEqual(await search("src", false), ["main.ts"]);
  assert.deepEqual(probes, [join(src, ".git"), join(root, ".git")]);
  await fs.unlink(join(root, ".git"));
  mkdirSync(join(root, ".git"));
  await checkFind(false);
  mkdirSync(join(root, "nested", ".git"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "nested/\n*.gen\n");
  writeFileSync(join(root, "nested", "a.gen"), "needle\n");
  assert.deepEqual(await search("nested", false), ["a.gen"]);
  assert.deepEqual(probes, [join(root, "nested", ".git")]);
  commands.length = 0;
  cancelProbe = new AbortController();
  await assert.rejects(grep.execute("cancel", { path: "src", pattern: "needle" }, cancelProbe.signal, undefined, undefined!), /Operation aborted/);
  assert.equal(commands.length, 0);
});
