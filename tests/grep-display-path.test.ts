import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { rgPath } from "@vscode/ripgrep";
import { createGrepToolDefinition, formatGrepPath } from "../packages/coding-agent/src/core/tools/grep.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

test("grep displays only basenames for actual parent segments and different Windows roots", () => {
  for (const [base, file] of [
    ["C:/workspace", "D:/other/ok.txt"],
    ["//host/share/work", "//other/share/dir/ok.txt"],
    ["//host/share/work", "//host/other/dir/ok.txt"],
    ["C:/workspace", "C:/other/ok.txt"],
  ] as const) {
    assert.equal(formatGrepPath(path.win32.relative(base, file), file, path.win32), "ok.txt");
  }
  assert.equal(formatGrepPath("../other/ok.txt", "/other/ok.txt", path.posix), "ok.txt");
  assert.equal(formatGrepPath("..dir\\ok.txt", "C:/ws/..dir/ok.txt", path.win32), "..dir/ok.txt");
});

test("grep distinguishes same-name files under dotted directory names in summaries and context", async t => {
  const fixture = createOwnedTaskFixture("grep-display-");
  t.after(fixture.cleanup);
  const oldPath = process.env.PATH, oldAgent = process.env.SP_CODING_AGENT_DIR;
  process.env.PATH = path.dirname(rgPath) + path.delimiter + (oldPath ?? "");
  process.env.SP_CODING_AGENT_DIR = fixture.root;
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldAgent === undefined) delete process.env.SP_CODING_AGENT_DIR; else process.env.SP_CODING_AGENT_DIR = oldAgent;
  });
  const root = path.join(fixture.root, "tree");
  const files = ["ok.txt", "normal/ok.txt", "..CAFÉ/config/ok.txt", "..secret-other/ok.txt", "...other/ok.txt"];
  for (const name of files) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "before\nneedle\nafter\n");
  }
  const native = createGrepToolDefinition(root);
  const custom = createGrepToolDefinition(root, { operations: {
    isDirectory: async file => (await stat(file)).isDirectory(),
    readFile: file => readFile(file, "utf8"),
  } });
  for (const [tool, context] of [[native, 0], [native, 1], [custom, 1]] as const) {
    const result = await tool.execute("display", { pattern: "needle", context }, undefined, undefined, undefined!);
    assert.equal(result.details?.matchCount, 5);
    assert.equal(result.details?.fileCount, 5);
    assert.deepEqual(new Set(result.details?.files), new Set(files));
    const body = result.content[0]!;
    assert.equal(body.type, "text");
    const lines = body.text.split("\n");
    for (const name of files) {
      assert.ok(lines.includes(name + ":2: needle"), body.text);
      if (context) assert.ok(lines.includes(name + "-3- after"), body.text);
    }
  }
  const single = await native.execute("single", { path: files[2]!, pattern: "needle" }, undefined, undefined, undefined!);
  assert.deepEqual(single.details?.files, ["ok.txt"]);
  const ctrl = new AbortController();
  const aborting = createGrepToolDefinition(root, { operations: {
    isDirectory: async file => (await stat(file)).isDirectory(),
    async readFile(file) {
      const text = await readFile(file, "utf8");
      ctrl.abort();
      return text;
    },
  } });
  await assert.rejects(aborting.execute("abort-read", { path: files[2]!, pattern: "needle", context: 1 },
    ctrl.signal, undefined, undefined!), /Operation aborted/);
});
