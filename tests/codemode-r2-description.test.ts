import assert from "node:assert/strict";
import test from "node:test";
import { CODEMODE_DESCRIPTION } from "../packages/coding-agent/src/core/codemode-constants.ts";

test("the first instruction shows how to embed a command and bind its result", () => {
  const opening = CODEMODE_DESCRIPTION.split("\n", 1)[0]!;
  assert.match(opening, /Write JavaScript in code/);
  assert.match(opening, /fresh VM.*local variables.*store.*load/);
  assert.match(opening, /const result = await tools\.bash\(\{command:"pwd"\}\); text\(result\.content/);
});

test("preflight guidance covers representative inputs, file versions and bounded output", () => {
  const preflight = CODEMODE_DESCRIPTION.slice(0, CODEMODE_DESCRIPTION.indexOf("Pass nonempty JavaScript"));
  for (const term of ["representative input", "details.shellExecution.exitCode", "Read the current target", "Reread if another action", "offset,limit", "write it to a file during the original run"]) {
    assert.ok(preflight.includes(term), term);
  }
});

test("instructions explain native failure handling, batching, display limits and script-local refs", () => {
  for (const term of ["allowFailure:true", "tool_call", "Promise.allSettled", "PARTIAL", "Single calls remain valid", "current script", "evicted:true", "recovery unavailable", "5 MiB", "Do not re-run completed tools", "storeInfo", "cleanup-only script", "including deletions", "full read/search/tool results"]) {
    assert.ok(CODEMODE_DESCRIPTION.includes(term), term);
  }
});
