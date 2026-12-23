import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createReadToolDefinition } from "../packages/coding-agent/src/core/tools/read.ts";
import { createReadTool as harnessRead } from "../packages/agent/src/harness/tools/read.ts";
import { NodeExecutionEnv } from "../packages/agent/src/harness/env/nodejs.ts";
import { mutationFixture } from "./helpers/mutation-fixture.ts";
import { fixture } from "./helpers/evidence-ledger-fixture.ts";

const requested = "@a\u3000b.txt", actual = "@a b.txt";
const edits = [{ oldText: "old", newText: "changed" }];

test("native and harness image results identify the requested path including omitted images", async t => {
  const f = await mutationFixture(t);
  const env = new NodeExecutionEnv({ cwd: f.cwd });
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  for (const dir of ["before", "对比　之后"]) {
    mkdirSync(join(f.cwd, dir));
    const path = dir + "/same.gif";
    writeFileSync(join(f.cwd, path), gif);
    const expected = "Read image file " + JSON.stringify(path) + " [image/gif]";
    for (const tool of [createReadToolDefinition(f.cwd), harnessRead()]) {
      const result = await tool.execute("read", { path }, undefined, undefined, { env } as never);
      assert.equal(result.content[0].type === "text" && result.content[0].text.split("\n")[0], expected);
      assert.equal(result.content[1].type, "image");
    }
    const omitted = await harnessRead({ imageProcessor: async () => ({ ok: false, message: "omitted" }) })
      .execute("read", { path }, undefined, undefined, { env } as never);
    assert.deepEqual(omitted.content, [{ type: "text", text: expected + "\nomitted" }]);
  }
});

function matched(content: readonly any[]): string {
  const metadata = content.find(block => block.type === "text" && block.text.includes("[Read path]"));
  assert.ok(metadata, "missing actual path notice");
  const line = metadata.text.split("\n").find((value: string) => value.startsWith("[Read path]"));
  return JSON.parse(line.slice(line.indexOf("path=") + 5));
}

test("guarded read returns usable evidence only for the selected spelling, including snapshot edits", async t => {
  const f = await mutationFixture(t);
  writeFileSync(join(f.cwd, actual), "old\n");
  const read = await f.call("read", { path: requested }, "prior");
  assert.equal(matched(read.content), actual);
  assert.equal(read.content.length, 2);
  assert.match((read.content[0] as any).text, /^1#[A-F0-9]{4}\|old/);
  assert.equal((read.details as any).mutationReadEvidence.target, realpathSync.native(join(f.cwd, actual)));
  for (const name of ["edit", "file_batch"]) {
    const input = { path: requested, edits };
    const result = await f.call(name, name === "edit" ? input : { operations: [{ operation: "edit", ...input }] }, name);
    assert.equal(result.isError, true);
    assert.match((result.content[0] as any).text, /ENOENT/);
    assert.doesNotMatch(JSON.stringify(result.content), /Nearest existing candidate|Path recovery|@a b\.txt/);
    assert.equal(readFileSync(join(f.cwd, actual), "utf8"), "old\n");
    assert.equal(existsSync(join(f.cwd, requested)), false);
  }
  const snapshot = (read.content[1] as any).text.match(/snapshot=(snap_[A-Za-z0-9_-]+)/)[1];
  const start = (read.content[0] as any).text.split("|")[0];
  const next = await f.call("edit", { path: actual, snapshot, edits: [{ kind: "replace", start, newLines: ["changed"] }] }, "exact");
  assert.equal(next.isError, false, JSON.stringify(next.content));
  assert.equal(readFileSync(join(f.cwd, actual), "utf8"), "changed\n");
});

test("only fallback reads add a copyable path, preserving text, special characters and cursor windows", async t => {
  const f = await mutationFixture(t);
  const tool = createReadToolDefinition(f.cwd);
  const fetch = (path: string, cursor?: string) => tool.execute("read", { path, cursor }, undefined, undefined, {} as never);
  for (const [raw, real] of [[requested, actual], ["@screen 1 PM.png", "@screen 1\u202fPM.png"],
    ["@d'écran.txt", "@d’e\u0301cran.txt"], ["% #\u00a0x", "% # x"]]) {
    writeFileSync(join(f.cwd, real), "body");
    assert.deepEqual((await fetch(real)).content, [{ type: "text", text: "body" }]);
    for (const path of [raw, pathToFileURL(join(f.cwd, raw)).href]) {
      const result = await fetch(path);
      assert.equal((result.content[0] as any).text, "body");
      const selected = matched(result.content);
      assert.deepEqual((await fetch(selected)).content, [{ type: "text", text: "body" }]);
      assert.equal(selected === real || selected === join(f.cwd, real), true);
      if (real.includes("\u202f")) assert.match((result.content[1] as any).text, /U\+202F/);
    }
  }
  writeFileSync(join(f.cwd, actual), "row\n".repeat(300_000));
  const first = await fetch(requested);
  assert.equal(matched(first.content), actual);
  assert.ok(first.details?.window?.cursor);
  const continuation = await fetch(requested, first.details.window.cursor);
  assert.equal(matched(continuation.content), actual);
  assert.equal(continuation.details?.window?.startByte, first.details.window.nextByte);
  writeFileSync(join(f.cwd, requested), "literal");
  assert.deepEqual((await fetch(requested)).content, [{ type: "text", text: "literal" }]);
});

test("custom backend and agent harness report the selected spelling without a second lookup", async t => {
  const f = await mutationFixture(t);
  const probes: string[] = [];
  const tool = createReadToolDefinition(f.cwd, { operations: {
    async access(path) { probes.push(path); if (path !== join(f.cwd, actual)) throw Object.assign(Error("absent"), { code: "ENOENT" }); },
    async readFile() { return Buffer.from("remote"); },
  } });
  const result = await tool.execute("custom", { path: requested }, undefined, undefined, {} as never);
  assert.equal(matched(result.content), actual);
  assert.deepEqual(probes, [join(f.cwd, requested), join(f.cwd, actual)]);
  writeFileSync(join(f.cwd, actual), "local");
  const local = await harnessRead().execute("harness", { path: requested }, undefined, undefined, { env: new NodeExecutionEnv({ cwd: f.cwd }) } as never);
  assert.equal(matched(local.content), actual);
});

test("native model context receives matched spelling with the editable revision", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.cwd, actual), "old\n");
    const contexts = await f.runCalls([{ name: "read", arguments: { path: requested } }]);
    const read = contexts.at(-1)!.messages.find(m => m.role === "toolResult");
    assert.ok(read && read.role === "toolResult" && !read.isError);
    assert.equal(matched(read.content), actual);
    assert.match((read.content[1] as any).text, /snapshot=snap_/);
    for (const name of ["edit", "file_batch"]) {
      const input = { path: requested, edits };
      const failed = await f.runCalls([{ name, id: name, arguments: name === "edit" ? input : { operations: [{ operation: "edit", ...input }] } }]);
      const response = failed.at(-1)!.messages.find(m => m.role === "toolResult" && m.toolCallId === name);
      assert.ok(response && response.role === "toolResult" && response.isError);
      assert.match(JSON.stringify(response.content), /ENOENT/);
      assert.doesNotMatch(JSON.stringify(response.content), /@a b\.txt|Nearest existing candidate/);
      assert.equal(readFileSync(join(f.cwd, actual), "utf8"), "old\n");
    }
    const result = await f.runCalls([{ name: "edit", arguments: { path: actual, edits }, id: "exact" }]);
    assert.ok(result.at(-1)!.messages.some(m => m.role === "toolResult" && m.toolCallId === "exact" && !m.isError));
    assert.equal(readFileSync(join(f.cwd, actual), "utf8"), "changed\n");
  } finally { f.close(); }
});

test("evidence references reflect the current request, including exact to fallback and back", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.cwd, actual), "evidence\n".repeat(1000));
    for (const path of [actual, requested, requested, actual]) {
      const result = await f.read({ path });
      if (path === actual) assert.doesNotMatch(JSON.stringify(result.content), /\[Read path\]/);
      else assert.equal(matched(result.content), actual);
    }
    if (process.platform !== "win32") assert.equal(f.internals._evidenceLedger!.counters.hits, 3);
  } finally { f.close(); }
});

test("an exact sibling appearing later needs its own read and stays independent in a batch", async t => {
  const f = await mutationFixture(t);
  writeFileSync(join(f.cwd, actual), "old\n");
  const first = await f.call("read", { path: requested }, "fallback");
  assert.equal(matched(first.content), actual);
  writeFileSync(join(f.cwd, requested), "old\n");
  const stale = await f.call("edit", { path: requested, edits }, "unseen");
  assert.equal(stale.isError, true);
  assert.equal(readFileSync(join(f.cwd, requested), "utf8"), "old\n");
  const exact = await f.call("read", { path: requested }, "literal");
  assert.doesNotMatch(JSON.stringify(exact.content), /\[Read path\]/);
  const result = await f.call("file_batch", { operations: [
    { operation: "edit", path: actual, edits },
    { operation: "edit", path: requested, edits: [{ oldText: "old", newText: "literal" }] },
  ] });
  assert.equal(result.isError, false, JSON.stringify(result.content));
  assert.equal(readFileSync(join(f.cwd, requested), "utf8"), "literal\n");
  assert.equal(readFileSync(join(f.cwd, actual), "utf8"), "changed\n");
});
