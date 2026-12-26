import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { mxcFileFixture } from "./helpers/mxc-file-fixture.ts";
import { CODEMODE_DESCRIPTION } from "../packages/coding-agent/src/core/codemode-constants.ts";
import { MXC_FILE_RUNTIME_ASSETS, MXC_FILE_WORKER_PATH } from "../packages/coding-agent/src/core/files/file-runtime-assets.mjs";
import { MAX_SEARCH_EXCLUSIONS_PER_CALL } from "../packages/coding-agent/src/core/sandbox/mxc-file-limits.mjs";

test("the CodeMode find example matches sandbox literal path filtering", t => {
  const f = mxcFileFixture(t);
  fs.mkdirSync(path.join(f.input, "src"));
  fs.writeFileSync(path.join(f.input, "src", "example.ts"), "");
  assert.match(CODEMODE_DESCRIPTION, /host glob, sandbox literal path substring/);
  assert.ok(CODEMODE_DESCRIPTION.includes('tools.find({pattern:"example.ts",path:"src"})'));
  const miss = f.invoke("find", { path: "src", pattern: "*.ts" });
  assert.equal(miss.search.coverageComplete, true);
  assert.equal(miss.text, "(no matches)");
  const hit = f.invoke("find", { path: "src", pattern: "example.ts" });
  assert.equal(hit.text, path.join("src", "example.ts"));
});

test("MXC reads detect growth without expanding the admitted buffer", t => {
  const f = mxcFileFixture(t), file = path.join(f.input, "growing.txt"); fs.writeFileSync(file, "original");
  const io = Object.create(fs); let reads = 0;
  io.readSync = (...args: any[]) => {
    const result = (fs.readSync as any)(...args);
    if (++reads === 2) fs.appendFileSync(file, "changed");
    return result;
  };
  const reply = f.invoke("read", { path: "growing.txt" }, "read-only", io);
  assert.equal(reply.ok, false); assert.match(reply.error, /changed during read/); assert.equal(reply.noEffects, true);
});

test("MXC search scopes files and directories, bounds rows and preserves no-match results", t => {
  const f = mxcFileFixture(t); fs.mkdirSync(path.join(f.input, "search")); fs.mkdirSync(path.join(f.input, "unrelated"));
  for (let i = 0; i < 201; i++) fs.writeFileSync(path.join(f.input, "search", i + ".txt"), "needle\n");
  const io = Object.create(fs); io.opendirSync = (name: string, ...args: any[]) => {
    assert.notEqual(name, path.join(f.input, "unrelated")); return (fs.opendirSync as any)(name, ...args);
  };
  const grep = f.invoke("grep", { path: "search", pattern: "needle" }, "read-only", io);
  assert.equal(grep.ok, true); assert.match(grep.text, /Results truncated/); assert.equal(grep.text.split("\n").length, 201);
  assert.equal(f.invoke("grep", { path: "search/0.txt", pattern: "absent" }).text, "(no matches)");
  const exact = f.invoke("grep", { path: "search/0.txt", pattern: "needle" }); assert.equal(exact.text, "search/0.txt:1:needle");
});

test("MXC search keeps the complete JSON response within the transport budget", t => {
  const f = mxcFileFixture(t), scope = path.join("中".repeat(70), "文".repeat(70), "字".repeat(70));
  fs.mkdirSync(path.join(f.input, scope), { recursive: true });
  for (let index = 0; index < 200; index++) fs.writeFileSync(path.join(f.input, scope, index + ".txt"), "中".repeat(256));
  const reply = f.invoke("grep", { path: scope, pattern: "中" });
  assert.equal(reply.ok, true); assert.match(reply.text, /Results truncated/);
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) + 1 <= 256 * 1024);
  assert.ok(reply.text.startsWith("[Search status:")); assert.ok(reply.text.includes(scope));
});

test("packaged controlled worker loads its real module assets and emits facts (host process, not isolation)", t => {
  const f = mxcFileFixture(t);
  const dist = new URL("../packages/coding-agent/dist/core/sandbox/", import.meta.url);
  for (const [source, name] of MXC_FILE_RUNTIME_ASSETS) {
    const target = path.join(f.runtime, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(new URL(source, dist), target);
  }
  fs.writeFileSync(path.join(f.input, "hits"), "needle needle\nneedle");
  const request = path.join(f.runtime, "request.json");
  fs.writeFileSync(request, JSON.stringify({ id: "dist", workspaces: [f.input], exchange: f.exchange, mode: "read-only", operation: "grep",
    input: { pattern: "needle" } }));
  const result = spawnSync(process.execPath, [path.join(f.runtime, MXC_FILE_WORKER_PATH), request], { encoding: "utf8", timeout: 5000,
    env: { ...process.env, TMP: f.root, TEMP: f.root, TMPDIR: f.root } });
  assert.equal(result.status, 0, result.stderr); const reply = JSON.parse(result.stdout);
  assert.equal(reply.ok, true); assert.equal(reply.search.outputMode, "content"); assert.equal(reply.search.coverageComplete, true); assert.equal(reply.text, "hits:1:needle needle\nhits:2:needle");
});

test("MXC worker reads and searches literal @ paths", t => {
  const f = mxcFileFixture(t);
  for (const name of ["types", "@types"]) {
    fs.mkdirSync(path.join(f.input, name));
    fs.writeFileSync(path.join(f.input, name, "file.txt"), name);
  }
  assert.match(f.invoke("read", { path: "@types/file.txt" }).text, /@types/);
  assert.equal(f.invoke("grep", { path: "@types", pattern: "types" }).text, path.join("@types", "file.txt") + ":1:@types");
});

test("MXC grep enforces top-level excludedPaths across scopes and rejects invalid entries", t => {
  const f = mxcFileFixture(t);
  const dist = new URL("../packages/coding-agent/dist/core/sandbox/", import.meta.url);
  for (const [source, name] of MXC_FILE_RUNTIME_ASSETS) {
    const target = path.join(f.runtime, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(new URL(source, dist), target);
  }
  const write = (rel: string, content: string) => {
    const full = path.join(f.input, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content);
  };
  write("custom-agent/config/auth.json", "sentinel-custom-auth");
  write("custom-agent/config/settings.json", "sentinel-custom-settings");
  write("extra-agent/config/auth.json", "sentinel-extra-auth");
  write(".sp/agent/config/auth.json", "sentinel-sp-auth");
  write(".sp/agent/config/settings.json", "sentinel-sp-settings");
  write("absent-agent/config/settings.json", "sentinel-absent-settings");
  write("src/ok.ts", "sentinel-src");
  if (process.platform === "win32") {
    write("mixed-agent/Config/AUTH.JSON", "sentinel-mixed-auth");
    write("mixed-agent/Config/ok.json", "sentinel-mixed-ok");
  }
  const requestFile = path.join(f.runtime, "request.json"), worker = path.join(f.runtime, MXC_FILE_WORKER_PATH);
  const run = (input: Record<string, unknown>, excludedPaths?: unknown) => {
    const payload: Record<string, unknown> = { id: "ex", workspaces: [f.input], exchange: f.exchange, mode: "read-only", operation: "grep", input };
    if (excludedPaths !== undefined) payload.excludedPaths = excludedPaths;
    fs.writeFileSync(requestFile, JSON.stringify(payload));
    const result = spawnSync(process.execPath, [worker, requestFile], { encoding: "utf8", timeout: 5000,
      env: { ...process.env, TMP: f.root, TEMP: f.root, TMPDIR: f.root } });
    return JSON.parse(result.stdout);
  };
  const root = run({ pattern: "sentinel" }, ["custom-agent/config/auth.json", "extra-agent/config/auth.json"]);
  assert.equal(root.ok, true); assert.equal(root.search.coverageComplete, true);
  assert.doesNotMatch(root.text, /sentinel-custom-auth|sentinel-extra-auth|sentinel-sp-auth/);
  assert.match(root.text, /sentinel-custom-settings/); assert.match(root.text, /sentinel-src/);
  assert.equal(root.search.excludedProtected >= 3, true);

  const files = run({ pattern: "sentinel", outputMode: "files" }, ["custom-agent/config/auth.json", "extra-agent/config/auth.json"]);
  assert.equal(files.ok, true); assert.doesNotMatch(files.text, /auth\.json/);

  const sp = run({ path: ".sp/agent/config", pattern: "sentinel" }, ["auth.json"]);
  assert.equal(sp.ok, true); assert.equal(sp.search.excludedProtected, 1); assert.equal(sp.search.coverageComplete, true);
  assert.doesNotMatch(sp.text, /sentinel-sp-auth/); assert.match(sp.text, /sentinel-sp-settings/);

  if (process.platform === "win32") {
    const mixed = run({ path: "mixed-agent", pattern: "sentinel" }, ["config/auth.json"]);
    assert.equal(mixed.ok, true); assert.equal(mixed.search.excludedProtected, 1);
    assert.doesNotMatch(mixed.text, /sentinel-mixed-auth/); assert.match(mixed.text, /sentinel-mixed-ok/);
    write("CAFÉ/config/auth.json", "sentinel-cafe-auth");
    write("CAFÉ/config/ok.json", "sentinel-cafe-ok");
    write("Iİ/config/auth.json", "sentinel-dotted-auth");
    write("Iİ/config/ok.json", "sentinel-dotted-ok");
    const unicode = run({ path: ".", pattern: "sentinel" }, ["CAFÉ/config/auth.json".toLowerCase(), "Iİ/config/auth.json".toLowerCase()]);
    assert.equal(unicode.ok, true); assert.equal(unicode.search.coverageComplete, true);
    assert.doesNotMatch(unicode.text, /sentinel-cafe-auth|sentinel-dotted-auth/);
    assert.match(unicode.text, /sentinel-cafe-ok/); assert.match(unicode.text, /sentinel-dotted-ok/);
    assert.equal(unicode.search.excludedProtected, 3);
  }

  const absent = run({ path: "absent-agent/config", pattern: "sentinel" }, ["auth.json"]);
  assert.equal(absent.ok, true); assert.equal(absent.search.excludedProtected, 0); assert.equal(absent.search.coverageComplete, true);
  assert.match(absent.text, /sentinel-absent-settings/);

  const exact = run({ path: "custom-agent/config/auth.json", pattern: "sentinel" }, ["."]);
  assert.equal(exact.ok, true); assert.equal(exact.text, "(no matches)");
  assert.equal(exact.search.excludedProtected, 1); assert.equal(exact.search.scannedFiles, 0);

  const spoof = run({ pattern: "sentinel-src", excludedPaths: ["src/ok.ts"] });
  assert.equal(spoof.ok, true); assert.match(spoof.text, /sentinel-src/);

  write("secret/deep.txt", "sentinel-secret-deep");
  write("secret-other/ok.txt", "sentinel-secret-other");
  write("many/a.txt", "sentinel-many-a");
  write("many/b.txt", "sentinel-many-b");
  write("many/c.txt", "sentinel-many-c");
  write("many/d.txt", "sentinel-many-d");
  write("many/e.txt", "sentinel-many-e");
  write("many/keep.txt", "sentinel-many-keep");
  const dirAndMany = run({ pattern: "sentinel" }, ["secret", "many/a.txt", "many/b.txt", "many/c.txt", "many/d.txt", "many/e.txt"]);
  assert.equal(dirAndMany.ok, true); assert.equal(dirAndMany.search.coverageComplete, true);
  assert.doesNotMatch(dirAndMany.text, /sentinel-secret-deep|sentinel-many-[abcde]/);
  assert.match(dirAndMany.text, /sentinel-secret-other/);
  assert.match(dirAndMany.text, /sentinel-many-keep/);

  if (process.platform === "win32") {
    write("\u212a-dir/hidden.txt", "sentinel-kelvin-hidden");
    write("\u03a3-dir/hidden.txt", "sentinel-sigma-hidden");
    write("A\u03a3-dir/hidden.txt", "sentinel-final-sigma-hidden");
    const fold = run({ pattern: "sentinel" }, ["k-dir", "\u03c3-dir", "a\u03c2-dir"]);
    assert.equal(fold.ok, true); assert.equal(fold.search.coverageComplete, true);
    assert.doesNotMatch(fold.text, /sentinel-kelvin-hidden|sentinel-sigma-hidden|sentinel-final-sigma-hidden/);
  }

  for (const invalid of [["../outside"], new Array(MAX_SEARCH_EXCLUSIONS_PER_CALL + 1).fill("a"), [], [""], [path.join(f.input, "src", "ok.ts")], "auth.json"]) {
    const bad = run({ pattern: "sentinel" }, invalid);
    assert.equal(bad.ok, false, JSON.stringify(invalid)); assert.equal(bad.noEffects, true);
  }
});
