import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { capCodemodeOutput, boundCodemodeResult } from "../packages/coding-agent/src/core/codemode-result.ts";
import { estimateToolOutputTokens } from "../packages/coding-agent/src/core/tool-output-budget.ts";
import { BoundedJson } from "../packages/codemode/src/bounded-json.ts";
import { schemaToType, renderToolSignature } from "../packages/codemode/src/declarations.ts";
import { CodemodeStore } from "../packages/coding-agent/src/core/codemode-store.ts";
import { createMcpTypedSource } from "../packages/coding-agent/src/core/tool-result-source.ts";
import { fixtureWav } from "./helpers/media-wav.ts";
import { getModel } from "@super-pi/ai/compat";

function removeOwned(path: string) {
  assert.equal(readFileSync(path + ".sp-owned", "utf8"), "super-pi-output-spill-v2\n");
  unlinkSync(path); unlinkSync(path + ".sp-owned");
}

test("tool declarations retain input constraints, nullable bounds and safe comment lines", () => {
  const rendered = schemaToType({ type: "object", properties: {
    count: { anyOf: [{ type: "integer", minimum: 1, maximum: 10 }, { type: "null" }], minimum: 3, default: 5 },
    legacy: { type: "number", minimum: 0, exclusiveMinimum: true, maximum: 20, exclusiveMaximum: true, multipleOf: 2 },
    text: { type: "string", minLength: 1, maxLength: 64, pattern: "a\u2028b", format: "uri", description: "first\u2029second" },
    items: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3, uniqueItems: true },
    enabled: { type: "boolean", default: false, deprecated: true },
    absent: { type: ["integer", "null"], default: null },
    choice: { anyOf: [{ type: "integer", minimum: 10 }, { type: "string", minLength: 20 }] },
  } });
  assert.match(rendered, /@integer @minimum 3 @maximum 10 @default 5/);
  assert.match(rendered, /@exclusiveMinimum 0 @exclusiveMaximum 20 @multipleOf 2/);
  assert.match(rendered, /@minLength 1 @maxLength 64 @pattern a\\u2028b @format uri/);
  assert.match(rendered, /\/\/ first\n  \/\/ second/);
  assert.match(rendered, /@minItems 1 @maxItems 3 @uniqueItems/);
  assert.match(rendered, /@default false @deprecated/);
  assert.match(rendered, /@integer @default null/);
  assert.doesNotMatch(rendered, /@minimum 10|@minLength 20/);
  const schema = { type: "object", properties: { value: { type: "integer", minimum: 1, default: 20 } } };
  assert.equal(schemaToType(schema, { maxChars: 25 }), "{ value?: number; }");
});

test("standalone MCP declarations include result fields without an undefined shared type", () => {
  const signature = renderToolSignature({ name: "mcp_lookup", inputSchema: { type: "object" }, outputSchema: {
    type: "object", properties: {
      content: { type: "array", items: { type: "object", properties: { type: { const: "text" }, text: { type: "string" } } } },
      _meta: { type: "object" }, isError: { type: "boolean" }, structuredContent: true,
    },
  } });
  assert.match(signature, /content\?: Array/);
  assert.match(signature, /isError\?: boolean/);
  assert.match(signature, /structuredContent\?: unknown/);
  assert.doesNotMatch(signature, /CallToolResult|Promise<unknown>/);
});

test("Codemode token cap preserves a bounded preview and recoverable Unicode without rerunning tools", async () => {
  const text = "中文🙂".repeat(10000);
  const result = await capCodemodeOutput([{ type: "text", text }], 256);
  const notice = result.at(-1)!;
  assert.equal(notice.type, "text");
  if (notice.type !== "text") assert.fail();
  const path = /with read: (.+)\. Do not/.exec(notice.text)?.[1]; assert.ok(path);
  try {
    assert.ok(estimateToolOutputTokens(result).estimatedTokens <= 256);
    assert.equal(readFileSync(path, "utf8"), text + "\n");
    assert.doesNotMatch(JSON.stringify(result), /�/);
    assert.match(notice.text, /Do not repeat completed side effects/);
  } finally { removeOwned(path); }
});

test("MCP audio and server metadata stay out of text spills even with a long sibling", async () => {
  const model = getModel("openai-codex", "gpt-6.3-astra")!;
  const audio = { type: "text" as const, text: "local recovery", mcpSource: createMcpTypedSource("audio",
    { type: "audio", mimeType: "audio/wav", data: fixtureWav().toString("base64") }) };
  const source = { role: "toolResult" as const, toolName: "mcp__fixture__sound", toolCallId: "m", timestamp: 0, isError: false };
  const result = await boundCodemodeResult({ ...source, content: [audio, { type: "text", text: "x".repeat(150000) },
    { type: "text", text: "opaque", mcpSource: createMcpTypedSource("metadata", { token: "PRIVATE_META" }) } as typeof audio] },
    new BoundedJson(), undefined, model);
  const path = result.details.codemodeOutput.path;
  try {
    const saved = readFileSync(path, "utf8");
    assert.doesNotMatch(saved, /UklG|PRIVATE_META/);
    assert.ok(saved.includes("x".repeat(150000)));
    assert.equal(result.content[1]?.type, "audio");
  } finally { removeOwned(path); }
  const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
  await assert.rejects(boundCodemodeResult({ ...source, content: [audio, ...Array(17).fill(image)] },
    new BoundedJson(), undefined, model), /attachment budget/);
});

test("Codemode 10 MiB single-line result reports recovery cap honestly", async () => {
  const result = await boundCodemodeResult({ role: "toolResult", toolCallId: "large", toolName: "fixture", timestamp: 0, isError: false,
    content: [{ type: "text", text: "x".repeat(10 * 1024 * 1024) }] }, new BoundedJson());
  const path = result.details.codemodeOutput.path;
  try {
    assert.equal(result.details.codemodeOutput.capped, true);
    assert.ok(statSync(path).size <= 5 * 1024 * 1024);
    assert.ok(JSON.stringify(result.content).length < 34 * 1024);
    assert.match(JSON.stringify(result.content), /later data was not saved/);
    assert.match(readFileSync(path, "utf8").slice(-100), /later output was not persisted/);
  } finally { removeOwned(path); }
});

test("small native results retain content identity for host read receipts and normalize optional metadata", async () => {
  const input = { role: "toolResult" as const, toolCallId: "read", toolName: "read", timestamp: 0, isError: false,
    content: [{ type: "text" as const, text: "source" }], details: { optional: undefined, count: 1 } };
  const result = await boundCodemodeResult(input, new BoundedJson());
  assert.equal(result.content, input.content);
  assert.deepEqual(result.details, { count: 1 });
});

test("Codemode cap keeps complete read groups and trailing images without orphan snapshot markers", async () => {
  const row = { type: "text" as const, readBoundary: "lines" as const, text: "1#1234|hello\n" };
  const meta = { type: "text" as const, readBoundary: "metadata" as const, text: "[Snapshot edit] snapshot=snap_fixture; editable lines=1-1." };
  const large = { ...row, text: "1#5678|" + "source ".repeat(80) + "\n" };
  const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
  const source = [row, meta, large, { ...meta, text: "metadata ".repeat(300) }, image];
  const result = await capCodemodeOutput(source, 512);
  const notice = result.at(-1)!;
  assert.equal(notice.type, "text");
  if (notice.type !== "text") assert.fail();
  const path = /with read: (.+)\. Do not/.exec(notice.text)?.[1]; assert.ok(path);
  try {
    assert.ok(estimateToolOutputTokens(result).estimatedTokens <= 512);
    assert.equal(result[0], row); assert.equal(result[1], meta);
    assert.ok(result.includes(image));
    assert.equal(result.some((block: any) => block === large || block.text?.includes("1#5678")), false);
    assert.deepEqual(result.filter((b: any) => b.readBoundary).map((b: any) => b.readBoundary), ["lines", "metadata"]);
    assert.ok(readFileSync(path, "utf8").includes(large.text));
    assert.equal(source[2], large);
  } finally { removeOwned(path); }
});

test("partial annotations fit the combined capped result across text densities", async t => {
  const root = mkdtempSync(join(tmpdir(), "sp-codemode-cap-"));
  t.diagnostic(`ownedFixture=${root}`);
  const previous = { TMP: process.env.TMP, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR };
  process.env.TMP = root; process.env.TEMP = root; process.env.TMPDIR = root;
  try {
    for (let index = 0; index < 24; index++) {
      const lines = { type: "text" as const, readBoundary: "lines" as const, text: "1#1234|hello\n2#5678|world\n" };
      const metadata = { type: "text" as const, readBoundary: "metadata" as const, text: `[Snapshot edit] snapshot=snap_${index.toString(16).padStart(24, "0")}; editable lines=1-2.` };
      const annotation = "[TLG: fixture] " + "x".repeat(index) + "annotation 中文 123! ".repeat(1000);
      const result = await capCodemodeOutput([{ type: "text", text: "[CODEMODE_OK] Child calls: 1." }, lines, metadata, { type: "text", text: annotation }], 512);
      assert.equal(result[1], lines); assert.equal(result[2], metadata);
      assert.ok(estimateToolOutputTokens(result).estimatedTokens <= 512);
      const partial = result[3]; assert.ok(partial?.type === "text" && annotation.startsWith(partial.text));
    }
  } finally {
    for (const key of ["TMP", "TEMP", "TMPDIR"] as const) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("schema declarations and restored state reject oversized, recursive and deep data before expansion", () => {
  const cyclic: any = { type: "object", properties: {} }; cyclic.properties.self = cyclic;
  assert.equal(schemaToType(cyclic), "unknown");
  assert.equal(schemaToType({ const: "x".repeat(10 * 1024 * 1024) }), "unknown");
  let deep: any = { type: "string" };
  for (let i = 0; i < 100; i++) deep = { type: "array", items: deep };
  assert.equal(schemaToType(deep), "unknown");
  const store = new CodemodeStore();
  assert.throws(() => store.restore({ a: "x".repeat(10 * 1024 * 1024) }), /limit/);
  assert.equal(Object.keys(store.snapshot).length, 0);
});
