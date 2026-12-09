import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createPowerShellToolDefinition } from "../packages/coding-agent/src/core/tools/powershell.ts";
import { createBashToolDefinition } from "../packages/coding-agent/src/core/tools/bash.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";
import { body, sessionFixture } from "./codemode-recovery/fixture.ts";

test("script parse failures preserve shell status and recover truncated output without replay", async t => {
  const owned = createOwnedTaskFixture("codemode-shell-json-");
  const oldTemps = [process.env.TMP, process.env.TEMP, process.env.TMPDIR];
  process.env.TMP = owned.root; process.env.TEMP = owned.root; process.env.TMPDIR = owned.root;
  const payload = JSON.stringify({ items: Array.from({ length: 4000 }, (_, index) => index) }, null, 2);
  const calls: string[] = [];
  let saved = "";
  const shell = createBashToolDefinition(owned.root, { exposeSessionEnvironment: false, operations: {
    async exec(command, cwd, options) {
      calls.push(command);
      const exitCode = command === "nonzero" ? 49 : 0;
      const text = command === "large" || command === "nonzero" ? payload : command === "recover"
        ? JSON.stringify({ count: JSON.parse(readFileSync(saved, "utf8")).items.length })
        : command === "invalid" ? "not json" : '{"ok":true}';
      options.onData(Buffer.from(text));
      return { exitCode, termination: "exit", observation: { started: true, cwd, exitCode, signal: null, outputDrained: true } };
    },
  } });
  const f = await sessionFixture(t, { fixtureRoot: owned.root, g2: false, customTools: [shell], allowReplacements: true });
  t.after(() => {
    for (const [index, key] of ["TMP", "TEMP", "TMPDIR"].entries()) {
      if (oldTemps[index] === undefined) delete process.env[key]; else process.env[key] = oldTemps[index];
    }
    owned.cleanup();
  });
  const first = (await f.run('const r=await tools.bash({command:"large"});store("uncommitted",true);JSON.parse(r.content[0].text);')).result;
  assert.equal(first.isError, true, "the actual script failure must remain visible");
  assert.deepEqual([first.details.codemode.succeeded, first.details.codemode.failed], [1, 0]);
  const fact = first.details.codemode.calls[0];
  assert.equal(fact.exitCode, 0); assert.equal(fact.resultComplete, true, "capture drained successfully");
  assert.equal(fact.outputTruncated, true, "a drained capture is not a complete script document");
  saved = fact.outputPath;
  assert.ok(saved.startsWith(owned.root));
  assert.deepEqual(JSON.parse(readFileSync(saved, "utf8")), JSON.parse(payload));
  assert.match(body(first.content), /use readOutput on a listed Data reference/);
  assert.match(body(first.content), /Do not rerun completed tools to recover output/);
  assert.match(body(first.content), /bash: exited; exit=0; output truncated/);
  const next = (await f.run('const r=await tools.bash({command:"recover"});text(JSON.parse(r.content[0].text).count);text(load("uncommitted")??null);')).result;
  assert.equal(next.isError, false, body(next.content));
  assert.match(body(next.content), /4000/); assert.match(body(next.content), /null/);
  assert.deepEqual(calls, ["large", "recover"], "successful producer is never replayed");
  const plain = (await f.run('const r=await tools.bash({command:"plain"});text(JSON.parse(r.content[0].text).ok);')).result;
  assert.equal(plain.isError, false); assert.equal(plain.details.codemode.calls[0].outputTruncated, false);
  const invalid = (await f.run('const r=await tools.bash({command:"invalid"});JSON.parse(r.content[0].text);')).result;
  assert.equal(invalid.isError, true);
  assert.doesNotMatch(body(invalid.content), /output truncated/);
  const nonzero = (await f.run('const r=await tools.bash({command:"nonzero"});text(r.details.shellExecution.exitCode);')).result;
  assert.equal(nonzero.isError, false, "ordinary exit status is inspectable without throwing");
  assert.match(body(nonzero.content), /Shell commands with nonzero exit: 1\./);
  assert.match(body(nonzero.content), /bash: exited; exit=49; output truncated/);
  const postprocess = (await f.run('const r=await tools.bash({command:"nonzero"}); JSON.parse(r.content[0].text);')).result;
  assert.equal(postprocess.isError, true);
  assert.match(body(postprocess.content), /Shell commands with nonzero exit: 1\./);
  assert.doesNotMatch(body(postprocess.content), /successful bash output/);
});

test("PowerShell named rows survive JSON output and a later CodeMode store read", { skip: process.platform !== "win32" }, async t => {
  const owned = createOwnedTaskFixture("codemode-powershell-rows-");
  t.after(() => owned.cleanup());
  const shell = createPowerShellToolDefinition(owned.root);
  const f = await sessionFixture(t, { fixtureRoot: owned.root, g2: false, customTools: [shell], allowReplacements: true });
  const command = [
    "$maps = @([ordered]@{}, [ordered]@{id1=2}, [ordered]@{id1=2; other=3})",
    "$sets = foreach ($map in $maps) {",
    "$rows = @($map.GetEnumerator() | ForEach-Object { [pscustomobject]@{key=$_.Key; count=$_.Value} })",
    "[pscustomobject]@{rows=$rows}",
    "}",
    "$flat = @($maps[2].GetEnumerator() | ForEach-Object { @($_.Key,$_.Value) })",
    "[pscustomobject]@{sets=$sets; flat=$flat} | ConvertTo-Json -Depth 6 -Compress",
  ].join("\n");
  const producer = await f.run('const r=await tools.powershell({command:'+JSON.stringify(command)+'});const page=await readOutput(r.outputs[0].ref,{format:"json"});store("groups",page.data);');
  assert.equal(producer.result.isError, false, body(producer.result.content));
  const consumer = await f.run('const {sets,flat}=load("groups");text(JSON.stringify([sets.map(s=>s.rows.length),sets.map(s=>s.rows.filter(row=>row.key.startsWith("id")).map(row=>row.count)),flat]));');
  assert.equal(consumer.result.isError, false, body(consumer.result.content));
  assert.ok(body(consumer.result.content).includes('[[0,1,2],[[],[2],[2]],["id1",2,"other",3]]'), body(consumer.result.content));
  const invalid = await f.run('load("groups").flat.filter(row=>row[0].startsWith("id"));');
  assert.equal(invalid.result.isError, true);
  assert.match(body(invalid.result.content), /startsWith/);
});
