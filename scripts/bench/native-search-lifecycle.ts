import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, join } from "node:path";
import { rgPath } from "@vscode/ripgrep";
import { runNativeSearch } from "../../packages/coding-agent/src/core/tools/native-search-process.ts";
import { windowsShellJobDiagnostics } from "../../packages/coding-agent/src/utils/windows-shell-job.ts";
import { createOwnedTaskFixture } from "../../tests/helpers/owned-task-fixture.ts";

// Supply an installed launcher as an absolute path to compare it with native rg.
const exe = process.argv[2] ?? rgPath;
assert.ok(isAbsolute(exe));
const owned = createOwnedTaskFixture("search-lifecycle-bench-");
let bytes = 0, searches = 0, helpers = 0;
const spawn = childProcess.spawn;
function countBytes(chunk: Buffer) { bytes += chunk.length; }
childProcess.spawn = ((command: string, args: string[], options: childProcess.SpawnOptions) => {
  const child = spawn(command, args, options);
  if (command === exe) { searches++; child.stdout!.on("data", countBytes); }
  else helpers++;
  return child;
}) as typeof spawn;
syncBuiltinESMExports();
try {
  for (const [file, rows] of [["normal", 1], ["short", 5], ["dense", 30000]] as const) {
    writeFileSync(join(owned.root, file), ("marker" + "x".repeat(256) + "\n").repeat(rows));
    const samples = [];
    for (let i = 0; i < 6; i++) {
      bytes = 0;
      let hits = 0, stop = 0;
      const start = performance.now();
      const result = await runNativeSearch("ripgrep", exe, ["--no-config", "--json", "--", "marker", file],
        owned.root, undefined, undefined, line => {
          if (JSON.parse(line).type === "match" && ++hits === 5) {
            stop = performance.now();
            return true;
          }
        });
      const done = performance.now();
      assert.equal(hits, Math.min(rows, 5));
      assert.equal(result.limited, rows >= 5);
      samples.push({ ms: done - start, stopMs: stop ? done - stop : 0, bytes, hits, cleanup: result.cleanupError });
    }
    const unconfirmed = samples.filter(x => x.cleanup).length;
    const first = samples.shift();
    samples.sort((a, b) => a.ms - b.ms);
    console.log(JSON.stringify({ file, first, medianRun: samples[2], max: samples[4], unconfirmed }));
  }
  const jobs = windowsShellJobDiagnostics();
  assert.equal(searches, 18);
  assert.equal(jobs.handles + jobs.processHandles, 0);
  console.log(JSON.stringify({ searches, helpers, jobs }));
} finally {
  childProcess.spawn = spawn;
  syncBuiltinESMExports();
  owned.cleanup();
}
