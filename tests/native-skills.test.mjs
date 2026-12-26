import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import skills from "../packages/extensions/skills/index.ts";
import { SkillStore } from "../packages/extensions/skills/skill-store.ts";
import { loadSkills } from "../packages/coding-agent/src/core/skills.ts";

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "native-skills-"));
  const cwd = join(base, "project"), agentDir = join(base, "agent");
  const previous = process.env.SP_CODING_AGENT_DIR;
  process.env.SP_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previous === undefined) delete process.env.SP_CODING_AGENT_DIR;
    else process.env.SP_CODING_AGENT_DIR = previous;
    rmSync(base, { recursive: true, force: true });
  });
  mkdirSync(cwd);
  const tools = new Map(), commands = new Map(), notices = [];
  skills({registerTool(tool) { tools.set(tool.name, tool); }, registerCommand(name, command) { commands.set(name, command); }});
  assert.deepEqual([...tools.keys()], ["skill_manage"]);
  assert.deepEqual([...commands.keys()], ["skills"]);
  const ctx = { cwd, isProjectTrusted(refresh) { assert.equal(refresh, true); return true; },
    hasUI: false, ui: { notify(message) { notices.push(message); } } };
  const run = async (action, params) => (await tools.get("skill_manage").execute("skill", { action, ...params }, undefined, undefined, ctx)).details;
  return { cwd, agentDir, run, ctx, notices, command: commands.get("skills") };
}

test("native skills register without creating state, load through the host and stay scoped", async t => {
  const { cwd, agentDir, run, ctx, command, notices } = fixture(t);
  assert.equal(existsSync(agentDir), false);
  assert.equal(existsSync(join(cwd, ".sp")), false);
  const global = await run("create", { scope: "global", name: "check-logs", description: "Read application logs", content: "Use log files." });
  const project = await run("create", { scope: "project", name: "check-repo", description: "Check this repo", content: "## Verify\nRun tests." });
  assert.equal(global.path, join(agentDir, "skills", "check-logs", "SKILL.md"));
  assert.equal(project.path, join(cwd, ".sp", "skills", "check-repo", "SKILL.md"));
  const loaded = loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: true });
  assert.deepEqual(loaded.diagnostics, []);
  for (const skill of [project, global]) assert.ok(loaded.skills.some(x => resolve(x.filePath) === resolve(skill.path)));
  await command.handler("", ctx);
  assert.match(notices.join(" "), /check-repo/);
  const skill_id = project.skillId;
  writeFileSync(project.path, readFileSync(project.path, "utf8").replace("---", "---\ndisable-model-invocation: true\nmetadata:\n  sample: keep"));

  assert.equal((await run("patch", { skill_id, section: "Verify", content: "Run unit tests." })).success, true);
  assert.match((await run("view", { skill_id })).body, /Run unit tests/);
  const updated = readFileSync(project.path, "utf8");
  assert.match(updated, /disable-model-invocation: true/);
  assert.match(updated, /sample: keep/);
  ctx.isProjectTrusted = () => false;
  assert.equal((await run("view", { skill_id })).success, false);
  assert.equal((await run("create", { scope: "project", name: "other", description: "Untrusted", content: "No." })).success, false);
  assert.equal((await run("delete", { skill_id: global.skillId })).success, true);
  assert.equal(existsSync(global.path), false);
  assert.equal(existsSync(project.path), true);
  assert.equal(existsSync(join(agentDir, "@super-pi", "memory")), false);
  assert.equal(existsSync(join(agentDir, "projects-memory")), false);
});

test("a BOM and native newline variants retain manual-only metadata after patch, update and reload", async t => {
  const { cwd, agentDir, run } = fixture(t);
  const item = await run("create", { scope: "global", name: "manual-only", description: "Explicit command", content: "## Verify\nCheck." });
  const skill_id = item.skillId;
  const reload = () => loadSkills({cwd, agentDir, skillPaths: [], includeDefaults: true}).skills.find(x => x.name === "manual-only");
  for (const newline of ["\r\n", "\r", "\n"]) {
    for (const action of ["patch", "update"]) {
      writeFileSync(item.path, "\uFEFF" + ["---", "name: manual-only", "description: Explicit command", "disable-model-invocation: true",
        "metadata:", "  sample: keep", "---", "## Verify", "Check."].join(newline));
      assert.equal(reload()?.disableModelInvocation, true);
      const result = await run(action, { skill_id, section: "Verify", content: "Updated." });
      assert.equal(result.success, true);
      assert.equal(reload()?.disableModelInvocation, true);
      const body = (await run("view", {skill_id})).body;
      assert.match(body, /Updated/);
      assert.doesNotMatch(body, /disable-model-invocation/);
      assert.match(readFileSync(item.path, "utf8"), /sample: keep/);
    }
  }
});

test("skill scope moves retain companion files, and linked project roots cannot redirect writes", async t => {
  const { cwd, agentDir, run } = fixture(t);
  const globalSkillsDir = join(agentDir, "skills"), projectSkillsDir = join(cwd, ".sp", "skills");
  const store = new SkillStore({globalSkillsDir, projectSkillsDir, projectName: "repo"});
  const item = await store.create("bundle", "Local checks", "Try it", "project");
  writeFileSync(join(projectSkillsDir, "bundle", "guide.md"), "extra");
  assert.equal((await store.move(item.skillId, "global")).success, true);
  assert.equal(readFileSync(join(globalSkillsDir, "bundle", "guide.md"), "utf8"), "extra");
  const rename = promises.rename;
  const mocked = t.mock.method(promises, "rename", async (from, to) => {
    if (from === join(globalSkillsDir, "bundle")) throw Object.assign(new Error("different drives"), { code: "EXDEV" });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await store.move("global:bundle", "project")).success, true);
    assert.equal(mocked.mock.callCount(), 2);
    assert.equal(readFileSync(join(projectSkillsDir, "bundle", "guide.md"), "utf8"), "extra");
    assert.equal(existsSync(join(globalSkillsDir, "bundle", "SKILL.md")), false);
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
  const other = join(cwd, "outside");
  mkdirSync(other);
  symlinkSync(other, join(projectSkillsDir, "linked"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(run("create", {scope: "project", name: "linked", content: "Try", description: "No escape"}));
  assert.equal(existsSync(join(other, "SKILL.md")), false);
});
