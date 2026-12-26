import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { searchSessionAnchors } from "../packages/extensions/session-search/session-anchor-search.ts";
import sessionSearch from "../packages/extensions/session-search/index.ts";

test("standalone session_search reads JSONL directly with no lifecycle or index", async t => {
  const root = await mkdtemp(join(tmpdir(), "session-search-"));
  const previous = process.env.SP_CODING_AGENT_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.SP_CODING_AGENT_DIR;
    else process.env.SP_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  process.env.SP_CODING_AGENT_DIR = root;
  const tools = new Map();
  sessionSearch({registerTool(tool) { tools.set(tool.name, tool); }});
  assert.deepEqual([...tools.keys()], ["session_search"]);
  await mkdir(join(root, "sessions"));
  const file = join(root, "sessions", "history.jsonl");
  await writeFile(file, [
    JSON.stringify({ type: "session", id: "history-1", cwd: root }),
    JSON.stringify({ timestamp: "2026-08-24T10:00:00.000Z", message: { role: "user", content: "historyprobe" } }),
  ].join("\n") + "\n");
  const result = await tools.get("session_search").execute("history", { markdown: "all:\n- historyprobe" });
  assert.equal(result.details.success, true);
  assert.equal(result.details.count, 1);
  assert.match(result.details.output, /history\.jsonl/);
});

async function withSessionDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "super-pi-session-anchor-"));
  try {
    const sessionPath = join(directory, "session.jsonl");
    const events = [
      { type: "session", id: "session-1", cwd: directory },
      { timestamp: "2026-08-24T10:00:00.000Z", message: { role: "user", content: "alpha first" } },
      { timestamp: "2026-08-24T10:01:00.000Z", message: { role: "assistant", content: "alpha second" } },
      { timestamp: "2026-08-24T10:02:00.000Z", message: { role: "user", content: "beta danger" } },
    ];
    await writeFile(sessionPath, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8");
    await run({ directory, sessionPath });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("anchor search merges adjacent matches and keeps source metadata", async () => {
  await withSessionDirectory(async ({ directory, sessionPath }) => {
    const result = await searchSessionAnchors("limit: 5\nall:\n- alpha", { sessionsDir: directory });
    assert.equal(result.success, true);
    assert.equal(result.ranges.length, 1);
    assert.deepEqual(result.ranges[0], {
      path: sessionPath,
      startLine: 2,
      endLine: 3,
      sessionId: "session-1",
      cwd: directory,
      startTime: "2026-08-24T10:00:00.000Z",
      endTime: "2026-08-24T10:01:00.000Z",
      score: 4,
      reason: "matched all: alpha",
    });
  });
});

test("concurrent searches keep parser and text scratch isolated", async () => {
  await withSessionDirectory(async ({ directory }) => {
    const [alpha, beta] = await Promise.all([
      searchSessionAnchors("all:\n- alpha", { sessionsDir: directory }),
      searchSessionAnchors("any:\n- beta\nexclude:\n- danger", { sessionsDir: directory }),
    ]);
    assert.equal(alpha.success, true);
    assert.equal(alpha.ranges.length, 1);
    assert.equal(beta.success, true);
    assert.equal(beta.ranges.length, 0);
  });
});

test("anchor search rejects malformed requests and bounded scan overflow", async () => {
  await withSessionDirectory(async ({ directory }) => {
    const malformed = await searchSessionAnchors("limit: 1\nlimit: 2\nall:\n- alpha", { sessionsDir: directory });
    assert.equal(malformed.success, false);
    assert.equal((malformed.message ?? "").includes("Duplicate field"), true);

    const overflow = await searchSessionAnchors("all:\n- alpha", { sessionsDir: directory, maxLines: 1 });
    assert.equal(overflow.success, false);
    assert.equal((overflow.message ?? "").includes("scan cap"), true);
  });
});
