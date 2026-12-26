import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { createJiti, type TransformOptions } from "jiti";
import { bundledExtensionSources } from "../scripts/bundled-extension-sources.ts";
import sessionUi from "../.sp/extensions/session-ui.ts";
import tps from "../.sp/extensions/session-ui/tps.ts";
import { captureBundledArguments } from "./helpers/bundled-launcher.ts";
import { VERSION } from "../packages/coding-agent/src/config.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const extensionRoot = join(root, "packages", "extensions");
const removed = ["session-tool-errors", "tool-input-repair-telemetry", "structured-readonly-command"];
const retainedEntries = [
  "./auxiliary-vision/index.ts",
  "./browser-use/index.ts",
  "./false-success-guard/index.ts",
  "./resource-lifecycle-guard/index.ts",
  "./session-management/index.ts",
  "./session-search/index.ts",
  "./skills/index.ts",
  "./subagent/index.ts",
  "./tool-loop-guardrails/index.ts",
  "./web-search/index.ts",
];

function json(path: string): any {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("bundled reports are removed while retained extensions keep their loading order and accept the host", async () => {
  assert.deepEqual(json(join(extensionRoot, "package.json")).pi.extensions, retainedEntries);
  for (const entry of retainedEntries) assert.ok(existsSync(resolve(extensionRoot, entry)), entry);
  for (const name of removed) assert.equal(existsSync(join(extensionRoot, name, "index.ts")), false);
  assert.ok(json(join(root, ".sp/config/settings.json")).packages.includes("../../packages/extensions"));
  for (const relative of [
    "extensions/subagent/regex.ts", "extensions/session-management/regex.ts",
    "mcp-bridge/src/regex.js", "project-context/src/regex.js", "statusline/src/regex.ts",
    "openai-server-compaction/src/regex.ts", "openai-fast-mode/src/regex.ts",
  ]) {
    const { SUPPORTED_SP_VERSION_PATTERN: supported } = await import(pathToFileURL(join(root, "packages", relative)).href);
    assert.equal(supported.test(VERSION), true, `${relative} must accept the current host`);
    const legacyCompatible = relative !== "extensions/session-management/regex.ts";
    assert.equal(supported.test("0.84.1"), legacyCompatible, `${relative} must match its supported host APIs`);
    if (!legacyCompatible) {
      const peer = json(join(extensionRoot, "session-management/package.json")).peerDependencies["@super-pi/coding-agent"];
      assert.equal(peer, "^1.0.0");
      assert.equal(json(join(root, "package-lock.json")).packages["packages/extensions/session-management"].peerDependencies["@super-pi/coding-agent"], peer);
    }
    for (const version of ["0.83.1", "0.85.0", "2.0.0", "unknown"]) {
      assert.equal(supported.test(version), false, `${relative} must reject ${version}`);
    }
  }
});

test("the real launcher assembles default resources and honors explicit isolation flags", t => {
  const fixture = mkdtempSync(join(tmpdir(), "sp-bundled-extensions-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const allResources = ["--extension", "--skill", "--prompt-template"];
  const childGuard = join(extensionRoot, "subagent/child-guard.ts");
  const dynamicRoot = join(root, "packages/dynamic-instructions");
  const dynamicEntries = json(join(dynamicRoot, "package.json")).pi.extensions;
  assert.equal(dynamicEntries.length, 1);
  const dynamicEntry = resolve(dynamicRoot, dynamicEntries[0]);
  const cases = [
    { args: ["--help"], omitted: [] },
    { args: ["--no-extensions", "--no-skills", "--no-prompt-templates", "--extension", childGuard, "--help"], omitted: allResources },
    { args: ["-ne", "-ns", "-np", "--help"], omitted: allResources },
    { args: ["--no-extensions", "--help"], omitted: ["--extension"] },
    { args: ["--system-prompt", "--no-extensions", "--help"], omitted: [] },
    { args: ["--", "--no-extensions", "list"], omitted: [] },
    { args: ["--model", "list", "--help"], omitted: [] },
    { args: ["list"], omitted: allResources },
    { args: ["--no-extensions", "--extension", dynamicEntry, "--help"], omitted: ["--extension"] },
  ];
  const results = captureBundledArguments(root, fixture, cases.map(entry => entry.args));
  const args = results[0]!;
  const expected: string[] = [];
  const settingsDir = join(root, ".sp/config");
  for (const packageSource of json(join(settingsDir, "settings.json")).packages) {
    const packageDir = resolve(settingsDir, packageSource);
    const manifest = json(join(packageDir, "package.json"));
    for (const [field, flag] of [["extensions", "--extension"], ["skills", "--skill"], ["prompts", "--prompt-template"]]) {
      for (const entry of manifest.pi?.[field] ?? []) expected.push(flag, resolve(packageDir, entry));
    }
  }
  for (const entry of readdirSync(join(root, ".sp/extensions"), { withFileTypes: true })) {
    if (entry.isFile() && /\.(?:js|ts)$/u.test(entry.name)) expected.push("--extension", join(root, ".sp/extensions", entry.name));
  }
  for (const [directory, flag] of [["skills", "--skill"], ["prompts", "--prompt-template"]]) {
    const path = join(root, ".sp", directory);
    if (existsSync(path)) expected.push(flag, path);
  }
  assert.deepEqual(args, [...expected, "--help"]);
  for (const [index, entry] of cases.entries()) {
    const bundled = expected.filter((_, i) => !entry.omitted.includes(expected[i - i % 2]!));
    assert.deepEqual(results[index], [...bundled, ...entry.args], JSON.stringify(entry.args));
  }
  for (let index = 1; index < expected.length; index += 2) assert.ok(existsSync(expected[index]), expected[index]);
  const paths = args.filter((_, index) => index > 0 && args[index - 1] === "--extension");
  assert.equal(paths.filter(path => path === dynamicEntry).length, 1);
  assert.equal(results[3]!.includes(dynamicEntry), false);
  assert.equal(results.at(-1)!.filter(path => path === dynamicEntry).length, 1);
  assert.deepEqual(paths.filter(path => path.startsWith(join(root, ".sp/extensions"))), [join(root, ".sp/extensions/session-ui.ts")]);
  assert.deepEqual(paths.filter(path => path.startsWith(extensionRoot + "/") || path.startsWith(extensionRoot + "\\")),
    retainedEntries.map(entry => resolve(extensionRoot, entry)));
  for (const name of removed) assert.ok(paths.every(path => !path.includes(name)));
});

test("built Node loads the cold bundled graph without loading the Babel transformer", t => {
  const fixture = mkdtempSync(join(tmpdir(), "sp-cold-bundled-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const [args] = captureBundledArguments(root, fixture, [["--help"]]);
  const paths = args!.filter((_, index) => args![index - 1] === "--extension");
  const probe = `
    import { createRequire } from "node:module";
    import { loadExtensions } from ${JSON.stringify(pathToFileURL(join(root, "packages/coding-agent/dist/core/extensions/loader.js")).href)};
    const require = createRequire(${JSON.stringify(join(root, "package.json"))});
    const result = await loadExtensions(${JSON.stringify(paths)}, process.cwd());
    console.log(JSON.stringify({
      errors: result.errors,
      paths: result.extensions.map(extension => extension.resolvedPath),
      babel: Object.keys(require.cache).some(path => path.endsWith("babel.cjs")),
    }));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    cwd: fixture, encoding: "utf8", timeout: 30_000, windowsHide: true,
    env: { ...process.env, TMP: fixture, TEMP: fixture, TMPDIR: fixture, HOME: fixture, USERPROFILE: fixture,
      SP_CODING_AGENT_DIR: join(fixture, "agent"), SP_OFFLINE: "1", JITI_FS_CACHE: "true", JITI_REBUILD_FS_CACHE: "false" },
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  assert.deepEqual(JSON.parse(child.stdout.trim()), { errors: [], paths, babel: false });
});

test("bundled transforms require matching source, path, options and intact output", async () => {
  const { useBundledTransforms, transformDigest, portableTransform } = await import(pathToFileURL(join(root, "packages/coding-agent/dist/core/extensions/bundled-transforms.js")).href);
  const filename = join(root, "packages/goal/src/index.ts").replaceAll("\\", "/");
  const source = readFileSync(filename, "utf8");
  const options: TransformOptions = { filename, source, ts: true, async: true, jsx: false, interopDefault: true, babel: {} };
  const fallback = () => ({ code: "fallback" });
  const jiti = createJiti(import.meta.url, { transform: fallback });
  useBundledTransforms(jiti);
  const transform = jiti.options.transform!;
  const { code } = transform(options);
  assert.notEqual(code, "fallback");
  if (process.platform === "win32" && /^[A-Za-z]:/.test(filename)) {
    for (const drive of [filename[0].toUpperCase(), filename[0].toLowerCase()]) {
      assert.equal(transform({ ...options, filename: drive + filename.slice(1) }).code, code, drive);
    }
    const foreign = filename[0].toLowerCase() === "d" ? "E" : "D";
    assert.equal(transform({ ...options, filename: foreign + filename.slice(1) }).code, "fallback");
  }
  assert.notEqual(transformDigest(filename, source, code), transformDigest(filename, source, code + "x"));
  const other = filename + ".probe.ts";
  assert.equal(portableTransform(filename, JSON.stringify(filename), other, JSON.stringify(other)), undefined,
    "unrecognized absolute paths cannot become a shared transform");
  const literal = JSON.stringify(pathToFileURL(filename).href);
  assert.equal(portableTransform(filename, literal, other, literal), literal, "a source literal is not an injected URL");
  for (const change of [
    { filename: filename + ".ts" }, { source: source + "// edit" }, { interopDefault: false },
    { filename: filename.replace("/packages/", "/packages/../packages/") },
    { filename: filename.replace("/goal/", "/Goal/") },
    { async: false }, { jsx: true }, { babel: { sourceMaps: true } },
  ]) assert.equal(transform({ ...options, ...change }).code, "fallback");
  for (const override of [{ fsCache: false }, { rebuildFsCache: true }, { sourceMaps: true }]) {
    const custom = createJiti(import.meta.url, { transform: fallback, ...override });
    useBundledTransforms(custom);
    assert.equal(custom.options.transform, fallback);
  }
});

test("incremental extension builds retire only stale generated transforms after a successful traversal", t => {
  const moved = mkdtempSync(join(tmpdir(), "sp transform cleanup-"));
  t.after(() => rmSync(moved, { recursive: true, force: true }));
  const dist = "packages/coding-agent/dist/core/extensions";
  const script = "scripts/build-extension-transforms.mjs";
  for (const path of [script, "scripts/bundled-extension-sources.ts", dist + "/bundled-transforms.js"]) {
    cpSync(join(root, path), join(moved, path));
  }
  const require = createRequire(import.meta.url);
  cpSync(dirname(require.resolve("jiti/package.json")), join(moved, "node_modules/jiti"), { recursive: true });
  cpSync(require.resolve("typescript"), join(moved, "node_modules/typescript/index.js"));
  writeFileSync(join(moved, "node_modules/typescript/package.json"), '{"main":"index.js"}');
  writeFileSync(join(moved, "package.json"), '{"type":"module"}');
  mkdirSync(join(moved, ".sp/config"), { recursive: true });
  writeFileSync(join(moved, ".sp/config/settings.json"), '{"packages":[]}');
  const extensions = join(moved, ".sp/extensions");
  mkdirSync(extensions);
  const source = join(extensions, "fixture.ts");
  writeFileSync(source, "export const version = 1;");
  const run = () => spawnSync(process.execPath, [script], { cwd: moved, encoding: "utf8", timeout: 30000 });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const dir = join(moved, dist, "bundled-transforms");
  const key = (name: string) => createHash("sha256").update(name).digest("hex") + ".json";
  const old = key(".sp/extensions/fixture.ts");
  assert.deepEqual(readdirSync(dir), [old]);
  const absolute = key(source.replaceAll("\\", "/"));
  cpSync(join(dir, old), join(dir, absolute));
  writeFileSync(join(dir, "notes.json"), "[]");
  const unrelated = key("unrelated");
  writeFileSync(join(dir, unrelated), '{"retain":true}');
  const marker = key("unsupported");
  writeFileSync(join(dir, marker), "[]");
  rmSync(source);
  const next = join(extensions, "next.ts");
  writeFileSync(next, "export const broken = ;");
  const failed = run();
  assert.notEqual(failed.status, 0);
  assert.ok(existsSync(join(dir, old)) && existsSync(join(dir, absolute)));
  writeFileSync(next, "export const version = 2;");
  for (let i = 0; i < 2; i++) {
    const built = run();
    assert.equal(built.status, 0, built.stderr);
    assert.deepEqual(readdirSync(dir).sort(), ["notes.json", unrelated, key(".sp/extensions/next.ts")].sort());
    assert.deepEqual(json(join(dir, unrelated)), { retain: true });
  }
  const linked = join(moved, "linked-output");
  mkdirSync(linked);
  writeFileSync(join(linked, marker), "[]");
  rmSync(dir, { recursive: true });
  symlinkSync(linked, dir, process.platform === "win32" ? "junction" : "dir");
  const guarded = run();
  assert.notEqual(guarded.status, 0);
  assert.match(guarded.stderr, /Expected the bundled transform directory/);
  assert.deepEqual(readdirSync(linked), [marker]);
});

test("moved precompiled graph matches fresh jiti including embedded module URLs", async t => {
  const moved = mkdtempSync(join(tmpdir(), "sp moved # $& 中文-"));
  t.after(() => rmSync(moved, { recursive: true, force: true }));
  const path = "packages/coding-agent/dist/core/extensions";
  mkdirSync(join(moved, path), { recursive: true });
  writeFileSync(join(moved, "package.json"), '{"type":"module"}');
  const jitiPackage = createRequire(import.meta.url).resolve("jiti/package.json");
  cpSync(jitiPackage, join(moved, "node_modules/jiti/package.json"));
  for (const file of ["bundled-transforms.js", "bundled-transforms"]) {
    cpSync(join(root, path, file), join(moved, path, file), { recursive: true });
  }
  const { useBundledTransforms } = await import(pathToFileURL(join(moved, path, "bundled-transforms.js")).href);
  const fresh = createJiti(import.meta.url, { fsCache: false }).options.transform!;
  const jiti = createJiti(import.meta.url, { fsCache: true, transform: () => ({ code: "fallback" }) });
  useBundledTransforms(jiti);
  let checked = 0, relocated = 0;
  for (const file of bundledExtensionSources().visited) {
    if (file.endsWith(".d.ts")) continue;
    const filename = join(moved, file.slice(root.length)).replaceAll("\\", "/");
    const options = { filename, source: readFileSync(file, "utf8"), ts: true, async: true, jsx: false, interopDefault: true, babel: {} };
    const actual = jiti.options.transform!(options).code;
    assert.notEqual(actual, "fallback", filename);
    const expected = fresh(options).code;
    assert.ok(actual === expected, filename);
    if (expected.includes(pathToFileURL(filename).href)) {
      relocated++;
      if (process.platform === "win32" && /^[A-Za-z]:/.test(filename)) {
        const flipped = (filename[0] === filename[0].toUpperCase() ? filename[0].toLowerCase() : filename[0].toUpperCase()) + filename.slice(1);
        const alternate = { ...options, filename: flipped };
        assert.ok(jiti.options.transform!(alternate).code === fresh(alternate).code, flipped);
      }
    }
    checked++;
  }
  assert.ok(checked > 0 && relocated > 0);
});

test("the built launcher loads only requested extensions in isolated runs", t => {
  const fixture = mkdtempSync(join(tmpdir(), "sp-minimal-launcher-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const agent = join(fixture, "agent");
  mkdirSync(join(agent, "extensions"), { recursive: true });
  writeFileSync(join(agent, "extensions/unwanted.js"), 'throw new Error("User discovery must be disabled");');
  const probe = join(fixture, "probe.mjs");
  writeFileSync(probe, `
    import { DefaultResourceLoader } from ${JSON.stringify(pathToFileURL(join(root, "packages/coding-agent/dist/core/resource-loader.js")).href)};
    const reload = DefaultResourceLoader.prototype.reload;
    DefaultResourceLoader.prototype.reload = async function (...args) {
      const result = await reload.apply(this, args);
      const loaded = this.getExtensions();
      process.stderr.write('MINIMAL_RESOURCES:' + JSON.stringify({
        paths: loaded.extensions.map(extension => extension.resolvedPath),
        errors: loaded.errors, factories: this.extensionFactories.length,
      }) + '\\n');
      return result;
    };
  `);
  const childGuard = join(extensionRoot, "subagent/child-guard.ts");
  for (const explicit of [[],
    ["--extension", join(root, ".sp/extensions/session-ui/tps.ts")],
    ["--extension", join(root, ".sp/extensions/session-ui/prompt-url-widget.ts")],
    ["--extension", childGuard], ["--extension", join(extensionRoot, "resource-lifecycle-guard/index.ts"), "--extension", join(extensionRoot, "subagent/index.ts")], ["--extension", join(extensionRoot, "session-management/index.ts")]]) {
    const child = spawnSync(process.execPath, [
      "--import", pathToFileURL(join(root, "tests/fixtures/native-offline-preload.mjs")).href,
      "--import", pathToFileURL(probe).href, join(root, "scripts/superpi.mjs"),
      "--offline", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-context-files", "--no-mcp", ...explicit, "--help",
    ], { cwd: fixture, encoding: "utf8", timeout: 20_000, maxBuffer: 512 * 1024, windowsHide: true,
      env: { ...process.env, HOME: fixture, USERPROFILE: fixture, SP_CODING_AGENT_DIR: agent } });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    assert.match(child.stderr, /NATIVE_NETWORK_ATTEMPTS:0/);
    const records = [...child.stderr.matchAll(/^MINIMAL_RESOURCES:(.+)$/gm)];
    assert.equal(records.length, 1, child.stderr);
    assert.deepEqual(JSON.parse(records[0]![1]!), { paths: explicit.filter((_, index) => index % 2 === 1), errors: [], factories: 0 });
  }
});

test("runtime source no longer registers either report command", () => {
  const pending = [join(root, "packages"), join(root, ".sp/extensions")];
  const registrations: string[] = [];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (["node_modules", "dist", "tests", "vendor"].includes(entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { pending.push(path); continue; }
      if (!entry.isFile() || !/\.(?:[cm]?[jt]s|tsx)$/u.test(entry.name)) continue;
      const text = readFileSync(path, "utf8");
      if (!text.includes("registerCommand")) continue;
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === "registerCommand") {
          const name = node.arguments[0];
          if (name && ts.isStringLiteralLike(name)) registrations.push(name.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  assert.ok(registrations.length > 0, "registration scan must inspect active extensions");
  assert.equal(registrations.includes("tool-errors"), false);
  assert.equal(registrations.includes("tool-repairs"), false);
});

test("the bundled session UI registers each feature once and consumes headless timers", t => {
  const handlers = new Map<string, (...args: any[]) => void>();
  sessionUi({ on(name: string, handler: (...args: any[]) => void) {
    assert.equal(handlers.has(name), false, name);
    handlers.set(name, handler);
  } } as never);
  assert.deepEqual([...handlers.keys()], ["before_agent_start", "session_start", "session_tree", "session_shutdown", "agent_start", "agent_end"]);
  t.mock.method(Date, "now", () => 1000);
  handlers.get("agent_start")!();
  handlers.get("agent_end")!({}, { hasUI: false });
  t.mock.method(Date, "now", () => 2000);
  handlers.get("agent_end")!({ messages: [{ role: "assistant", usage: { output: 10 } }] }, {
    hasUI: true, ui: { notify() { assert.fail("stale elapsed time"); } },
  });
});

test("TPS retains agent listeners, usage totals, elapsed time, and UI notification", t => {
  const handlers = new Map<string, (...args: any[]) => void>();
  tps({ on(name: string, handler: (...args: any[]) => void) { handlers.set(name, handler); } } as never);
  assert.deepEqual([...handlers.keys()], ["agent_start", "agent_end"]);
  t.mock.method(Date, "now", () => 1000);
  handlers.get("agent_start")!();
  t.mock.method(Date, "now", () => 3000);
  const notices: unknown[][] = [];
  handlers.get("agent_end")!({ messages: [
    { role: "user" },
    { role: "assistant", usage: { input: 10, output: 20, cacheRead: 2, cacheWrite: 3, totalTokens: 35 } },
    { role: "assistant", usage: { input: 15, output: 30, cacheRead: 3, cacheWrite: 4, totalTokens: 52 } },
  ] }, { hasUI: true, ui: { notify(...args: unknown[]) { notices.push(args); } } });
  assert.deepEqual(notices, [["TPS 25.0 tok/s. out 50, in 25, cache r/w 5/7, total 87, 2.0s", "info"]]);
});

test("source-loaded extensions name their real .ts files in relative imports", () => {
  // jiti probes about 60 candidate paths before it retries "./x.js" as "./x.ts".
  // One extension written that way cost 6,384 failed stat calls and ~75 ms at startup.
  const { visited, mismatched } = bundledExtensionSources();
  assert.ok(visited.size > 150, `walked only ${visited.size} extension source files`);
  assert.deepEqual(mismatched, [], 'write the relative import with its ".ts" extension');
});
