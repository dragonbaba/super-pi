import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { createHmac } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error JavaScript extension package.
import { McpSchemaCache, configFingerprint, prepareSchemaCache } from "../packages/mcp-bridge/src/schema-cache.js";

const TOOLS = [{ name: "lookup", inputSchema: { type: "object" } }];
const CONFIG = { source: "global", transport: "http", url: "https://fixture.invalid/mcp", maxTools: 64,
	headers: { Authorization: "Bearer fixture-guessable-secret" }, env: { TOKEN: "fixture-env-secret" }, args: ["fixture-arg-secret"] };

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "sp-mcp-cache-key-"));
	t.diagnostic(`ownedFixture=${root}`);
	const previous = process.env.SP_CODING_AGENT_DIR;
	t.after(() => {
		try {
			if (previous === undefined) delete process.env.SP_CODING_AGENT_DIR;
			else process.env.SP_CODING_AGENT_DIR = previous;
		} finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
	});
	process.env.SP_CODING_AGENT_DIR = root;
	const path = join(root, "cache", "mcp-schemas-v1.json");
	const keyPath = join(root, "mcp-activation.key");
	return { root, path, keyPath };
}

test("schema cache persists only domain-separated keyed identities and reopens with the same key", t => {
	const f = fixture(t);
	const key = Buffer.alloc(32, 7); writeFileSync(f.keyPath, key);
	const cache = new McpSchemaCache();
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), true);
	const text = readFileSync(f.path, "utf8"), data = JSON.parse(text);
	const unkeyed = configFingerprint(CONFIG, f.root);
	assert.equal(text.includes(unkeyed), false, "cache must not persist an offline verifier for configuration secrets");
	for (const secret of ["fixture-guessable-secret", "fixture-env-secret", "fixture-arg-secret"]) assert.equal(text.includes(secret), false);
	assert.equal(data.version, 3);
	assert.match(data.entries[0].fingerprint, /^[0-9a-f]{64}$/);
	assert.notEqual(data.entries[0].fingerprint, createHmac("sha256", key).update(unkeyed).digest("hex"), "cache and activation identities have different domains");
	assert.deepEqual(new McpSchemaCache().get(CONFIG, f.root).tools, cache.get(CONFIG, f.root).tools);
});

test("schema cache preserves long tool instructions and invalidates old truncated fingerprints", t => {
	const f = fixture(t), key = Buffer.alloc(32, 7); writeFileSync(f.keyPath, key);
	const description = "instructions ".repeat(500) + "FINAL_REQUIRED_INSTRUCTION";
	const cache = new McpSchemaCache();
	const outputSchema = { type: "object", properties: { answer: { type: "integer" } } };
	assert.equal(cache.put(CONFIG, f.root, [{ ...TOOLS[0], description, outputSchema }], null), true);
	const restored = new McpSchemaCache().get(CONFIG, f.root).tools[0];
	assert.equal(restored.description, description);
	assert.equal(restored.outputSchema?.properties.answer.type, "integer");
	const data = JSON.parse(readFileSync(f.path, "utf8"));
	delete data.entries[0].tools[0].outputSchema;
	writeFileSync(f.path, JSON.stringify(data));
	assert.equal(new McpSchemaCache().get(CONFIG, f.root).tools[0].description, description, "old cache remains readable");
	data.entries[0].fingerprint = createHmac("sha256", key).update("super-pi.mcp-schema-cache.v3\0").update(configFingerprint(CONFIG, f.root)).digest("hex");
	data.entries[0].tools[0].description = description.slice(0, 999) + "…";
	writeFileSync(f.path, JSON.stringify(data));
	assert.equal(new McpSchemaCache().get(CONFIG, f.root), null, "old abbreviated cache must be rediscovered");
	// v3.full-description entries never stored the destructive annotation that approval reads.
	data.entries[0].fingerprint = createHmac("sha256", key).update("super-pi.mcp-schema-cache.v3.full-description\0").update(configFingerprint(CONFIG, f.root)).digest("hex");
	data.entries[0].tools[0].description = description;
	writeFileSync(f.path, JSON.stringify(data));
	assert.equal(new McpSchemaCache().get(CONFIG, f.root), null, "cache without annotations must be rediscovered");
});

test("an individually uncacheable catalog preserves existing server entries and disk contents", t => {
	const f = fixture(t), cache = new McpSchemaCache();
	const other = { ...CONFIG, url: "https://other.invalid/mcp" };
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), true);
	assert.equal(cache.put(other, f.root, TOOLS, null), true);
	const before = readFileSync(f.path, "utf8"), beforeEntries = cache.serialize();
	const large = { name: "large", inputSchema: { type: "object" }, description: "x".repeat(2 * 1024 * 1024 - 150) };
	assert.ok(Buffer.byteLength(JSON.stringify(large), "utf8") < 2 * 1024 * 1024, "valid discovery payload leaves no room for cache envelope");
	assert.equal(cache.put(CONFIG, f.root, [large], null), false);
	assert.equal(cache.serialize(), beforeEntries);
	assert.equal(readFileSync(f.path, "utf8"), before);
	assert.equal(cache.entries.size, 2);
	const reopened = new McpSchemaCache();
	assert.equal(reopened.get(CONFIG, f.root).tools[0].name, "lookup");
	assert.equal(reopened.get(other, f.root).tools[0].name, "lookup");
});

test("a different machine key cannot reuse an existing schema cache", t => {
	const f = fixture(t); writeFileSync(f.keyPath, Buffer.alloc(32, 1));
	const cache = new McpSchemaCache(); assert.equal(cache.put(CONFIG, f.root, TOOLS, null), true);
	const before = JSON.parse(readFileSync(f.path, "utf8")).entries[0].fingerprint;
	writeFileSync(f.keyPath, Buffer.alloc(32, 2));
	const rekeyed = new McpSchemaCache();
	assert.equal(rekeyed.get(CONFIG, f.root), null);
	assert.equal(rekeyed.put(CONFIG, f.root, TOOLS, null), true);
	assert.notEqual(rekeyed.get(CONFIG, f.root).fingerprint, before);
	assert.ok(new McpSchemaCache().get(CONFIG, f.root));
});

test("prepared schema cache is consumed without rereading and is bound to its file path", t => {
	const f = fixture(t), cache = new McpSchemaCache();
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), true);
	const snapshot = prepareSchemaCache();
	unlinkSync(f.path);
	const prepared = new McpSchemaCache(f.path, snapshot);
	assert.deepEqual(prepared.get(CONFIG, f.root).tools, cache.get(CONFIG, f.root).tools);
	assert.equal(new McpSchemaCache(join(f.root, "other.json"), snapshot).get(CONFIG, f.root), null);
});

for (const route of ["prepare", "construct"]) test(`readable malformed cache envelopes are scrubbed without reuse: ${route}`, t => {
	const f = fixture(t), fingerprint = configFingerprint(CONFIG, f.root);
	mkdirSync(join(f.root, "cache"));
	mkdirSync(f.keyPath);
	const legacy = JSON.stringify({ version: 1, entries: [{ fingerprint }] });
	for (const payload of [
		"", `{"version":1,"entries":[{"fingerprint":"${fingerprint}"`, `${legacy} trailing garbage`,
		"null", "[]", JSON.stringify({ entries: [{ fingerprint }] }),
		JSON.stringify({ version: "2", entries: [{ fingerprint }] }),
		JSON.stringify({ version: 2, fingerprint }),
		JSON.stringify({ version: 2, entries: { fingerprint } }),
		JSON.stringify({ version: 99, entries: [{ fingerprint }] }),
	]) {
		writeFileSync(f.path, payload);
		const cache = route === "prepare" ? new McpSchemaCache(f.path, prepareSchemaCache(f.path)) : new McpSchemaCache(f.path);
		assert.equal(cache.get(CONFIG, f.root), null);
		assert.equal(cache.entries.size, 0);
		assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), { version: 3, entries: [] }, payload);
	}
});

for (const kind of ["missing", "directory", "symlink", "oversized"]) test(`cache scrubbing preserves file safety boundaries: ${kind}`, t => {
	const f = fixture(t), damaged = `{"version":1,"entries":[{"fingerprint":"${configFingerprint(CONFIG, f.root)}"`;
	mkdirSync(join(f.root, "cache"));
	const target = join(f.root, "symlink-target.json");
	if (kind === "directory") mkdirSync(f.path);
	else if (kind === "symlink") {
		writeFileSync(target, damaged);
		try { symlinkSync(target, f.path, "file"); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("OS denies fixture file symlinks"); return; }
			throw error;
		}
	} else if (kind === "oversized") writeFileSync(f.path, damaged.padEnd(2 * 1024 * 1024 + 1, " "));
	const snapshot = prepareSchemaCache(f.path);
	assert.equal(snapshot.data, undefined);
	assert.equal(existsSync(f.keyPath), false);
	if (kind === "missing") assert.equal(existsSync(f.path), false);
	else if (kind === "directory") assert.equal(lstatSync(f.path).isDirectory(), true);
	else if (kind === "symlink") {
		assert.equal(lstatSync(f.path).isSymbolicLink(), true);
		assert.equal(readFileSync(target, "utf8"), damaged);
	} else assert.equal(readFileSync(f.path, "utf8"), damaged.padEnd(2 * 1024 * 1024 + 1, " "));
});

for (const unavailable of ["directory", "invalid-size"]) test(`schema cache never falls back to unkeyed identities with a ${unavailable} key`, t => {
	const f = fixture(t);
	if (unavailable === "directory") mkdirSync(f.keyPath);
	else writeFileSync(f.keyPath, Buffer.alloc(1));
	const cache = new McpSchemaCache();
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), false);
	assert.equal(cache.get(CONFIG, f.root), null);
	assert.equal(cache.entries.size, 0);
});

for (const usableKey of [true, false]) test(`legacy unkeyed schema caches are scrubbed without reuse, usable key: ${usableKey}`, t => {
	const f = fixture(t);
	if (!usableKey) mkdirSync(f.keyPath);
	mkdirSync(join(f.root, "cache"));
	const unkeyed = configFingerprint(CONFIG, f.root);
	writeFileSync(f.path, JSON.stringify({ version: 1, entries: [{ fingerprint: unkeyed, updatedAt: Date.now(), serverInfo: null, tools: TOOLS }] }));
	const cache = new McpSchemaCache();
	assert.equal(cache.get(CONFIG, f.root), null);
	assert.equal(cache.entries.size, 0);
	const text = readFileSync(f.path, "utf8");
	assert.equal(text.includes(unkeyed), false);
	assert.deepEqual(JSON.parse(text), { version: 3, entries: [] });
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), usableKey);
});

test("keyed schema cache still isolates workspace and secret-bearing configuration changes", t => {
	const f = fixture(t), cache = new McpSchemaCache();
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), true);
	for (const changed of [
		{ ...CONFIG, headers: { Authorization: "different" } },
		{ ...CONFIG, env: { TOKEN: "different" } },
		{ ...CONFIG, args: ["different"] },
		{ ...CONFIG, url: "https://different.invalid/mcp" },
	]) assert.equal(cache.get(changed, f.root), null);
	assert.equal(cache.get(CONFIG, join(f.root, "other")), null);
	assert.ok(cache.get({ ...CONFIG, headers: { ...CONFIG.headers }, env: { ...CONFIG.env } }, f.root));
});

test("an unwritable legacy cache is never reused when its cleanup fails", t => {
	const f = fixture(t);
	mkdirSync(join(f.root, "cache"));
	const legacy = JSON.stringify({ version: 1, entries: [{ fingerprint: configFingerprint(CONFIG, f.root), updatedAt: Date.now(), tools: TOOLS }] });
	writeFileSync(f.path, legacy);
	mkdirSync(f.path + ".lock");
	const cache = new McpSchemaCache();
	assert.equal(cache.get(CONFIG, f.root), null);
	assert.equal(cache.entries.size, 0);
	assert.equal(readFileSync(f.path, "utf8"), legacy, "a denied write leaves the old file on disk, but unavailable to lookup");
});

test("stale writers merge against the latest disk state and never resurrect deleted entries", t => {
	const f = fixture(t), a = new McpSchemaCache(), b = new McpSchemaCache();
	const other = { ...CONFIG, url: "https://other.invalid/mcp" };
	assert.equal(a.put(CONFIG, f.root, TOOLS, null), true);
	assert.equal(b.put(other, f.root, TOOLS, null), true);
	const reopened = new McpSchemaCache();
	assert.ok(reopened.get(CONFIG, f.root));
	assert.ok(reopened.get(other, f.root));
	unlinkSync(f.path);
	assert.equal(b.put(other, f.root, TOOLS, null), true);
	assert.equal(new McpSchemaCache().get(CONFIG, f.root), null);
});

test("cache lock contention is cancellable and never publishes unsuccessful updates", async t => {
	const f = fixture(t), cache = new McpSchemaCache();
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), true);
	const before = cache.serialize();
	const lock = f.path + ".lock";
	mkdirSync(lock);
	const config = { ...CONFIG, startupTimeoutMs: 3000, url: "https://new.invalid/mcp" };
	const controller = new AbortController();
	const pending = cache.putAsync(config, f.root, TOOLS, null, controller.signal);
	controller.abort();
	assert.equal(await pending, false);
	assert.equal(cache.put(config, f.root, TOOLS, null), false);
	assert.equal(cache.serialize(), before);
	assert.equal(readFileSync(f.path, "utf8"), before);
	const retry = cache.putAsync(config, f.root, TOOLS, null);
	rmSync(lock, { recursive: true });
	assert.equal(await retry, true);
	assert.ok(new McpSchemaCache().get(config, f.root));
	assert.equal(existsSync(lock), false);
});

test("a failed replacement preserves the last admitted in-memory catalog", t => {
	const f = fixture(t), cache = new McpSchemaCache();
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), true);
	const previous = cache.serialize();
	unlinkSync(f.path);
	mkdirSync(f.path);
	assert.equal(cache.put(CONFIG, f.root, [{ name: "replacement" }], null), false);
	assert.equal(cache.serialize(), previous);
	assert.equal(lstatSync(f.path).isDirectory(), true);
	assert.equal(existsSync(f.path + ".lock"), false);
});

test("a concurrent key publication remains usable after a failed link", t => {
	const f = fixture(t);
	const mock = t.mock.method(fs, "linkSync", () => {
		writeFileSync(f.keyPath, Buffer.alloc(32, 9));
		throw Object.assign(new Error("fixture lost publication race"), { code: "EPERM" });
	});
	syncBuiltinESMExports();
	try {
		assert.equal(new McpSchemaCache().put(CONFIG, f.root, TOOLS, null), true);
		assert.ok(new McpSchemaCache().get(CONFIG, f.root));
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("Windows discovery retries a transient sharing violation without publishing the failed write",
	{ skip: process.platform !== "win32" }, async t => {
	const f = fixture(t), cache = new McpSchemaCache();
	assert.equal(cache.put(CONFIG, f.root, TOOLS, null), true);
	const original = fs.renameSync;
	let attempts = 0;
	const mock = t.mock.method(fs, "renameSync", (...args: Parameters<typeof original>) => {
		if (++attempts === 1) throw Object.assign(new Error("fixture sharing violation"), { code: "EPERM" });
		return original(...args);
	});
	syncBuiltinESMExports();
	try {
		const config = { ...CONFIG, url: "https://sharing.invalid", startupTimeoutMs: 3000 };
		const pending = cache.putAsync(config, f.root, TOOLS, null);
		assert.equal(cache.get(config, f.root), null);
		assert.equal(await pending, true);
		assert.ok(new McpSchemaCache().get(config, f.root));
		assert.equal(attempts, 2);
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("Windows lock-release sharing failures preserve discovery and release the directory",
	{ skip: process.platform !== "win32" }, async t => {
	const f = fixture(t), cache = new McpSchemaCache(), config = { ...CONFIG, startupTimeoutMs: 3000 };
	const original = fs.rmdirSync;
	let removals = 0;
	const mock = t.mock.method(fs, "rmdirSync", (...args: Parameters<typeof original>) => {
		if (args[0] === f.path + ".lock" && ++removals <= 2) {
			throw Object.assign(new Error("fixture sharing violation"), { code: "EACCES" });
		}
		return original(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(await cache.putAsync(config, f.root, TOOLS, null), true);
		assert.equal(removals, 3);
		assert.equal(existsSync(f.path + ".lock"), false);
		assert.ok(new McpSchemaCache().get(config, f.root));
		assert.equal(cache.put(config, f.root, [{ name: "next" }], null), true);
	} finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("independent processes retain every admitted cache entry", async t => {
	const f = fixture(t);
	const moduleUrl = new URL("../packages/mcp-bridge/src/schema-cache.js", import.meta.url).href;
	const script = `const { McpSchemaCache } = await import(process.argv[1]);
		const cache = new McpSchemaCache();
		const ok = await cache.putAsync(JSON.parse(process.argv[2]), process.argv[3], [{name:"lookup"}], null);
		if (!ok) throw new Error(cache.fingerprintKey ? "catalog publication failed" : "activation key unavailable");`;
	const run = promisify(execFile);
	const configs = Array.from({ length: 6 }, (_, i) => ({ url: "https://fixture.invalid/" + i, startupTimeoutMs: 5000 }));
	const children = await Promise.allSettled(configs.map(config => run(process.execPath, ["--input-type=module", "-e", script,
		moduleUrl, JSON.stringify(config), f.root], { env: { ...process.env, SP_CODING_AGENT_DIR: f.root }, timeout: 15000 })));
	for (const child of children) if (child.status === "rejected") throw child.reason;
	const reopened = new McpSchemaCache();
	for (const config of configs) assert.ok(reopened.get(config, f.root));
	assert.equal(existsSync(f.path + ".lock"), false);
});
