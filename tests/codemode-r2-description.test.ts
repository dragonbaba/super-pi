import assert from "node:assert/strict";
import test from "node:test";
import { CODEMODE_DESCRIPTION } from "../packages/coding-agent/src/core/codemode-constants.ts";

test("the first instruction shows a callable Bash example before catalog discovery", () => {
  const opening = CODEMODE_DESCRIPTION.split("\n", 1)[0]!;
  assert.match(opening, /await tools\.bash\(\{command:"pwd"\}\)/);
  assert.match(opening, /bare bash\(\.\.\.\)/);
});

test("instructions explain native failure handling, batching, display limits and script-local refs", () => {
  for (const term of ["allowFailure:true", "tool_call", "Promise.allSettled", "PARTIAL", "Single calls remain valid", "current script", "evicted:true", "recovery unavailable", "5 MiB", "Do not re-run completed tools", "storeInfo", "cleanup-only script", "including deletions", "full read/search/tool results"]) {
    assert.ok(CODEMODE_DESCRIPTION.includes(term), term);
  }
});
