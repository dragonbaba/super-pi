import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { NodeExecutionEnv } from "../packages/agent/src/harness/env/nodejs.ts";
import { resolveToolPath as harnessPath, resolveReadToolPath } from "../packages/agent/src/harness/tools/path-utils.ts";
import { resolveToolPath } from "../packages/coding-agent/src/core/files/file-path.ts";
import { expandPath, resolveReadPath, resolveReadPathAsync, resolveToCwd } from "../packages/coding-agent/src/core/tools/path-utils.ts";
import { computeEditsDiff } from "../packages/coding-agent/src/core/tools/edit-diff.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { mutationFixture, MutationWriteGuard } from "./helpers/mutation-fixture.ts";

const jiti = createJiti(import.meta.url);
const { restoreMutationEvidenceFromBranch } = await jiti.import<any>("../packages/extensions/mutation-guard-write/session-evidence.ts");
const { exportPlanToFile } = await jiti.import<any>("../packages/plan-mode/src/plan-export.ts");
const { createFalseSuccessState, observeToolResult } = await jiti.import<any>("../packages/extensions/false-success-guard/core.ts");
const { failureRecoveryHint } = await jiti.import<any>("../packages/extensions/tool-loop-guardrails/core.ts");

test("tool resolvers keep every @ even when only the plain name exists", async t => {
  const f = await mutationFixture(t), cwd = realpathSync.native(f.cwd);
  writeFileSync(join(cwd, "paper.txt"), "plain");
  const env = new NodeExecutionEnv({ cwd });
  for (const path of ["@", "@paper.txt", "@@paper.txt", "@types/file.ts", "@" + join(cwd, "paper.txt")]) {
    const expected = resolve(cwd, path);
    assert.equal(expandPath(path), path);
    assert.equal(resolveToolPath(cwd, path), expected);
    assert.equal(resolveToCwd(path, cwd), expected);
    assert.equal(resolveReadPath(path, cwd), expected);
    assert.equal(await resolveReadPathAsync(path, cwd), expected);
    assert.equal(await harnessPath(env, path), expected);
    assert.equal(await resolveReadToolPath(env, path), expected);
  }
  assert.equal((await f.call("read", { path: "@paper.txt" }, "absent")).isError, true);
  writeFileSync(join(cwd, "@paper.txt"), "literal");
  const read = await f.call("read", { path: "@paper.txt" }, "present");
  assert.equal((read.details as any).mutationReadEvidence.target, join(cwd, "@paper.txt"));
  assert.match((read.content[0] as any).text, /literal/);
  const preview = await computeEditsDiff("@paper.txt", [{ oldText: "literal", newText: "after" }], cwd);
  assert.ok("diff" in preview);
  assert.match(preview.diff, /literal/);
  assert.equal((await f.call("write", { path: "paper.txt", content: "forbidden" })).isError, true);
  assert.equal(readFileSync(join(cwd, "paper.txt"), "utf8"), "plain");
});

for (const tool of ["read", "write"]) for (const legacy of [false, true]) test(`reopen ${tool} with identical sibling, legacy=${legacy}`, async t => {
  const f = await mutationFixture(t), cwd = realpathSync.native(f.cwd);
  const actual = join(cwd, "@paper.txt"), other = join(cwd, "paper.txt");
  writeFileSync(other, "same");
  if (tool === "read") writeFileSync(actual, "same");
  const result = await f.call(tool, { path: "@paper.txt", ...(tool === "write" ? { content: "same" } : {}) });
  assert.equal(result.isError, false);
  const branch = JSON.parse(JSON.stringify(SessionManager.open(f.session.getSessionFile()!).getBranch()));
  if (legacy) for (const entry of branch) if (entry.message?.toolName === tool) {
    // A pre-migration read without a binding or a write to the old, stripped target.
    if (tool === "read") delete entry.message.details.mutationReadEvidence;
    else entry.message.details.target = other;
  }
  const restored = new MutationWriteGuard();
  await restoreMutationEvidenceFromBranch(restored, cwd, branch);
  await assert.rejects(restored.write(cwd, other, "forbidden", 99));
  if (legacy) await assert.rejects(restored.write(cwd, actual, "forbidden", 99));
  else assert.equal((await restored.write(cwd, actual, "after", 99)).ok, true);
});

test("export, verification and recovery distinguish @project from project", async t => {
  const f = await mutationFixture(t), cwd = realpathSync.native(f.cwd);
  mkdirSync(join(cwd, "project"));
  writeFileSync(join(cwd, "project", "plan.md"), "decoy");
  const target = join(cwd, "@project", "plan.md");
  assert.equal((await exportPlanToFile("plan", "@project/plan.md", cwd)).path, target);
  assert.equal(readFileSync(target, "utf8"), "plan\n");
  await assert.rejects(exportPlanToFile("again", undefined, cwd, undefined, undefined, "@project/plan.md"), /already exists/);
  const hint = await failureRecoveryHint("read", { path: "@project/plan.m" }, "ENOENT: no such file or directory", cwd);
  assert.ok(hint?.includes(target), hint);
  const state = createFalseSuccessState();
  for (const [i, path] of ["@project", "project", "@project"].entries()) {
    observeToolResult(state, { toolName: "run_tests", cwd, input: { path }, isError: i === 0 });
    if (path === "project") assert.equal(state.obligations.size, 1);
  }
  assert.equal(state.obligations.size, 0);
});
