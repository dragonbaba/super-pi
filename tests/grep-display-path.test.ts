import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { rgPath } from "@vscode/ripgrep";
import { createGrepToolDefinition, formatGrepPath } from "../packages/coding-agent/src/core/tools/grep.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";
import { DEFAULT_MAX_BYTES, truncateHead, truncateLine } from "../packages/coding-agent/src/core/tools/truncate.ts";

test("literal and regex search show the hit instead of a line prefix, including ignored generated data on request", async t => {
  const fixture = createOwnedTaskFixture("grep-late-");
  t.after(fixture.cleanup);
  const oldPath = process.env.PATH;
  process.env.PATH = path.dirname(rgPath) + path.delimiter + (oldPath ?? "");
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  const root = fixture.root;
  mkdirSync(path.join(root, ".generated"));
  writeFileSync(path.join(root, ".gitignore"), ".generated/\n");
  const prefix = "abc😀語".repeat(24000);
  const line = prefix + "door-42" + "😀語".repeat(1000);
  const file = path.join(root, ".generated", "fixture.json");
  writeFileSync(file, "start\r\n" + line + "\nend");
  const tool = createGrepToolDefinition(root);
  const run = (pattern: string, context: number, includeIgnored: boolean, literal = false) =>
    tool.execute("late", { pattern, context, includeIgnored, literal }, undefined, undefined, undefined!);
  assert.deepEqual((await run("door-", 1, false)).content, [{ type: "text", text: "No matches found" }]);
  for (const context of [0, 1]) {
    const result = await run("door-[0-9]+", context, true);
    const text = result.content[0]!;
    assert.ok(text.type === "text" && text.text.includes("fixture.json:2: [byte " + Buffer.byteLength(prefix) + "]"));
    assert.match(text.text, /door-42/);
    assert.ok(!/[\uD800-\uDFFF]/u.test(text.text) && text.text.length < 900);
    if (context) assert.match(text.text, /-1- start[\s\S]*-3- end/);
    assert.equal(result.details?.linesTruncated, true);
  }
  writeFileSync(file, "first-door-42" + prefix + "last-door-42");
  const result = await run("door-42", 0, true, true);
  const text = result.content[0]!;
  assert.ok(text.type === "text" && !/[\uD800-\uDFFF]/u.test(text.text));
  assert.match(text.text, /2 hits, first byte 6.*first-door-42.*last byte .*last-door-42/);
  assert.equal(result.details?.matchCount, 1);
});

test("custom context scans requested ranges once per file without splitting the source or spreading blocks", async t => {
  const fixture = createOwnedTaskFixture("grep-custom-");
  t.after(fixture.cleanup);
  const oldPath = process.env.PATH;
  process.env.PATH = path.dirname(rgPath) + path.delimiter + (oldPath ?? "");
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  const file = path.join(fixture.root, "custom.txt");
  writeFileSync(file, "a\nHIT\nHIT\nb\nc\nd\nHIT\n");
  let reads = 0;
  let source = "before\r\none\rtwo\nthree\r\n\r🙂\rfinal\r";
  const tool = createGrepToolDefinition(fixture.root, { operations: {
    isDirectory: () => false,
    readFile() { reads++; return source; },
  } });
  const run = (context: number, limit = 100) => tool.execute("ranges", { path: file, pattern: "HIT", context, limit }, undefined, undefined, undefined!);
  const small = await run(1);
  assert.equal(reads, 1);
  assert.deepEqual(small.content, [{ type: "text", text: [
    "custom.txt-1- before", "custom.txt:2: one", "custom.txt-3- two",
    "custom.txt-2- one", "custom.txt:3: two", "custom.txt-4- three",
    "custom.txt-6- 🙂", "custom.txt:7: final", "custom.txt-8- ",
  ].join("\n") }]);
  source = "x\n".repeat(160000);
  const large = await run(160000);
  assert.equal(large.details?.truncation?.truncated, true);
  assert.ok(large.details!.truncation!.outputBytes <= DEFAULT_MAX_BYTES);
  assert.equal(large.details?.truncation?.totalLines, 3 * 160001);
  assert.equal(reads, 2);
  source = "长".repeat(1000000) + "\nsecond\nlast";
  const long = await run(1, 1);
  assert.equal(long.details?.linesTruncated, true);
  assert.ok(long.content[0]?.type === "text" && long.content[0].text.includes("长".repeat(500) + "... [truncated]\ncustom.txt:2: second"));
  source = "first\n" + "x".repeat(90000) + "HIT matched\nlast";
  const centered = await run(1, 1);
  assert.ok(centered.content[0]?.type === "text" && centered.content[0].text.includes("HIT matched"));
  const hits = [110, 126, 185, 700, 799];
  const rows = Array.from({ length: 800 }, (_, i) => i % 11 ? "字".repeat(130) : "x".repeat(510));
  source = rows.join("\r\n");
  writeFileSync(file, rows.map((_, i) => hits.includes(i + 1) ? "HIT" : "no").join("\n"));
  const bounded = await run(100);
  const expected: string[] = [];
  for (const hit of hits) {
    for (let n = hit - 100; n <= Math.min(rows.length, hit + 100); n++) {
      const { text } = truncateLine(rows[n - 1]!);
      expected.push(n === hit ? `custom.txt:${n}: ${text}` : `custom.txt-${n}- ${text}`);
    }
  }
  assert.deepEqual(bounded.details?.truncation, truncateHead(expected.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER }));
});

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
