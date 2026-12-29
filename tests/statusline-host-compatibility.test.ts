import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
// Resolve the built host at runtime; a clean checkout can typecheck before dist exists.
const { loadExtensions } = await import(new URL("../packages/coding-agent/dist/core/extensions/loader.js", import.meta.url).href) as
	typeof import("../packages/coding-agent/src/core/extensions/loader.ts");

test("retired tool activity leaves a stable footer through nested CodeMode calls", async t => {
	const { registerStatusline } = await import(new URL("../packages/statusline/dist/statusline.js", import.meta.url).href);
	const { normalizeStatuslineConfig, settingsFilePath, createDefaultConfig } =
		await import(new URL("../packages/statusline/dist/settings.js", import.meta.url).href);
	const legacy = { segments: ["thinking", "tools", "tokens"], palette: { tools: { fg: "#ff0000" } },
		segmentText: { tools: { prefix: "legacy" } } };
	const { config, diagnostics } = normalizeStatuslineConfig(legacy);
	assert.deepEqual(diagnostics, []);
	assert.deepEqual(config.segments, ["thinking", "tokens"]);
	assert.ok(!createDefaultConfig().segments.includes("tools"));
	assert.ok(!("tools" in config.palette) && !("tools" in config.segmentText));
	assert.equal(normalizeStatuslineConfig({ segments: ["unknown"] }).diagnostics.length, 1);
	for (const segments of [
		["tools", "line_break", "model", "line_break", "cwd"],
		["model", "line_break", "tools", "line_break", "cwd"],
		["model", "line_break", "cwd", "line_break", "tools"],
	]) {
		const result = normalizeStatuslineConfig({ segments });
		assert.deepEqual(result.diagnostics, []);
		assert.deepEqual(result.config.segments, ["model", "line_break", "cwd"]);
	}
	const root = mkdtempSync(join(tmpdir(), "statusline-tools-"));
	const previous = process.env.SP_CODING_AGENT_DIR;
	process.env.SP_CODING_AGENT_DIR = root;
	const hooks = new Map();
	let requests = 0;
	let footer: { render(width: number): string[]; dispose(): void } | undefined;
	t.after(() => {
		footer?.dispose();
		if (previous === undefined) delete process.env.SP_CODING_AGENT_DIR;
		else process.env.SP_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	mkdirSync(join(root, "config"), { recursive: true });
	writeFileSync(settingsFilePath(root), JSON.stringify(legacy));
	const ctx = { mode: "tui", cwd: root, sessionManager: { getEntries: () => [] }, isProjectTrusted: () => false,
		ui: { setStatus() {}, notify(text: string) { assert.fail(text); }, setFooter(factory?: Function) {
			footer?.dispose();
			footer = factory?.({ requestRender() { requests++; } }, {},
				{ onBranchChange: () => () => {}, getExtensionStatuses: () => new Map() });
		} } };
	registerStatusline({ on: (name: string, cb: Function) => hooks.set(name, cb), getThinkingLevel: () => "xhigh" });
	const emit = (name: string, event = {}) => hooks.get(name)?.(event, ctx);
	emit("session_start");
	const before = footer!.render(120);
	assert.match(before.join(""), /xhigh/);
	assert.equal(hooks.has("tool_execution_start"), false);
	const parent = { toolName: "codemode", toolCallId: "outer" };
	const child = { toolName: "read", parentToolCallId: "outer" };
	requests = 0;
	emit("agent_start");
	emit("turn_start");
	for (let i = 0; i < 50; i++) {
		emit("tool_execution_start", parent);
		const count = i < 40 ? 1 : i < 48 ? 3 : 2;
		for (let j = 0; j < count; j++) {
			emit("tool_execution_start", child);
			assert.deepEqual(footer!.render(120), before);
			emit("tool_execution_end", child);
		}
		emit("tool_execution_end", parent);
		emit("message_end", { message: { role: "toolResult" } });
	}
	emit("turn_end");
	emit("agent_end");
	emit("agent_settled");
	assert.equal(requests, 0);
	emit("message_end", { message: { role: "toolResult", usage: { input: 7, output: 2 } } });
	assert.equal(requests, 1);
	assert.match(footer!.render(120).join(""), /↑7 ↓2/);
	emit("session_shutdown");
});

test("external usage notifications visit only newly appended entries and tolerate duplicate wakeups", async t => {
	const { registerStatusline } = await import(new URL("../packages/statusline/dist/statusline.js", import.meta.url).href);
	const { SessionManager } = await import("../packages/coding-agent/src/core/session-manager.ts");
	const root = mkdtempSync(join(tmpdir(), "statusline-usage-"));
	const old = process.env.SP_CODING_AGENT_DIR;
	process.env.SP_CODING_AGENT_DIR = root;
	t.after(() => {
		if (old === undefined) delete process.env.SP_CODING_AGENT_DIR;
		else process.env.SP_CODING_AGENT_DIR = old;
		rmSync(root, { recursive: true, force: true });
	});
	const manager = SessionManager.inMemory(root);
	const hooks = new Map(), events = new Map();
	const ctx = { mode: "rpc", cwd: root, sessionManager: manager, getContextUsage() {}, ui: { setStatus() {}, notify() {} } };
	registerStatusline({ on: (name: string, callback: unknown) => hooks.set(name, callback),
		events: { on: (name: string, callback: unknown) => events.set(name, callback) }, getThinkingLevel: () => "off" });
	for (let i = 0; i < 1000; i++) manager.appendCustomEntry("before");
	hooks.get("session_start")({}, ctx);
	const visit = t.mock.method(manager, "visitAppendedEntries");
	const cursor = manager.getAppendCursor();
	manager.appendSubagentUsage({ kind: "subagent", provider: "test", model: "child", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0,
		totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } } });
	const wake = events.get("session_usage_appended");
	wake(); wake();
	assert.equal(visit.mock.callCount(), 1);
	assert.equal(visit.mock.calls[0].arguments[0], cursor);
	hooks.get("session_tree")({}, ctx);
	wake();
	assert.equal(visit.mock.callCount(), 1);
});

test("footer lifecycle skips hidden history and restores visible usage across reload and tree changes", async t => {
	const { registerStatusline } = await import(new URL("../packages/statusline/dist/statusline.js", import.meta.url).href);
	const { settingsFilePath } = await import(new URL("../packages/statusline/dist/settings.js", import.meta.url).href);
	const { SessionManager } = await import("../packages/coding-agent/src/core/session-manager.ts");
	const root = mkdtempSync(join(tmpdir(), "statusline-history-"));
	const previous = process.env.SP_CODING_AGENT_DIR;
	process.env.SP_CODING_AGENT_DIR = root;
	const manager = SessionManager.inMemory(root);
	const hooks = new Map(), events = new Map();
	let footer: { render(width: number): string[]; dispose(): void } | undefined;
	t.after(() => {
		footer?.dispose();
		if (previous === undefined) delete process.env.SP_CODING_AGENT_DIR;
		else process.env.SP_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	const settings = settingsFilePath(root);
	mkdirSync(join(root, "config"), { recursive: true });
	const config = (segments: string[]) => writeFileSync(settings, JSON.stringify({ segments }));
	config(["tokens", "cache", "cost"]);
	const ctx = { mode: "rpc", cwd: root, sessionManager: manager, getContextUsage: t.mock.fn(), isProjectTrusted: () => false,
		ui: { setStatus() {}, notify() {}, setFooter(factory?: Function) {
			footer?.dispose();
			footer = factory?.({ requestRender() {} }, { fg: (_key: string, text: string) => text },
				{ onBranchChange: () => () => {}, getExtensionStatuses: () => new Map() });
		} } };
	registerStatusline({ on: (name: string, cb: Function) => hooks.set(name, cb),
		events: { on: (name: string, cb: Function) => events.set(name, cb) }, getThinkingLevel: () => "off" });
	for (let i = 0; i < 10_000; i++) manager.appendCustomEntry("noise");
	const append = () => manager.appendSubagentUsage({ kind: "subagent", model: "fixture", provider: "fixture",
		usage: { input: 7, output: 3, cacheRead: 2, cacheWrite: 1, totalTokens: 13,
			cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } } });
	append();
	const reads = t.mock.method(manager, "getEntries");
	const start = () => hooks.get("session_start")({}, ctx);
	const tree = () => hooks.get("session_tree")({}, ctx);
	start(); tree();
	assert.equal(reads.mock.callCount(), 0);
	assert.equal(ctx.getContextUsage.mock.callCount(), 0);
	ctx.mode = "tui";
	config(["time"]); start(); tree();
	assert.equal(reads.mock.callCount(), 0);
	config(["context"]); start();
	assert.equal(ctx.getContextUsage.mock.callCount(), 1);
	for (let i = 0; i < 100; i++) footer!.render(160);
	assert.equal(ctx.getContextUsage.mock.callCount(), 1, "render reuses the event-supplied context reading");
	hooks.get("model_select")({}, ctx);
	assert.equal(ctx.getContextUsage.mock.callCount(), 2);
	config(["tokens", "cache", "cost"]); start();
	const shown = () => footer!.render(200).join("").replace(/\x1b\[[\d;]*m/g, "");
	assert.match(shown(), /↑7 ↓3/); assert.match(shown(), /R2 W1/); assert.match(shown(), /0\.250/);
	append(); events.get("session_usage_appended")(); events.get("session_usage_appended")();
	const updated = shown();
	assert.match(updated, /↑14 ↓6/); assert.match(updated, /R4 W2/); assert.match(updated, /0\.500/);
	tree();
	assert.equal(shown(), updated);
	assert.equal(reads.mock.callCount(), 2);
	config(["thinking"]); start();
	hooks.get("thinking_level_select")({ level: "persistent" }, ctx);
	assert.match(shown(), /∞ Persistent/);
	hooks.get("thinking_level_select")({ level: "ultra" }, ctx);
	assert.match(shown(), /Ultra/);
	hooks.get("thinking_level_select")({ level: "medium" }, ctx);
	assert.doesNotMatch(shown(), /Persistent|Ultra/);
	assert.equal(reads.mock.callCount(), 2);
	hooks.get("session_shutdown")({}, ctx);
});

test("warm background status rows reuse the projection across frames and release on invalidation", async () => {
	const { ExtensionStatusRows } = await import(new URL("../packages/statusline/dist/render.js", import.meta.url).href);
	const { createDefaultConfig } = await import(new URL("../packages/statusline/dist/settings.js", import.meta.url).href);
	const rows = new ExtensionStatusRows(), config = createDefaultConfig();
	const runtime = { duplicateExtensions: [], extensionStatusIconAliases: new Map() };
	let revision = 1, paints = 0;
	const statuses = new Map([["permissions", "宿主机完全权限 · 后台运行中：Shell 2 · /tasks"]]);
	const data = { getExtensionStatuses: () => statuses, getExtensionStatusRevision: () => revision };
	const theme = { fg: (_color: string, value: string) => { paints++; return value; } };
	const render = (width: number) => rows.render(width, data, theme, config, runtime, []);
	const first = render(100), coldPaints = paints;
	assert.match(first.join(""), /Shell 2/);
	for (let frame = 0; frame < 1000; frame++) assert.equal(render(100), first);
	assert.equal(paints, coldPaints);
	assert.notEqual(render(40), first);
	statuses.set("permissions", "宿主机完全权限 · 后台运行中：Shell 1 · /tasks"); revision++;
	const updated = render(100);
	assert.match(updated.join(""), /Shell 1/);
	rows.clear();
	assert.notEqual(render(100), updated);
});

test("statusline manifest uses the host version in SDK apps and preserves safe degradation", { timeout: 5000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "statusline-host-"));
	const previousEntry = process.argv[1];
	let loaded: Awaited<ReturnType<typeof loadExtensions>> | undefined;
	let requests = 0;
	t.after(async () => {
		try {
			if (loaded) {
				await loaded.runtime.executionBoundary.dispose(); await loaded.runtime.disposeProviderOwners();
				loaded.runtime.invalidate();
				assert.equal(loaded.runtime.executionBoundary.participantCount, 0);
				assert.equal(loaded.runtime.executionBoundary.hasDeadline, false);
			}
			assert.equal(requests, 0);
		} finally {
			process.argv[1] = previousEntry; t.mock.restoreAll();
			const target = resolve(root);
			assert.ok(target.startsWith(resolve(tmpdir()) + sep) && basename(target).startsWith("statusline-host-"));
			rmSync(target, { recursive: true, force: true }); assert.equal(existsSync(target), false);
		}
	});
	t.mock.method(globalThis, "fetch", async () => { requests++; throw new Error("Fixture must remain offline"); });
	process.argv[1] = join(root, "sdk-app.mjs");
	writeFileSync(process.argv[1], "// ordinary SDK entry, outside the host package\n");
	const packageRoot = fileURLToPath(new URL("../packages/statusline/", import.meta.url));
	const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	assert.deepEqual(manifest.pi.extensions, ["./dist/index.js"]);
	// Use the actual compiled entry and built Node host aliases, not a copied
	// implementation or a stub of registerStatusline. No footer is mounted here.
	loaded = await loadExtensions(manifest.pi.extensions.map((entry: string) => resolve(packageRoot, entry)), root);
	assert.deepEqual(loaded.errors, []); assert.equal(loaded.extensions.length, 1);
	const handlers = loaded.extensions[0]!.handlers;
	for (const event of ["session_start", "session_shutdown", "message_end", "agent_settled"] as const) {
		assert.equal(handlers.get(event)?.length, 1, `actual statusline must register ${event}`);
	}

	// A plausible CLI location must not override a missing or unsupported loaded
	// host VERSION. Deliberately omit the implementation on both rejected hosts.
	process.argv[1] = fileURLToPath(new URL("../packages/coding-agent/dist/cli.js", import.meta.url));
	for (const [name, exports, reason] of [
		["missing-version", "export {};", /version is unavailable/],
		["unsupported-version", 'export const VERSION = "0.83.1";', /unsupported/],
		["implementation-failure", 'export const VERSION = "0.84.1";', /could not start on Pi 0\.84\.1: synthetic/],
	] as const) {
		const fixture = join(root, name), host = join(fixture, "node_modules/@super-pi/coding-agent");
		mkdirSync(host, { recursive: true });
		writeFileSync(join(fixture, "package.json"), JSON.stringify({ type: "module" }));
		writeFileSync(join(host, "package.json"), JSON.stringify({ name: "@super-pi/coding-agent", type: "module", exports: "./index.js" }));
		writeFileSync(join(host, "index.js"), exports);
		for (const file of ["index.js", "runtime-compat.js", "regex.js", "terminal-text.js"]) {
			copyFileSync(join(packageRoot, "dist", file), join(fixture, file));
		}
		if (name === "implementation-failure") {
			writeFileSync(join(fixture, "statusline.js"), `throw new Error(${JSON.stringify("\x1b[31msynthetic\x1b[0m " + "x".repeat(500))});`);
		}
		const entry = await import(pathToFileURL(join(fixture, "index.js")).href);
		const registered = new Map<string, (event: unknown, ctx: unknown) => unknown>(), warnings: string[] = [];
		await entry.default({ on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => { registered.set(event, handler); } });
		assert.deepEqual([...registered.keys()], ["session_start"]);
		const notify = (message: string, level: string) => { assert.equal(level, "warning"); warnings.push(message); };
		await registered.get("session_start")!({}, { hasUI: false, ui: { notify } });
		assert.equal(warnings.length, 0);
		await registered.get("session_start")!({}, { hasUI: true, ui: { notify } });
		assert.equal(warnings.length, 1); assert.match(warnings[0]!, reason);
		assert.doesNotMatch(warnings[0]!, /[\x00-\x1f\x7f]/u); assert.ok(warnings[0]!.length < 320);
	}
});
