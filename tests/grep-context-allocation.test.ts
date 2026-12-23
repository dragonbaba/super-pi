import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

for (const [phase, rows, context, custom] of [["counts", "4096", "1"], ["counts", "65536", "1"], ["counts", "65536", "65537"], ["lifecycle", "65536", "1"],
  ["counts", "65536", "1", true], ["counts", "65536", "65537", true], ["lifecycle", "65536", "1", true]] as const) {
  test(`grep context bounded storage and release: ${phase}/${rows}/${context}/${custom ? "custom" : "native"}`, t => {
    const owned = createOwnedTaskFixture("h08-grep-gate-"); t.after(owned.cleanup);
    const startedAt = new Date().toISOString();
    const child = spawnSync(process.execPath, ["--expose-gc", "--experimental-strip-types", fileURLToPath(new URL("../scripts/bench/grep-context.ts", import.meta.url)), phase, rows, context, ...(custom ? ["--custom"] : [])], {
      cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 30000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
      env: { ...process.env, TMP: owned.root, TEMP: owned.root, TMPDIR: owned.root },
    });
    writeFileSync(join(owned.root, "resources.json"), JSON.stringify({ root: owned.root, createdSharedParent: owned.createdSharedParent, childPid: child.pid, startedAt, code: child.status, purpose: phase }));
    assert.ifError(child.error); assert.equal(child.status, 0, child.stderr + child.stdout);
    const report = JSON.parse(child.stdout.trim().split("\n")[1]!);
    if (phase === "counts") {
      assert.equal(report.reads, custom ? 1 : 0); assert.equal(report.readBytes, custom ? Number(rows) * 128 + 24 : 0);
      assert.equal(report.wholeFileSplits, 0); assert.equal(report.splitLines, 0);
      assert.equal(report.jsonRecords, custom ? 4 : context === "1" ? 6 : 65542);
      if (context === "1") { assert.equal(report.retainedRows, 3); assert.ok(report.retainedBytes <= 80); }
      else { assert.ok(report.retainedRows < 400); assert.ok(report.retainedBytes > 51200 && report.retainedBytes < 51400); }
    } else {
      // Four stderr owners, plus one native context per search or one custom context on success.
      assert.equal(report.weakRefs, custom ? 5 : 8); assert.equal(report.retained, 0); assert.equal(report.childrenAlive, 4); assert.equal(report.signalsAlive, 4);
      assert.equal(report.faultsAfterMatch, 2);
      assert.equal(report.childPipesDestroyed, true); assert.deepEqual(report.listeners, [0, 0, 0, 0]);
    }
    t.diagnostic(JSON.stringify(report));
  });
}

test("grep context callbacks use owner state without per-record closures or async wrappers", () => {
  const file = ts.createSourceFile("grep.ts", readFileSync(new URL("../packages/coding-agent/src/core/tools/grep.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const selected: ts.Node[] = [];
  function locate(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === "onLine") {
      assert.ok(node.initializer && ts.isArrowFunction(node.initializer)); selected.push(node.initializer.body);
    }
    if (ts.isClassDeclaration(node) && (node.name?.text === "GrepContextBuffer" || node.name?.text === "GrepFileContext")) {
      for (const member of node.members) if (ts.isMethodDeclaration(member)) selected.push(member.body!);
    }
    if (ts.isFunctionDeclaration(node) && [
      "decodeRipgrepText", "matchIndex", "matchingExcerpt", "excerpt",
      "fileLineEnd",
      "afterFileLine",
      "relativeGrepPath",
      "formatGrepPath",
      "sameOrInsideRelativePath",
      "matchesExcluded",
      "skipLeadingDotSlash",
      "foldAscii",
      "isCaseIsolated",
      "hasDottedI",
      "isPathSep",
    ].includes(node.name?.text ?? "")) selected.push(node.body!);
    ts.forEachChild(node, locate);
  }
  locate(file); assert.equal(selected.length, 24);
  const onLine = selected.find(body => body.getText(file).includes("currentExcluded ="))!.getText(file);
  assert.match(onLine, /matchesExcluded\(relative, excludedPaths\);\s*if \(currentExcluded\) return;\s*currentDisplayPath = formatGrepPath/);
  const violations: string[] = []; let matchRecords = 0;
  function visit(node: ts.Node): void {
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isAwaitExpression(node) || ts.isNewExpression(node) || ts.isArrayLiteralExpression(node) || ts.isSpreadAssignment(node) || ts.isSpreadElement(node) || node.kind === ts.SyntaxKind.RegularExpressionLiteral) violations.push(node.getText(file));
    if (ts.isCallExpression(node) && /\.(?:split|map|filter)$/.test(node.expression.getText(file))) violations.push(node.getText(file));
    if (ts.isObjectLiteralExpression(node)) {
      assert.deepEqual(node.properties.map(property => property.name?.getText(file)), ["filePath", "displayPath", "lineNumber", "lineText"]);
      matchRecords++;
    }
    ts.forEachChild(node, visit);
  }
  for (const body of selected) visit(body);
  assert.deepEqual(violations, []); assert.equal(matchRecords, 1, "existing accepted-match metadata only; no per-context wrapper");
});

test("native search attaches synchronously and shares callbacks for the lifetime of a search", () => {
  const source = readFileSync(new URL("../packages/coding-agent/src/core/tools/native-search-process.ts", import.meta.url), "utf8");
  const file = ts.createSourceFile("native-search-process.ts", source, ts.ScriptTarget.Latest, true);
  const prepare = source.indexOf("await WindowsSearchJob.prepare()");
  const start = source.indexOf("authorization?.assertCurrent()");
  const spawn = source.indexOf("const child = spawn(");
  const attach = source.indexOf("job.attach(child.pid)");
  assert.ok(prepare >= 0 && start > prepare && spawn > start && attach > spawn);
  assert.doesNotMatch(source.slice(start, attach), /\bawait\b/);
  const callbacks: string[] = [];
  function inspect(node: ts.Node) {
    if (ts.isCatchClause(node)) return; // Converting thrown values is exceptional.
    assert.ok(!ts.isFunctionLike(node) && !ts.isNewExpression(node) && !ts.isAwaitExpression(node), node.getText(file));
    ts.forEachChild(node, inspect);
  }
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ["onPipeError", "onLine", "onStderr"].includes(node.name.getText(file))) {
      assert.ok(node.initializer && ts.isArrowFunction(node.initializer));
      assert.equal(node.initializer.modifiers?.length ?? 0, 0);
      callbacks.push(node.name.getText(file));
      inspect(node.initializer.body);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.deepEqual(callbacks, ["onPipeError", "onLine", "onStderr"]);
});
