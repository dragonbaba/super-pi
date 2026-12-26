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

for (const scope of ["global", "project"]) {
  test("a " + scope + " root skill masks children until the host ignores the root file", async t => {
    const { cwd, agentDir, run } = fixture(t);
    const globalSkillsDir = join(agentDir, "skills"), projectSkillsDir = join(cwd, ".sp", "skills");
    const root = scope === "global" ? globalSkillsDir : projectSkillsDir;
    const store = new SkillStore({ globalSkillsDir, projectSkillsDir, projectName: "repo" });
    const source = await store.create("transfer", "Ready to move", "Keep.", scope === "global" ? "project" : "global");
    const previous = await store.create("previous", "Existing child", "Keep.", scope);
    const file = join(root, "SKILL.md");
    const original = "---\nname: single\ndescription: One root skill\n---\nKeep.";
    writeFileSync(file, original);
    const reload = () => loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: true }).skills.map(x => x.name).sort();
    assert.deepEqual(reload(), ["single", "transfer"]);
    const params = { scope, name: "new-child", description: "Another child", content: "Try." };
    const blocked = await run("create", params);
    assert.equal(blocked.success, false);
    assert.match(blocked.error, /SKILL\.md/);
    assert.equal(existsSync(join(root, params.name)), false);
    assert.equal((await store.move(source.skillId, scope)).success, false);
    assert.equal(existsSync(source.path), true);
    assert.equal(existsSync(join(root, "transfer")), false);
    assert.equal((await run("view", {})).skills.some(x => x.path === previous.path), false);
    assert.equal((await store.delete(previous.skillId)).success, false);
    assert.equal(readFileSync(file, "utf8"), original);
    assert.deepEqual(reload(), ["single", "transfer"]);

    writeFileSync(join(root, ".ignore"), "SKILL.md\n");
    assert.deepEqual(reload(), ["transfer"]);
    assert.deepEqual(await store.loadIndex(scope), []);
    assert.equal((await run("create", params)).success, false);
    assert.equal((await store.move(source.skillId, scope)).success, false);
    assert.equal(existsSync(source.path), true);
    assert.equal(existsSync(join(root, params.name)), false);

    writeFileSync(join(root, ".ignore"), "SKILL.md\n!*/SKILL.md\n");
    assert.equal((await run("create", params)).success, true);
    assert.equal((await store.move(source.skillId, scope)).success, true);
    assert.deepEqual(reload(), ["new-child", "previous", "transfer"]);
    assert.equal((await store.loadIndex(scope)).length, 3);
  });
}

test("a new skill cannot hide an existing group or land in an ignored directory", async t => {
  const { cwd, agentDir, run } = fixture(t);
  const root = join(cwd, ".sp", "skills");
  const group = join(root, "group");
  mkdirSync(join(group, "nested"), { recursive: true });
  writeFileSync(join(group, "nested", "SKILL.md"), "---\nname: nested\ndescription: Grouped\n---\nKeep.");
  writeFileSync(join(root, ".gitignore"), "excluded/\n");
  mkdirSync(join(root, "local"));
  writeFileSync(join(root, "local", ".fdignore"), "SKILL.md\n");
  for (const name of ["excluded", "local", "group"]) {
    const result = await run("create", { scope: "project", name, description: "New skill", content: "Try." });
    assert.equal(result.success, false, name);
    assert.equal(existsSync(join(root, name, "SKILL.md")), false);
  }
  assert.deepEqual(loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: true }).skills.map(x => x.name), ["nested"]);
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

test("a failed source unlink leaves only the project skill and permits a cross-volume retry", async t => {
  const { cwd, agentDir } = fixture(t);
  const globalSkillsDir = join(agentDir, "skills"), projectSkillsDir = join(cwd, ".sp", "skills");
  const store = new SkillStore({ globalSkillsDir, projectSkillsDir, projectName: "repo" });
  const item = await store.create("transfer", "Cross volume", "Keep.", "project");
  const from = join(projectSkillsDir, "transfer"), to = join(globalSkillsDir, "transfer");
  writeFileSync(join(from, "guide.md"), "extra");
  const reload = () => loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: true });
  const rename = promises.rename, unlink = promises.unlink;
  const crossing = t.mock.method(promises, "rename", async (src, dest) => {
    if (src === from) throw Object.assign(new Error("different drives"), { code: "EXDEV" });
    return rename(src, dest);
  });
  let locked = true;
  const blocked = t.mock.method(promises, "unlink", async file => {
    if (locked && file === item.path) throw Object.assign(new Error("source locked"), { code: "EPERM" });
    return unlink(file);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.move(item.skillId, "global"), /source locked/);
    const loaded = reload();
    assert.deepEqual(loaded.skills.map(x => x.filePath), [item.path]);
    assert.deepEqual(loaded.diagnostics, []);
    assert.deepEqual(await promises.readdir(globalSkillsDir), []);
    assert.equal(readFileSync(join(from, "guide.md"), "utf8"), "extra");
    locked = false;
    assert.equal((await store.move(item.skillId, "global")).success, true);
    assert.deepEqual(reload().skills.map(x => x.filePath), [join(to, "SKILL.md")]);
    assert.equal(readFileSync(join(to, "guide.md"), "utf8"), "extra");
  } finally {
    crossing.mock.restore();
    blocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test("failed single-file moves roll back their directory and leave a replacement untouched", async t => {
  const { cwd, agentDir } = fixture(t);
  const globalSkillsDir = join(agentDir, "skills"), projectSkillsDir = join(cwd, ".sp", "skills");
  const store = new SkillStore({ globalSkillsDir, projectSkillsDir, projectName: "repo" });
  const source = join(projectSkillsDir, "flat.md"), target = join(globalSkillsDir, "flat");
  mkdirSync(projectSkillsDir, { recursive: true });
  const original = "---\nname: flat\ndescription: Standalone\n---\nKeep.";
  writeFileSync(source, original);
  const [item] = await store.loadIndex("project");
  const unlink = promises.unlink;
  let replace = false;
  const blocked = t.mock.method(promises, "unlink", async file => {
    if (file !== source) return unlink(file);
    if (replace) {
      assert.equal(existsSync(target), false);
      mkdirSync(target);
      writeFileSync(join(target, "note.txt"), "another owner");
    }
    throw new Error("source busy");
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.move(item.skillId, "global"), /source busy/);
    assert.deepEqual(await promises.readdir(globalSkillsDir), []);
    replace = true;
    await assert.rejects(store.move(item.skillId, "global"), /source busy/);
    assert.equal(readFileSync(join(target, "note.txt"), "utf8"), "another owner");
    assert.equal(readFileSync(source, "utf8"), original);
    assert.deepEqual(await promises.readdir(globalSkillsDir), ["flat"]);
  } finally {
    blocked.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const bundle of [false, true]) {
  test("source removal failure preserves concurrent edits to " + (bundle ? "a companion" : "a definition"), async t => {
    const { cwd, agentDir } = fixture(t);
    const globalSkillsDir = join(agentDir, "skills"), projectSkillsDir = join(cwd, ".sp", "skills");
    const store = new SkillStore({ globalSkillsDir, projectSkillsDir, projectName: "repo" });
    const from = join(projectSkillsDir, "sample"), to = join(globalSkillsDir, "sample");
    const source = bundle ? join(from, "SKILL.md") : from + ".md";
    const edited = join(to, bundle ? "guide.md" : "SKILL.md");
    mkdirSync(bundle ? from : projectSkillsDir, { recursive: true });
    writeFileSync(source, "---\nname: sample\ndescription: Shared\n---\nOriginal.");
    if (bundle) writeFileSync(join(from, "guide.md"), "before");
    const [item] = await store.loadIndex("project");
    const rename = promises.rename, unlink = promises.unlink;
    const crossing = t.mock.method(promises, "rename", async (src, dest) => {
      if (src === from) throw Object.assign(new Error("different drives"), { code: "EXDEV" });
      return rename(src, dest);
    });
    const blocked = t.mock.method(promises, "unlink", async file => {
      if (file !== source) return unlink(file);
      // A writer wins the destination name while our copy is still private.
      assert.equal(existsSync(to), false);
      mkdirSync(to);
      writeFileSync(edited, "edited");
      throw new Error("source locked");
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(store.move(item.skillId, "global"), /source locked/);
      assert.equal(readFileSync(edited, "utf8"), "edited");
      assert.match(readFileSync(source, "utf8"), /Original/);
    } finally {
      crossing.mock.restore();
      blocked.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("publication failure restores the original or retains a private copy if another writer reclaimed the source", async t => {
  const { cwd, agentDir } = fixture(t);
  const globalSkillsDir = join(agentDir, "skills"), projectSkillsDir = join(cwd, ".sp", "skills");
  const store = new SkillStore({ globalSkillsDir, projectSkillsDir, projectName: "repo" });
  const source = join(projectSkillsDir, "single.md");
  const original = "---\nname: single\ndescription: Standalone\n---\nOriginal.";
  mkdirSync(projectSkillsDir, { recursive: true });
  writeFileSync(source, original);
  const [item] = await store.loadIndex("project");
  const rename = promises.rename;
  let reclaimed = false;
  const mock = t.mock.method(promises, "rename", async (from, to) => {
    if (to !== join(globalSkillsDir, "single")) return rename(from, to);
    assert.equal(existsSync(source), false);
    if (reclaimed) writeFileSync(source, original.replace("Original.", "New."));
    throw new Error("publication failed");
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.move(item.skillId, "global"), /publication failed/);
    assert.equal(readFileSync(source, "utf8"), original);
    assert.deepEqual(await promises.readdir(globalSkillsDir), []);
    reclaimed = true;
    await assert.rejects(store.move(item.skillId, "global"), /Recover the original from/);
    assert.match(readFileSync(source, "utf8"), /New\./);
    const names = await promises.readdir(globalSkillsDir);
    assert.equal(names.length, 1);
    assert.match(names[0], /^\.moving-/);
    assert.equal(readFileSync(join(globalSkillsDir, names[0], "bundle", "SKILL.md"), "utf8"), original);
    assert.deepEqual(loadSkills({ cwd, agentDir, skillPaths: [], includeDefaults: true }).skills.map(x => x.filePath), [source]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});
