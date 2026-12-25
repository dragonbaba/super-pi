import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
// @ts-expect-error JavaScript extension package.
import mcpBridgeExtension, { applyActivationItems, toolActivationFingerprint } from "../packages/mcp-bridge/src/index.js";
// @ts-expect-error JavaScript extension package.
import { loadActivationKey } from "../packages/mcp-bridge/src/activation-key.js";
// @ts-expect-error JavaScript extension package.
import { MAX_CONFIG_BYTES, MAX_SERVERS, sanitizeText } from "../packages/mcp-bridge/src/security.js";
// @ts-expect-error JavaScript extension package.
import { McpBridgeRuntime } from "../packages/mcp-bridge/src/bridge.js";
// @ts-expect-error JavaScript extension package.
import { loadMcpConfig } from "../packages/mcp-bridge/src/config.js";
// @ts-expect-error JavaScript extension package.
import { McpSchemaCache, configFingerprint } from "../packages/mcp-bridge/src/schema-cache.js";
// @ts-expect-error JavaScript extension package.
import { McpRuntimeLifecycle } from "../packages/mcp-bridge/src/lifecycle.js";
import { createEventBus } from "../packages/coding-agent/src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../packages/coding-agent/src/core/extensions/loader.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { createAgentSession } from "../packages/coding-agent/src/core/sdk.ts";
import { DefaultResourceLoader } from "../packages/coding-agent/src/core/resource-loader.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import { emitSessionShutdownEvent } from "../packages/coding-agent/src/core/extensions/runner.ts";
import { AssistantMessageEventStream } from "../packages/ai/src/utils/event-stream.ts";
import type { AssistantMessage } from "../packages/ai/src/types.ts";
import { Type } from "typebox";
import type { ExtensionAPI } from "../packages/coding-agent/src/core/extensions/types.ts";
import toolClassification from "../packages/tool-classification/src/index.ts";

const USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(done => { resolve = done; });
	return { promise, resolve };
}

async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "sp-mcp-background-"));
	t.diagnostic(`ownedFixture=${root}`);
	const previous = process.env.SP_CODING_AGENT_DIR;
	const previousEntry = process.argv[1];
	process.argv[1] = resolve("packages/coding-agent/dist/cli.js");
	const agentDir = join(root, "agent");
	const cleanup: Array<() => Promise<void>> = [];
	const gates: Array<ReturnType<typeof deferred>> = [];
	const endpoint = { tools: [{ name: "lookup", inputSchema: { type: "object" } }], gate: undefined as ReturnType<typeof deferred> | undefined,
		serverName: "background-fixture", listed: deferred(), initializes: 0, lists: 0, calls: 0, fail: false, failInitialize: false };
	const server = createServer((request, response) => {
		if (request.method !== "POST") { response.writeHead(405).end(); return; }
		let body = "";
		request.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", async () => {
			const message = JSON.parse(body);
			if (message.method?.startsWith("notifications/")) { response.writeHead(202).end(); return; }
			let result;
			if (message.method === "initialize") {
				endpoint.initializes++;
				if (endpoint.failInitialize) { response.writeHead(503).end(); return; }
				result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: endpoint.serverName, version: "1" } };
			} else if (message.method === "tools/list") {
				endpoint.lists++; endpoint.listed.resolve();
				await endpoint.gate?.promise;
				if (endpoint.fail) { response.writeHead(500).end(); return; }
				result = { tools: endpoint.tools };
			} else { endpoint.calls++; result = { content: [{ type: "text", text: "fixture ok" }] }; }
			response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
		});
	});
	t.after(async () => {
		try {
			for (const gate of gates) gate.resolve();
			for (const close of cleanup.reverse()) await close();
		} finally {
			server.closeAllConnections();
			await new Promise<void>(resolve => server.close(() => resolve()));
			if (previous === undefined) delete process.env.SP_CODING_AGENT_DIR;
			else process.env.SP_CODING_AGENT_DIR = previous;
			process.argv[1] = previousEntry;
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
		}
	});
	mkdirSync(join(agentDir, "config"), { recursive: true });
	process.env.SP_CODING_AGENT_DIR = agentDir;
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const config = { enabled: true, transport: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, startupTimeoutMs: 3000 };
	function writeConfig(overrides = {}, id = "fixture") {
		writeFileSync(join(agentDir, "config", "mcp.json"), JSON.stringify({ version: 1, servers: { [id]: { ...config, ...overrides } } }));
	}
	writeConfig();
	function block() { endpoint.listed = deferred(); endpoint.gate = deferred(); gates.push(endpoint.gate); return endpoint.gate; }
	// `allow` models a host tool policy (allowlist) that silently ignores other names.
	function host(manager = SessionManager.inMemory(root), allow = (_name: string) => true, catalog?: (tools: Map<string, any>, active: string[]) => unknown,
		registerPendingNamespace?: ExtensionAPI["registerPendingNamespace"]) {
		const events = new Map<string, any>(), commands = new Map<string, any>(), tools = new Map<string, any>(), notes: string[] = [];
		let active = ["read"];
		let executionOwner: { revoke(): void; drain(): Promise<void> };
		const pi = {
			registerPendingNamespace,
			registerExecutionOwner(_name: string, owner: typeof executionOwner) { executionOwner = owner; },
			on(name: string, handler: any) { events.set(name, handler); }, registerCommand(name: string, command: any) { commands.set(name, command.handler); },
			registerTool(tool: any) { tools.set(tool.name, tool); if (!active.includes(tool.name) && allow(tool.name)) active.push(tool.name); },
			getActiveTools: () => active, setActiveTools(names: string[]) { active = names.filter(allow); },
			getToolCatalog: catalog ? () => catalog(tools, active) : undefined,
			appendEntry(type: string, data: unknown) { manager.appendCustomEntry(type, data); },
		};
		mcpBridgeExtension(pi);
		assert.ok(tools.has("mcp_search_tools"), "fixture must load the compatible host extension");
		const ctx = { cwd: root, isProjectTrusted: () => false, hasUI: true, sessionManager: manager, ui: { notify(text: string) { notes.push(text); } } };
		const stop = async () => { await events.get("session_shutdown")?.({}, ctx); };
		cleanup.push(stop);
		return { ctx, manager, tools, events, commands, notes, active: () => active, stop, activate: (name: string) => { active = [...active, name]; },
			owner: () => executionOwner,
			start: () => events.get("session_start")({}, ctx),
			search: (query = "lookup", signal?: AbortSignal) => tools.get("mcp_search_tools").execute("search", { query }, signal),
		};
	}
	function configureServers(ids: string[]) {
		const servers: Record<string, unknown> = {};
		for (const id of ids) servers[id] = { ...config, enabled: id !== "disabled", onDemand: true, maxTools: 128 };
		writeFileSync(join(agentDir, "config", "mcp.json"), JSON.stringify({ version: 1, servers }));
	}
	return { root, agentDir, endpoint, block, host, cleanup, writeConfig, configureServers };
}

const REMOTE = "mcp__fixture__lookup";

async function namespaceHost(t: TestContext, runtime = createExtensionRuntime()) {
	t.after(() => runtime.invalidate());
	let pi!: ExtensionAPI;
	await loadExtensionFromFactory(api => { pi = api; }, process.cwd(), createEventBus(), runtime);
	return pi;
}

test("pending MCP namespaces isolate a slow service while directories and other servers stay usable", async t => {
	const f = await fixture(t);
	f.configureServers(["slow.db", "fast", "unused", "disabled"]);
	const pending = await namespaceHost(t);
	const h = f.host(undefined, undefined, undefined, pending.registerPendingNamespace);
	await h.start();
	assert.deepEqual(pending.getPendingNamespaces(), []);
	const gate = f.block();
	const browse = (server?: string) => h.tools.get("mcp_search_tools").execute("browse", server ? { mode: "names", server } : { mode: "servers" });
	const first = browse("slow.db");
	const second = browse("slow.db");
	t.after(() => Promise.allSettled([first, second]));
	await f.endpoint.listed.promise;
	f.endpoint.gate = undefined;
	const [entry] = pending.getPendingNamespaces();
	assert.deepEqual(entry?.namespace, { name: "mcp__slow_db", aliases: ["slow.db"] });
	const started = performance.now();
	const directory = await browse();
	const listed = performance.now();
	const fast = await browse("fast");
	const completed = performance.now();
	assert.deepEqual(directory.details.servers, ["slow.db", "fast", "unused"]);
	assert.deepEqual(directory.details.connecting, ["slow.db"]);
	assert.deepEqual(fast.details.names, ["mcp__fast__lookup"]);
	assert.deepEqual(pending.getPendingNamespaces(), [entry]);
	assert.equal(f.endpoint.initializes, 2);
	assert.ok(!h.active().includes("mcp__fast__lookup"));
	await delay(200);
	assert.equal(pending.getPendingNamespaces()[0], entry);
	gate.resolve();
	await entry.ready;
	assert.ok(h.tools.has("mcp__slow_db__lookup"));
	assert.deepEqual((await first).details.names, ["mcp__slow_db__lookup"]);
	assert.deepEqual((await second).details.names, ["mcp__slow_db__lookup"]);
	t.diagnostic(`MCP directory ${(listed-started).toFixed(2)}ms, fast ${(completed-listed).toFixed(2)}ms, slow ${(performance.now()-started).toFixed(2)}ms`);
	assert.deepEqual(pending.getPendingNamespaces(), []);
	assert.deepEqual((await browse()).details.connecting, []);
	assert.equal(f.endpoint.calls, 0);
});

test("failed and aborted MCP namespace attempts retire before retry and cached reconnect", async t => {
	const f = await fixture(t), pending = await namespaceHost(t);
	const runtime = new McpBridgeRuntime({ registerTool() {}, registerPendingNamespace: pending.registerPendingNamespace }, f.root);
	f.cleanup.push(() => runtime.close());
	const config = loadMcpConfig(f.root, false).servers[0];
	f.endpoint.fail = true;
	const failed = assert.rejects(runtime.connect(config));
	await assert.rejects(pending.getPendingNamespaces()[0].ready);
	await failed;
	assert.deepEqual(pending.getPendingNamespaces(), []);
	f.endpoint.fail = false;
	const gate = f.block(), cancelled = assert.rejects(runtime.connect(config));
	await f.endpoint.listed.promise;
	const aborted = assert.rejects(pending.getPendingNamespaces()[0].ready);
	await runtime.suspend();
	await Promise.all([cancelled, aborted]);
	assert.deepEqual(pending.getPendingNamespaces(), []);
	runtime.resume();
	f.endpoint.gate = undefined;
	const fresh = runtime.connect(config);
	const [entry] = pending.getPendingNamespaces();
	assert.equal(entry.namespace.name, "mcp__fixture");
	gate.resolve();
	await entry.ready;
	await fresh;
	const cached = runtime.connect(config);
	assert.deepEqual(pending.getPendingNamespaces(), []);
	await cached;
	assert.equal(f.endpoint.lists, 4);
	assert.equal(f.endpoint.calls, 0);
});

test("discovery retries host registration before publishing the next namespace as ready", async t => {
	const f = await fixture(t), pi = await namespaceHost(t);
	let attempts = 0;
	const runtime = new McpBridgeRuntime({
		registerTool() { if (++attempts === 1) throw new Error("registration rejected"); },
		registerPendingNamespace: pi.registerPendingNamespace,
	}, f.root);
	f.cleanup.push(() => runtime.close());
	const config = loadMcpConfig(f.root, false).servers[0];
	const failed = assert.rejects(runtime.connect(config));
	await assert.rejects(pi.getPendingNamespaces()[0].ready);
	await failed;
	assert.equal(runtime.toolConfig(REMOTE), undefined);
	assert.equal(runtime.toolSchemaBytes(REMOTE), 0);
	for (const index of ["registeredNames", "registeredSchemas", "searchIndex"]) assert.equal((runtime as any)[index].has(REMOTE), false);
	const retry = runtime.connect(config);
	await pi.getPendingNamespaces()[0].ready;
	await retry;
	assert.equal(attempts, 2);
	assert.equal(runtime.toolConfig(REMOTE), config);
});

test("a timed-out attempt releases its entry and a foreign claim leaves explicit discovery usable", async t => {
	const f = await fixture(t), hostRuntime = createExtensionRuntime();
	const pi = await namespaceHost(t, hostRuntime), other = await namespaceHost(t, hostRuntime);
	f.writeConfig({ startupTimeoutMs: 1000 });
	const runtime = new McpBridgeRuntime({ registerTool() {}, registerPendingNamespace: pi.registerPendingNamespace }, f.root);
	f.cleanup.push(() => runtime.close());
	const config = loadMcpConfig(f.root, false).servers[0], gate = f.block();
	const failure = assert.rejects(runtime.connect(config));
	await assert.rejects(pi.getPendingNamespaces()[0].ready);
	await failure;
	assert.deepEqual(pi.getPendingNamespaces(), []);
	gate.resolve();
	const claimed = deferred();
	other.registerPendingNamespace({ name: "mcp__fixture" }, claimed.promise);
	const [entry] = pi.getPendingNamespaces();
	await runtime.connect(config);
	assert.equal(pi.getPendingNamespaces()[0], entry);
	assert.equal(runtime.toolConfig(REMOTE), config);
	assert.match(runtime.statusText(), /pending namespace unavailable/);
	claimed.resolve();
	await entry.ready;
});

test("ambiguous MCP prefixes cannot supersede one another's pending entries", async t => {
	const f = await fixture(t), pending = await namespaceHost(t);
	f.configureServers(["same.id", "same_id"]);
	const h = f.host(undefined, undefined, undefined, pending.registerPendingNamespace);
	await h.start();
	const gate = f.block();
	const selected = h.search("same.id lookup");
	await f.endpoint.listed.promise;
	assert.deepEqual(pending.getPendingNamespaces(), []);
	gate.resolve();
	assert.deepEqual((await selected).details.activated, ["mcp__same_id__lookup"]);
});

test("directory pages use current host visibility, never activate, and cold discovery starts only the selected server", async t => {
	const f = await fixture(t);
	f.configureServers(["desktop", "other", "disabled"]);
	f.endpoint.tools = Array.from({ length: 70 }, (_, i) => ({ name: "tool_" + (69 - i), inputSchema: { type: "object" } }));
	const hidden = new Set(["mcp__desktop__tool_69"]);
	const h = f.host(undefined, undefined, (tools, active) => ({
		tools: [...tools.values()].filter(tool => !hidden.has(tool.name)), activeTools: active,
	}));
	await h.start();
	const discover = (args: object) => h.tools.get("mcp_search_tools").execute("discovery", args);
	assert.deepEqual((await discover({ mode: "servers" })).details.servers, ["desktop", "other"]);
	assert.equal(f.endpoint.initializes, 0);
	const before = [...h.active()];
	const page = async (offset = 0, revision?: string) => (await discover({ mode: "names", server: "desktop", offset, revision })).details;
	const first = await page();
	assert.equal(first.total, 69);
	assert.equal(first.names.length, 32);
	const second = await page(first.nextOffset, first.revision);
	const last = await page(second.nextOffset, second.revision);
	assert.equal(last.nextOffset, null);
	assert.deepEqual([...first.names, ...second.names, ...last.names], f.endpoint.tools.slice(1).map(t => "mcp__desktop__" + t.name));
	assert.equal(f.endpoint.initializes, 1);
	assert.deepEqual(h.active(), before);
	assert.equal(f.endpoint.calls, 0);
	hidden.add(first.names[0]);
	assert.equal((await page(first.nextOffset, first.revision)).status, "stale_page");
	assert.equal((await page(first.nextOffset)).status, "stale_page");
	assert.equal((await discover({ query: first.names[0] })).details.status, "no_matches");
	const picked = await discover({ query: "desktop tool_1" });
	assert.deepEqual(picked.details.activated, ["mcp__desktop__tool_1"]);
	assert.equal((await discover({ server: "desktop", query: "tool", exact: true })).details.status, "no_matches");
	assert.equal(f.endpoint.calls, 0);
	await h.tools.get("mcp__desktop__tool_1").execute("run", {});
	assert.equal(f.endpoint.calls, 1);
	h.owner().revoke();
	await assert.rejects(page(), /boundary changes/);
	await h.owner().drain();
	assert.equal((await page(32, first.revision)).status, "stale_page");
	await h.stop();
	const warm = f.host(); await warm.start();
	const cached = await warm.tools.get("mcp_search_tools").execute("directory", { mode: "names", server: "desktop" });
	assert.equal(cached.details.total, 70);
	assert.equal(f.endpoint.initializes, 1);
});

test("Chinese server searches honor visibility and offer a name page without activating on a miss", async t => {
	const f = await fixture(t);
	f.configureServers(["blender", "other"]);
	f.endpoint.tools = ["execute_code", "render_viewport", "scene_summary", "render_hidden", "渲染预览"].map(name => ({
		name, description: name, inputSchema: { type: "object" },
	}));
	const h = f.host(undefined, undefined, (tools, active) => ({
		tools: [...tools.values()].filter(tool => !tool.name.endsWith("render_hidden")), activeTools: active,
	}));
	await h.start();
	const discover = (args: object) => h.tools.get("mcp_search_tools").execute("discovery", args);
	const before = [...h.active()];
	const miss = await discover({ query: "blender 未知功能" });
	assert.equal(miss.details.status, "no_matches");
	assert.deepEqual(miss.details.names, (await discover({ mode: "names", server: "blender" })).details.names);
	assert.doesNotMatch(JSON.stringify(miss), /render_hidden/);
	assert.deepEqual(h.active(), before);
	assert.equal((await discover({ server: "blender", query: "渲染", exact: true })).details.status, "no_matches");
	assert.deepEqual((await discover({ query: "blender 渲染" })).details.activated.sort(),
		["mcp__blender__render_viewport", "mcp__blender__tool"]);
	assert.deepEqual((await discover({ server: "blender", query: "场景" })).details.activated, ["mcp__blender__scene_summary"]);
	assert.equal(f.endpoint.calls, 0);
});

test("joined Chinese capabilities rank coverage, preserve literal terms and stay within one server", async t => {
	const f = await fixture(t);
	f.configureServers(["studio", "tracker"]);
	f.endpoint.tools = ["scene_summary", "render_frame", "render_scene", "set_material", "add_light", "highlight",
		"load_model", "list_issues", "list_pull_requests", "search_documents", "read_file", "history", "listBranches"].map(name => ({
		name, description: name === "history" ? "星轨回放" : name, inputSchema: { type: "object" },
	}));
	const h = f.host();
	await h.start();
	const discover = async (server: string, query: string, exact = false) =>
		(await h.tools.get("mcp_search_tools").execute("fixture", { server, query, exact })).details;
	const joined = await discover("studio", "场景渲染渲染");
	assert.equal(joined.activated[0], "mcp__studio__render_scene");
	assert.equal(joined.activated.length, 3);
	assert.deepEqual((await discover("studio", "灯光、材质模型")).activated.sort(),
		["mcp__studio__add_light", "mcp__studio__load_model", "mcp__studio__set_material"]);
	assert.equal((await discover("tracker", "拉取请求", true)).status, "no_matches");
	assert.equal((await discover("tracker", "分支")).activated.length, 1);
	for (const [query, expected] of [["拉取请求", "list_pull_requests"], ["问题", "list_issues"], ["文档", "search_documents"],
		["文件", "read_file"], ["星轨回放", "history"]]) {
		assert.deepEqual((await discover("tracker", query!)).activated, ["mcp__tracker__" + expected]);
	}
	assert.equal(f.endpoint.calls, 0);
});

test("a remote raw name that equals another tool's qualified name requires disambiguation", async t => {
	const f = await fixture(t), h = f.host();
	f.configureServers(["desktop"]);
	const short = "mcp__desktop__lookup", long = "mcp__desktop__" + short;
	f.endpoint.tools = ["lookup", short].map(name => ({ name, inputSchema: { type: "object" } }));
	await h.start();
	const discover = (args: object) => h.tools.get("mcp_search_tools").execute("discovery", args);
	const collision = await discover({ server: "desktop", query: short, exact: true });
	assert.equal(collision.details.status, "ambiguous");
	assert.deepEqual(collision.details.choices, [short, long]);
	assert.equal(h.active().includes(short), false);
	assert.deepEqual((await discover({ server: "desktop", query: short, nameKind: "raw" })).details.matches, [long]);
	assert.deepEqual((await discover({ server: "desktop", query: short, nameKind: "qualified" })).details.matches, [short]);
	assert.equal(f.endpoint.calls, 0);
});

test("scoped discovery ranks tool-specific text and preserves exact names in either order", async t => {
	const f = await fixture(t);
	const names = Array.from({ length: 18 }, (_, i) => "action_" + i);
	const description = names.join(" ");
	for (const id of ["forward", "reverse"]) {
		f.writeConfig({ onDemand: true, headers: { "X-Order": id } }, id);
		const h = f.host();
		f.endpoint.tools = (id === "reverse" ? [...names].reverse() : names).map(name => ({
			name, description: name === "action_17" ? description + " " + id : description, inputSchema: { type: "object" },
		}));
		await h.start();
		const scoped = await h.tools.get("mcp_search_tools").execute("search", { server: id, query: id });
		const target = "mcp__" + id + "__action_17";
		assert.deepEqual(scoped.details.matches, [target]);
		assert.deepEqual(scoped.details.activated, [target]);
		for (const name of names) {
			const canonical = "mcp__" + id + "__" + name;
			assert.deepEqual((await h.search(id + " " + name)).details.matches, [canonical]);
			assert.deepEqual((await h.search(canonical)).details.matches, [canonical]);
		}
		await h.stop();
	}
	assert.equal(f.endpoint.calls, 0);
});

test("qualified cold names address one owner and normalized or truncated prefix collisions require a server", async t => {
	const f = await fixture(t), h = f.host();
	const long = "server12345678901234";
	f.configureServers(["desktop", "other", "same.id", "same_id", long + "1", long + "2"]);
	await h.start();
	const discover = (args: object) => h.tools.get("mcp_search_tools").execute("discovery", args);
	for (const [prefix, ids] of [["same_id", ["same.id", "same_id"]], [long, [long + "1", long + "2"]]] as const) {
		const result = await discover({ query: "mcp__" + prefix + "__lookup" });
		assert.equal(result.details.status, "ambiguous");
		assert.deepEqual(result.details.servers, ids);
	}
	assert.equal(f.endpoint.initializes, 0);
	assert.deepEqual((await discover({ query: "mcp__desktop__lookup" })).details.activated, ["mcp__desktop__lookup"]);
	assert.equal(f.endpoint.initializes, 1);
	await discover({ mode: "names", server: "other" });
	const both = await discover({ query: "lookup" });
	assert.deepEqual(both.details.servers, ["desktop", "other"]);
	assert.deepEqual((await discover({ server: "same.id", query: "mcp__same_id__lookup" })).details.activated, ["mcp__same_id__lookup"]);
	assert.equal(f.endpoint.initializes, 3);
	assert.equal(f.endpoint.calls, 0);
});

test("Windows launcher acquires a cold desktop only on explicit selection", async t => {
	const f = await fixture(t);
	f.writeConfig({ transport: "stdio", url: undefined, command: process.execPath,
		args: ["-File", resolve("packages/mcp-bridge/src/windows-desktop.ps1"), "fixture.exe"], onDemand: true }, "desktop");
	let connections = 0;
	const connect = McpBridgeRuntime.prototype.connect;
	McpBridgeRuntime.prototype.connect = async () => { connections++; };
	t.after(() => { McpBridgeRuntime.prototype.connect = connect; });
	const h = f.host();
	await h.start();
	const directory = await h.tools.get("mcp_search_tools").execute("browse", { mode: "servers" });
	assert.match(directory.content[0].text, /server:"desktop",query:"uia"/);
	await h.search("uia");
	await h.search("search desktop files");
	assert.equal(connections, 0);
	await h.search("desktop");
	await h.search("DESKTOP uia");
	await h.search("mcp__desktop__ui_batch");
	assert.equal(connections, 3);
	await h.stop();
	const cache = new McpSchemaCache();
	const tools = ["window_management", "ui_snapshot", "ui_batch"].map(name => ({ name, inputSchema: { type: "object" } }));
	assert.equal(cache.put(loadMcpConfig(f.root, false).servers[0], f.root, tools, { name: "sbroenne.windows-mcp", version: "1" }), true);
	const warm = f.host();
	await warm.start();
	assert.deepEqual((await warm.search("search desktop files")).details.matches, []);
	assert.deepEqual((await warm.search("desktop")).details.activated, tools.map(tool => "mcp__desktop__" + tool.name));
	assert.equal(connections, 3);
});

for (const warm of [false, true]) test(`exact raw tool wins over a ${warm ? "cached" : "cold"} desktop server shortcut`, async t => {
	const f = await fixture(t);
	const servers = {
		desktop: { command: process.execPath, args: ["-File", resolve("packages/mcp-bridge/src/windows-desktop.ps1")], onDemand: true },
		files: { command: process.execPath, args: ["files"], onDemand: true },
	};
	writeFileSync(join(f.agentDir, "config", "mcp.json"), JSON.stringify({ version: 1, servers }));
	const [desktop, files] = loadMcpConfig(f.root, false).servers;
	const cache = new McpSchemaCache();
	assert.ok(cache.put(files, f.root, [{ name: "desktop", inputSchema: { type: "object" } }], null));
	if (warm) {
		const tools = ["window_management", "ui_snapshot", "ui_batch"].map(name => ({ name, inputSchema: { type: "object" } }));
		assert.ok(cache.put(desktop, f.root, tools, { name: "sbroenne.windows-mcp", version: "1" }));
	}
	const connect = t.mock.method(McpBridgeRuntime.prototype, "connect", async () => {});
	const h = f.host();
	await h.start();
	const result = await h.search("desktop");
	assert.deepEqual(result.details.activated, ["mcp__files__desktop"]);
	assert.equal(connect.mock.callCount(), 0);
	const explicit = await h.search("desktop uia");
	if (warm) assert.equal(explicit.details.activated.length, 3);
	assert.equal(connect.mock.callCount(), warm ? 0 : 1);
});

test("Windows UIA discovery groups only visible controls, preserving exact lookups and host decisions", async t => {
	const f = await fixture(t);
	f.writeConfig({ onDemand: true }, "desktop");
	f.endpoint.serverName = "sbroenne.windows-mcp";
	const core = ["window_management", "ui_snapshot", "ui_batch"];
	const names = core.map(name => "mcp__desktop__" + name);
	f.endpoint.tools = ["mouse_control", ...core].map(name => ({ name, inputSchema: { type: "object" } }));
	const h = f.host();
	await h.start();
	const discover = (args: object) => h.tools.get("mcp_search_tools").execute("discovery", args);
	const result = await discover({ server: "desktop", query: "uia" });
	assert.deepEqual(result.details.activated, names);
	assert.match(result.content[0].text, /reuse observed IDs/);
	assert.deepEqual((await h.search("desktop 填写表单")).details.alreadyActive, names);
	assert.deepEqual((await h.search("desktop ui_snapshot")).details.matches, [names[1]]);
	assert.deepEqual((await discover({ server: "desktop", query: "uia", exact: true })).details.matches, []);
	assert.deepEqual((await h.search("uia")).details.matches, []);
	await h.stop();
	const warm = f.host(undefined, name => name !== names[2], (tools, active) => ({
		tools: [...tools.values()].filter(tool => tool.name !== names[0]), activeTools: active,
	}));
	await warm.start();
	const restricted = await warm.search("desktop uia");
	assert.deepEqual(restricted.details.activated, [names[1]]);
	assert.deepEqual(restricted.details.rejected, [names[2]]);
	assert.doesNotMatch(restricted.content[0].text, /window_management|reuse observed IDs/);
	assert.equal(f.endpoint.initializes, 1);
	assert.equal(f.endpoint.calls, 0);
});

test("cold on-demand desktop discovery starts once on an exact server word", async t => {
	const f = await fixture(t), h = f.host();
	f.writeConfig({ onDemand: true }, "desktop");
	await h.start();
	assert.equal((await h.search("otherdesktop lookup")).details.matches.length, 0);
	assert.equal(f.endpoint.initializes, 0);
	const gate = f.block();
	const first = h.search("DESKTOP lookup");
	await f.endpoint.listed.promise;
	assert.equal((await h.search("unrelated")).details.matches.length, 0);
	gate.resolve();
	await first;
	const result = await h.search("lookup");
	assert.deepEqual(result.details.matches, ["mcp__desktop__lookup"]);
	assert.equal(f.endpoint.initializes, 1);
	assert.equal(f.endpoint.calls, 0);
});

test("MCP discovery reports exact accepted names and current-contract guidance without executing or retrying tools", async t => {
	const f = await fixture(t), h = f.host();
	await h.start();
	const first = await h.search();
	assert.deepEqual(first.details, { status: "matched", matches: [REMOTE], activated: [REMOTE], alreadyActive: [], rejected: [] });
	assert.match(JSON.stringify(first.content), /describeTools.*callTool/);
	const active = await h.search();
	assert.deepEqual(active.details, { status: "matched", matches: [REMOTE], activated: [], alreadyActive: [REMOTE], rejected: [] });
	const empty = await h.search("does_not_exist");
	assert.equal(empty.details.status, "no_matches");
	assert.deepEqual(empty.details.matches, []);
	const denied = f.host(SessionManager.inMemory(f.root), name => name !== REMOTE);
	await denied.start();
	assert.deepEqual((await denied.search()).details, { status: "rejected", matches: [REMOTE], activated: [], alreadyActive: [], rejected: [REMOTE] });
	assert.equal(f.endpoint.calls, 0, "discovery never executes a remote tool");
});

test("MCP execution owner joins startup and discovery, then lazily reconnects the existing catalog", { timeout: 5000 }, async t => {
	const f = await fixture(t), h = f.host();
	// A revoke in the import/preparation window must not leave a late runtime.
	const startup = h.start(); h.owner().revoke(); await h.owner().drain(); await startup;
	assert.equal(f.endpoint.initializes, 0);
	await h.start(); await h.search();
	const tool = h.tools.get(REMOTE), active = h.active();
	assert.equal(f.endpoint.initializes, 1);
	h.owner().revoke();
	await assert.rejects(h.search(), /boundary changes/);
	await assert.rejects(h.commands.get("mcp-reload")("", h.ctx), /boundary changes/);
	await h.owner().drain();
	assert.equal(h.tools.get(REMOTE), tool); assert.deepEqual(h.active(), active);
	await h.search(); assert.equal(f.endpoint.initializes, 1, "cached search does not eagerly reconnect");
	const result = await tool.execute("resumed", {});
	assert.equal(result.details?.mcpError, undefined); assert.equal(f.endpoint.calls, 1);
	assert.equal(f.endpoint.initializes, 2); assert.equal(h.tools.get(REMOTE), tool);
	// A never-discovered catalog gets a fresh discovery only after an explicit search.
	await h.stop();
	const next = f.host();
	// Change connection configuration: labels alone intentionally share a schema cache.
	f.writeConfig({ headers: { "X-Catalog": "fresh" } }, "fresh"); const gate = f.block();
	await next.start(); await f.endpoint.listed.promise;
	const search = assert.rejects(next.search(), /cancelled|aborted/i);
	next.owner().revoke(); await next.owner().drain(); await search;
	gate.resolve(); f.endpoint.gate = undefined;
	await next.search(); assert.ok(next.tools.has("mcp__fresh__lookup"));
	await next.stop();
});

test("MCP manager inspects real asynchronous discovery without activating or calling tools", async t => {
	const f = await fixture(t), gate = f.block(), h = f.host();
	f.writeConfig({ headers: { "X-Fixture": "private-config-value" } });
	await h.start(); await f.endpoint.listed.promise;
	const before = readFileSync(join(f.agentDir, "config", "mcp.json"));
	let screen = 0;
	await h.commands.get("mcp")("", { ...h.ctx, ui: { ...h.ctx.ui,
		async select(title: string, options: string[], opts: { details: string }) {
			assert.doesNotMatch(`${title}\n${options.join("\n")}\n${opts.details}`, /private-config-value/);
			screen++;
			if (screen === 1) {
				assert.match(options[0]!, /connecting/); gate.resolve(); await h.search("nothing-matches"); return "Refresh status";
			}
			if (screen === 2) { assert.match(options[0]!, /connected; 1 tools/); return options[0]; }
			if (screen === 3) { assert.match(opts.details, /Source: global; transport: http/); return "View tools"; }
			if (screen === 4) { assert.equal(title, "MCP tools: fixture"); assert.equal(opts.details, "lookup"); return "Back"; }
			return undefined;
		},
	} });
	assert.equal(screen, 5); assert.equal(h.active().includes(REMOTE), false);
	assert.equal(f.endpoint.initializes, 1); assert.equal(f.endpoint.lists, 1); assert.equal(f.endpoint.calls, 0);
	assert.deepEqual(readFileSync(join(f.agentDir, "config", "mcp.json")), before);
});

test("noMcp blocks real session startup, cached history, reload and tagged activation without changing persistent state", async t => {
	const f = await fixture(t), enabled = f.host();
	await enabled.start(); await enabled.search(); await enabled.stop();
	assert.ok(enabled.active().includes("read"));
	const files = [join(f.agentDir, "config", "mcp.json"), join(f.agentDir, "cache", "mcp-schemas-v1.json"), join(f.agentDir, "mcp-activation.key")];
	const before = files.map(path => readFileSync(path));
	const entries = enabled.manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "mcp-tool-activation-v1");
	const settings = SettingsManager.inMemory({});
	let api!: ExtensionAPI;
	const ordinary = { name: "mcp__local__helper", label: "ordinary", description: "ordinary tool with MCP-like name", parameters: Type.Object({}), execute: async () => ({ content: [], details: {} }) };
	const resources = new DefaultResourceLoader({ cwd: f.root, agentDir: f.agentDir, settingsManager: settings,
		noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [mcpBridgeExtension, (pi: ExtensionAPI) => { api = pi; }] });
	await resources.reload();
	const { session } = await createAgentSession({ cwd: f.root, agentDir: f.agentDir, resourceLoader: resources, settingsManager: settings,
		sessionManager: enabled.manager, noMcp: true, tools: ["read", "mcp_search_tools", REMOTE, "alias", "late_alias", ordinary.name], toolSelection: { tools: ["*"] },
		customTools: [ordinary, { ...ordinary, name: "alias", requiresMcp: true }],
		model: { id: "fixture", name: "fixture", api: "openai-responses", provider: "fixture", baseUrl: "http://unused", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4096 },
		modelRuntime: { hasConfiguredAuth: () => true, checkAuth: async () => ({ type: "api_key" }), isUsingOAuth: () => false, getModel: () => undefined, getCredentialGeneration: () => 0, getAuth: async () => undefined } as never });
	f.cleanup.push(async () => { try { await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" }); } finally { session.dispose(); } });
	assert.equal(session.getToolDefinition("mcp_search_tools"), undefined, "filtered even before session_start");
	await session.bindExtensions({});
	for (let cycle = 0; cycle < 2; cycle++) {
		api.registerTool({ ...ordinary, name: "late_alias", requiresMcp: true });
		session.setActiveToolsByName(["read", "mcp_search_tools", REMOTE, "alias", "late_alias", ordinary.name]);
		assert.deepEqual(session.getActiveToolNames().sort(), ["codemode", ordinary.name, "read"]);
		await session.extensionRunner!.emit({ type: "session_tree" } as never);
		assert.equal(session.getToolDefinition(REMOTE), undefined);
		if (cycle === 0) await session.reload();
	}
	assert.deepEqual(enabled.manager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "mcp-tool-activation-v1"), entries);
	for (let i = 0; i < files.length; i++) assert.deepEqual(readFileSync(files[i]!), before[i]);
	assert.equal(f.endpoint.initializes, 1); assert.equal(f.endpoint.lists, 1); assert.equal(f.endpoint.calls, 0);
	// A new enabled session can still use the same configuration/cache/history.
	const resumed = f.host(enabled.manager); await resumed.start();
	assert.ok(resumed.active().includes(REMOTE));
	assert.equal(f.endpoint.initializes, 1, "cached resume remains lazy");
});

test("disabled bridge does not read or migrate invalid MCP config/cache", async t => {
	const f = await fixture(t), h = f.host();
	const config = join(f.agentDir, "config", "mcp.json"), cache = join(f.agentDir, "cache", "mcp-schemas-v1.json");
	mkdirSync(join(f.agentDir, "cache"));
	writeFileSync(config, "invalid fixture config"); writeFileSync(cache, "invalid fixture cache");
	await h.events.get("session_start")({ type: "session_start", reason: "startup", mcpEnabled: false }, h.ctx);
	await h.events.get("session_tree")({}, h.ctx);
	await assert.rejects(h.search(), /MCP_DISABLED/);
	assert.equal(f.endpoint.initializes, 0); assert.equal(f.endpoint.lists, 0); assert.equal(f.endpoint.calls, 0);
	assert.deepEqual(h.notes, []);
	assert.equal(readFileSync(config, "utf8"), "invalid fixture config");
	assert.equal(readFileSync(cache, "utf8"), "invalid fixture cache");
	assert.equal(existsSync(join(f.agentDir, "mcp-activation.key")), false);
});

for (const configuration of ["absent", "empty"]) test(`MCP search reports an unconfigured catalog: ${configuration}`, async t => {
	const f = await fixture(t), h = f.host();
	const configPath = join(f.agentDir, "config", "mcp.json");
	if (configuration === "absent") unlinkSync(configPath);
	else writeFileSync(configPath, JSON.stringify({ version: 1, servers: {} }));
	await assert.rejects(h.search(), /MCP_NOT_READY/);
	await h.start();
	const before = h.active().slice(), entries = h.manager.getEntries().length;
	const result = await h.search("web search");
	assert.deepEqual(result.details, { status: "unconfigured", matches: [] });
	assert.notEqual(result.isError, true);
	assert.match(result.content[0].text, /No MCP servers are configured/);
	assert.deepEqual(h.active(), before);
	assert.equal(h.manager.getEntries().length, entries);
	await h.commands.get("mcp-status")("", h.ctx);
	await h.commands.get("mcp-tools")("", h.ctx);
	assert.ok(h.notes.every(note => note.includes("No MCP servers are configured")));
	const controller = new AbortController(); controller.abort(new Error("fixture search cancelled"));
	await assert.rejects(h.search("web search", controller.signal), /fixture search cancelled/);
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	await h.stop();
	await assert.rejects(h.search(), /MCP execution is stopped/);
	assert.equal(f.endpoint.initializes, 0); assert.equal(f.endpoint.lists, 0); assert.equal(f.endpoint.calls, 0);
});

async function runDiscoveryScripts(f: Awaited<ReturnType<typeof fixture>>, scripts: string[], extra: ((pi: ExtensionAPI) => void)[] = []) {
	const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resources = new DefaultResourceLoader({ cwd: f.root, agentDir: f.agentDir, settingsManager: settings,
		noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [mcpBridgeExtension, toolClassification, ...extra] });
	await resources.reload();
	assert.deepEqual(resources.getExtensions().errors, []);
	const { session } = await createAgentSession({ cwd: f.root, agentDir: f.agentDir, resourceLoader: resources, settingsManager: settings,
		sessionManager: SessionManager.inMemory(f.root),
		model: { id: "fixture", name: "fixture", api: "openai-responses", provider: "fixture", baseUrl: "http://unused", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4096 },
		modelRuntime: { hasConfiguredAuth: () => true, checkAuth: async () => ({ type: "api_key" }), isUsingOAuth: () => false, getModel: () => undefined, getCredentialGeneration: () => 0, getAuth: async () => undefined } as never });
	f.cleanup.push(async () => { try { await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" }); } finally { session.dispose(); } });
	await session.bindExtensions({});
	let response = 0;
	session.agent.streamFunction = () => {
		const code = scripts[response++];
		const message: AssistantMessage = { role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture", usage: USAGE,
			content: code === undefined ? [{ type: "text", text: "done" }] : [{ type: "toolCall", id: `script-${response}`, name: "codemode", arguments: { code } }],
			stopReason: code === undefined ? "stop" : "toolUse", timestamp: response };
		const stream = new AssistantMessageEventStream();
		stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message });
		return stream;
	};
	await session.prompt("run offline discovery fixture");
	const results = session.agent.state.messages.filter(message => message.role === "toolResult");
	assert.equal(results.length, scripts.length);
	assert.ok(results.every(result => !result.isError), JSON.stringify(results));
	return results;
}

test("Codemode finds a cold desktop and calls a selected control in one script", async t => {
	const f = await fixture(t);
	f.writeConfig({ onDemand: true }, "desktop");
	f.endpoint.serverName = "sbroenne.windows-mcp";
	f.endpoint.tools = ["ui_batch", "ui_snapshot", "window_management"].map(name => ({ name, inputSchema: { type: "object" } }));
	const results = await runDiscoveryScripts(f, [`
		await tools.tool_search({query:"desktop uia",limit:1});
		const group = await callTool("mcp_search_tools", {server:"desktop",query:"uia"});
		text(group.details.matches);
		const lookup = group.details.matches.find(name => name.endsWith("__window_management"));
		text((await callTool(lookup, {})).content);
	`]);
	const output = JSON.stringify(results[0]!.content);
	for (const tool of f.endpoint.tools) assert.ok(output.includes("mcp__desktop__" + tool.name));
	assert.match(output, /fixture ok/);
	assert.equal(f.endpoint.initializes, 1);
	assert.equal(f.endpoint.calls, 1);
});

test("Codemode continues to an available browser after empty MCP search", async t => {
	const f = await fixture(t);
	writeFileSync(join(f.agentDir, "config", "mcp.json"), JSON.stringify({ version: 1, servers: {} }));
	let browserCalls = 0;
	const results = await runDiscoveryScripts(f, [
		'text(await tools.tool_search({query:"browser",limit:1}));text(await tools.tool_search({query:"mcp",limit:1}));',
		'text(await tools.mcp_search_tools({query:"web search"}));text(await tools.browser_exec({}));',
	], [pi => {
		pi.registerTool({ name: "browser_exec", label: "browser fixture", description: "browser web search fixture",
			parameters: Type.Object({}), execute: async () => { browserCalls++; return { content: [{ type: "text", text: "browser fixture completed" }], details: {} }; } });
	}]);
	assert.match(JSON.stringify(results[1]!.content), /unconfigured/);
	assert.match(JSON.stringify(results[1]!.content), /browser fixture completed/);
	assert.equal(browserCalls, 1);
	assert.equal(f.endpoint.initializes, 0); assert.equal(f.endpoint.lists, 0); assert.equal(f.endpoint.calls, 0);
});

for (const configuration of ["absent", "invalid"]) {
	for (const damage of ["truncated", "missing-version"]) test(`startup scrubs malformed legacy cache: config ${configuration}, cache ${damage}`, async t => {
		const f = await fixture(t), configPath = join(f.agentDir, "config", "mcp.json");
		const fingerprint = configFingerprint(loadMcpConfig(f.root, false).servers[0], f.root);
		if (configuration === "absent") unlinkSync(configPath);
		else writeFileSync(configPath, "{");
		const cachePath = join(f.agentDir, "cache", "mcp-schemas-v1.json");
		mkdirSync(join(f.agentDir, "cache"));
		writeFileSync(cachePath, damage === "truncated" ? `{"version":1,"entries":[{"fingerprint":"${fingerprint}"`
			: JSON.stringify({ entries: [{ fingerprint }] }));
		const h = f.host(); await h.start();
		assert.equal(f.endpoint.initializes, 0);
		assert.equal(existsSync(join(f.agentDir, "mcp-activation.key")), false);
		if (configuration === "invalid") { assert.equal(h.notes.length, 1); assert.match(h.notes[0]!, /configuration error/); }
		else assert.deepEqual(h.notes, []);
		if (configuration === "invalid") await assert.rejects(h.search(), /MCP_CONFIG_INVALID/);
		const after = readFileSync(cachePath, "utf8");
		assert.equal(after.includes(fingerprint), false);
		assert.deepEqual(JSON.parse(after), { version: 3, entries: [] });
	});
}

for (const source of ["global", "trusted-project"]) {
	for (const invalid of ["json", "oversized", "symlink", "server"]) test(`configuration failure still scrubs legacy schema cache: ${source} ${invalid}`, async t => {
		const f = await fixture(t);
		const config = loadMcpConfig(f.root, false).servers[0];
		let configPath = join(f.agentDir, "config", "mcp.json");
		if (source === "trusted-project") {
			writeFileSync(configPath, JSON.stringify({ version: 1, allowProjectConfig: true, servers: {} }));
			mkdirSync(join(f.root, ".sp", "config"), { recursive: true });
			configPath = join(f.root, ".sp", "config", "mcp.json");
		}
		if (invalid === "symlink") {
			const target = join(f.root, "linked-config.json");
			writeFileSync(target, JSON.stringify({ version: 1, servers: {} }));
			if (source === "global") unlinkSync(configPath);
			try { symlinkSync(target, configPath, "file"); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("OS denies fixture file symlinks"); return; }
				throw error;
			}
		} else writeFileSync(configPath, invalid === "json" ? "{"
			: invalid === "oversized" ? " ".repeat(MAX_CONFIG_BYTES + 1)
			: JSON.stringify({ version: 1, servers: { invalid: { transport: "invalid" } } }));
		let expectedError: Error | undefined;
		try { loadMcpConfig(f.root, source === "trusted-project"); }
		catch (error) { assert.ok(error instanceof Error); expectedError = error; }
		assert.ok(expectedError, "fixture must be rejected by the real configuration validator");
		const cachePath = join(f.agentDir, "cache", "mcp-schemas-v1.json");
		mkdirSync(join(f.agentDir, "cache"));
		writeFileSync(cachePath, JSON.stringify({ version: 1, entries: [{
			fingerprint: configFingerprint(config, f.root), updatedAt: Date.now(), tools: f.endpoint.tools,
		}] }));
		const h = f.host(); h.ctx.isProjectTrusted = () => source === "trusted-project";
		await h.start();
		assert.deepEqual(h.notes, [`MCP bridge configuration error: ${sanitizeText(expectedError.message, 500)}`]);
		assert.equal(f.endpoint.initializes, 0);
		assert.deepEqual([...h.tools.keys()], ["mcp_search_tools"]);
		assert.equal(existsSync(join(f.agentDir, "mcp-activation.key")), false);
		assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), { version: 3, entries: [] });
	});
}

for (const configuration of ["absent", "empty"]) {
	for (const keyState of ["usable", "missing", "unavailable"]) test(`serverless startup scrubs legacy schema cache: config ${configuration}, key ${keyState}`, async t => {
		const f = await fixture(t);
		const configPath = join(f.agentDir, "config", "mcp.json");
		const config = loadMcpConfig(f.root, false).servers[0];
		if (configuration === "absent") unlinkSync(configPath);
		else writeFileSync(configPath, JSON.stringify({ version: 1, servers: {} }));
		const keyPath = join(f.agentDir, "mcp-activation.key");
		if (keyState === "usable") writeFileSync(keyPath, Buffer.alloc(32, 7));
		else if (keyState === "unavailable") mkdirSync(keyPath);
		const cachePath = join(f.agentDir, "cache", "mcp-schemas-v1.json");
		mkdirSync(join(f.agentDir, "cache"));
		writeFileSync(cachePath, JSON.stringify({ version: 1, entries: [{
			fingerprint: configFingerprint(config, f.root), updatedAt: Date.now(), tools: f.endpoint.tools,
		}] }));
		const h = f.host(); await h.start();
		assert.deepEqual(JSON.parse(readFileSync(cachePath, "utf8")), { version: 3, entries: [] });
		assert.equal(f.endpoint.initializes, 0);
		assert.deepEqual([...h.tools.keys()], ["mcp_search_tools"]);
		assert.deepEqual(h.notes, []);
		if (keyState === "usable") assert.deepEqual(readFileSync(keyPath), Buffer.alloc(32, 7));
		else if (keyState === "missing") assert.equal(existsSync(keyPath), false);
	});
}

test("serverless startup leaves keyed schema cache unchanged and creates no missing key or cache", async t => {
	const f = await fixture(t), cache = new McpSchemaCache();
	assert.equal(cache.put(loadMcpConfig(f.root, false).servers[0], f.root, f.endpoint.tools, null), true);
	const cachePath = join(f.agentDir, "cache", "mcp-schemas-v1.json");
	const keyPath = join(f.agentDir, "mcp-activation.key");
	const before = readFileSync(cachePath, "utf8");
	unlinkSync(keyPath);
	writeFileSync(join(f.agentDir, "config", "mcp.json"), JSON.stringify({ version: 1, servers: {} }));
	const h = f.host(); await h.start();
	assert.equal(readFileSync(cachePath, "utf8"), before);
	assert.equal(existsSync(keyPath), false);
	unlinkSync(cachePath);
	await h.start();
	assert.equal(existsSync(cachePath), false);
	assert.equal(existsSync(keyPath), false);
	assert.equal(f.endpoint.initializes, 0);
	assert.deepEqual(h.notes, []);
});

test("MCP session startup returns while real SDK discovery is pending; search waits and stays deferred", async t => {
	const f = await fixture(t), gate = f.block(), h = f.host();
	const starting = h.start();
	await f.endpoint.listed.promise;
	try {
		assert.equal(await Promise.race([starting.then(() => true), delay(250, false)]), true);
		assert.ok(h.active().includes("mcp_search_tools"));
		let settled = false;
		const search = h.search().finally(() => { settled = true; });
		await delay(10); assert.equal(settled, false);
		gate.resolve(); await search;
		assert.ok(h.active().includes(REMOTE));
		assert.equal(f.endpoint.initializes, 1);
	} finally { gate.resolve(); await starting; }
});

test("search activation survives extension replacement and validates changed configuration", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search(); assert.ok(h.active().includes(REMOTE));
	await h.stop();
	const resumed = f.host(h.manager); await resumed.start(); await resumed.search("nothing-matches");
	assert.ok(resumed.active().includes(REMOTE), "restore intent without searching the old tool again");
	await resumed.stop();
	f.writeConfig({ headers: { "X-Fixture": "new-config" } });
	const changed = f.host(h.manager); await changed.start(); await changed.search("nothing-matches");
	assert.equal(changed.active().includes(REMOTE), false);
});

test("MCP automatic restoration preserves the real Plan selection", async t => {
	const f = await fixture(t), seed = f.host();
	await seed.start(); await seed.search(); await seed.stop();
	const { createJiti } = await import("jiti");
	const { default: planMode } = await createJiti(import.meta.url).import<typeof import("../packages/plan-mode/src/plan-mode.ts")>("../packages/plan-mode/src/plan-mode.ts");
	let runtime: any;
	const addCached = McpBridgeRuntime.prototype.addCached;
	McpBridgeRuntime.prototype.addCached = function (...args: unknown[]) { runtime = this; return addCached.apply(this, args); };
	t.after(() => { McpBridgeRuntime.prototype.addCached = addCached; });
	const settings = SettingsManager.inMemory({});
	const resources = new DefaultResourceLoader({ cwd: f.root, agentDir: f.agentDir, settingsManager: settings,
		noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
		extensionFactories: [mcpBridgeExtension, (pi: ExtensionAPI) => planMode({ ...pi, getFlag: name => name === "plan" ? true : pi.getFlag(name) }, {
			readSettings: async () => ({ kind: "loaded", settings: { thinkingLevel: "inherit", defaultPlanTools: ["read"] } }),
		})] });
	await resources.reload();
	const { session } = await createAgentSession({ cwd: f.root, agentDir: f.agentDir, resourceLoader: resources, settingsManager: settings,
		sessionManager: seed.manager, tools: ["read", "mcp_search_tools", REMOTE, "mcp__fixture__extra", "plan_mode_question", "plan_mode_complete"], excludeTools: ["plan_mode_question"],
		model: { id: "fixture", name: "fixture", api: "openai-responses", provider: "fixture", baseUrl: "http://unused", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4096 },
		modelRuntime: { hasConfiguredAuth: () => true, checkAuth: async () => ({ type: "api_key" }), isUsingOAuth: () => false, getModel: () => undefined, getCredentialGeneration: () => 0, getAuth: async () => undefined } as never });
	f.cleanup.push(async () => { try { await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" }); }
		finally { session.dispose(); assert.equal(runtime.closed, true); assert.equal(runtime.onToolsChanged, null);
			for (const state of runtime.states.values()) assert.equal(state.tools.size, 0); } });
	await session.bindExtensions({});
	assert.equal(session.getToolCatalog().selectionMode, "plan");
	assert.ok(session.getToolDefinition(REMOTE), "the remote must be configuration-visible, not filtered by the fixture");
	const selected = session.getActiveToolNames();
	assert.equal(selected.includes(REMOTE), false);
	assert.equal(selected.includes("mcp_search_tools"), false);
	const intent = activationRecords(seed.manager);
	await session.extensionRunner!.emit({ type: "session_tree" } as never);
	assert.deepEqual(session.getActiveToolNames(), selected, "branch intent must not broaden published Plan selection");
	runtime.onToolsChanged();
	assert.deepEqual(session.getActiveToolNames(), selected, "background catalog sync must not broaden Plan selection");
	const state = runtime.states.get("fixture");
	const extra = { name: "extra", inputSchema: { type: "object" } };
	state.tools.set(extra.name, extra);
	runtime.registerRemoteTool(state, extra);
	assert.ok(session.getToolDefinition("mcp__fixture__extra"), "registration still updates the configured catalog");
	assert.deepEqual(session.getActiveToolNames(), selected, "native registration must not restore any configured tool during Plan");
	runtime.onToolsChanged();
	assert.deepEqual(session.getActiveToolNames(), selected, "new registration must stay deferred in Plan");
	session.setActiveToolsByName([...selected, REMOTE, "mcp_search_tools"]);
	const manual = session.getActiveToolNames();
	await session.extensionRunner!.emit({ type: "session_tree" } as never);
	assert.deepEqual(session.getActiveToolNames(), manual, "Plan reset preserves its current valid explicit selection");
	const oldActive = session.agent.state.tools.find(tool => tool.name === REMOTE)!;
	const remote = { ...state.tools.get("lookup"), inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } };
	state.tools.set("lookup", remote); runtime.registerRemoteTool(state, remote);
	assert.deepEqual(session.getActiveToolNames(), manual);
	const newActive = session.agent.state.tools.find(tool => tool.name === REMOTE)!;
	assert.notEqual(newActive, oldActive, "same-name registration must replace the actual active wrapper");
	assert.match(JSON.stringify(newActive.parameters), /"required":\["query"\]/);
	state.tools.delete("lookup"); runtime.onToolsChanged();
	assert.deepEqual(session.getActiveToolNames(), [...selected, "mcp_search_tools"].sort(), "removed remote tools still deactivate in Plan");
	state.tools.set("lookup", remote);
	await session.extensionRunner!.getCommand("plan")!.handler("exit", session.extensionRunner!.createCommandContext());
	assert.equal(session.getToolCatalog().selectionMode, "default");
	session.setActiveToolsByName(["read"]);
	runtime.registerRemoteTool(state, { ...extra, description: "updated in default mode" });
	assert.ok(session.getActiveToolNames().includes("mcp__fixture__extra"), "default registration retains its automatic activation behavior");
	runtime.onToolsChanged();
	assert.ok(session.getActiveToolNames().includes(REMOTE), "ordinary synchronization restores the retained intent after exit");
	assert.ok(session.getActiveToolNames().includes("mcp_search_tools"));
	assert.deepEqual(activationRecords(seed.manager), intent);
	assert.equal(f.endpoint.calls, 0);
});

test("trusted project override invalidates global activation and a disabled override never connects", async t => {
	const f = await fixture(t), initial = f.host();
	const globalPath = join(f.agentDir, "config", "mcp.json");
	const global = JSON.parse(readFileSync(globalPath, "utf8")); global.allowProjectConfig = true;
	writeFileSync(globalPath, JSON.stringify(global));
	await initial.start(); await initial.search(); await initial.stop();
	mkdirSync(join(f.root, ".sp", "config"), { recursive: true });
	const projectPath = join(f.root, ".sp", "config", "mcp.json");
	writeFileSync(projectPath, JSON.stringify({ version: 1, servers: { fixture: { toolTimeoutMs: 2000 } } }));
	const project = f.host(initial.manager); project.ctx.isProjectTrusted = () => true;
	await project.start(); await project.search("nothing-matches");
	assert.equal(project.active().includes(REMOTE), false, "global intent cannot authorize project identity");
	await project.search(); assert.ok(project.active().includes(REMOTE)); await project.stop();
	writeFileSync(projectPath, JSON.stringify({ version: 1, servers: { fixture: { enabled: false } } }));
	const disabled = f.host(project.manager); disabled.ctx.isProjectTrusted = () => true;
	await disabled.start(); await disabled.search();
	assert.equal(disabled.active().includes(REMOTE), false);
	assert.equal(f.endpoint.initializes, 2); assert.equal(f.endpoint.lists, 2); assert.equal(f.endpoint.calls, 0);
});

test("concurrent real SDK connections share one discovery attempt", async t => {
	const f = await fixture(t), gate = f.block();
	const runtime = new McpBridgeRuntime({ registerTool() {} }, f.root);
	f.cleanup.push(() => runtime.close());
	const config = loadMcpConfig(f.root, false).servers[0];
	const settled = Promise.allSettled([runtime.connect(config), runtime.connect(config)]);
	await f.endpoint.listed.promise;
	try { await delay(30); assert.equal(f.endpoint.initializes, 1); }
	finally { gate.resolve(); await settled; }
});

test("aborting a search releases its listener without cancelling background discovery", async t => {
	const f = await fixture(t), gate = f.block(), h = f.host();
	const starting = h.start(); await f.endpoint.listed.promise;
	try {
		assert.equal(await Promise.race([starting.then(() => true), delay(250, false)]), true);
		const controller = new AbortController();
		const pending = h.search("lookup", controller.signal);
		const rejected = assert.rejects(pending);
		controller.abort(new Error("fixture search cancelled")); await rejected;
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
		assert.equal(h.active().includes(REMOTE), false);
		gate.resolve(); await h.search();
		assert.ok(h.active().includes(REMOTE)); assert.equal(f.endpoint.initializes, 1);
	} finally { gate.resolve(); await starting; }
});

test("shutdown during discovery prevents late registration, activation and notifications", async t => {
	const f = await fixture(t), gate = f.block(), h = f.host();
	const starting = h.start(); await f.endpoint.listed.promise;
	await h.stop(); gate.resolve(); await starting; await delay(20);
	assert.equal(h.tools.has(REMOTE), false);
	assert.equal(h.active().includes(REMOTE), false);
	assert.deepEqual(h.notes, []);
});

test("background registration remains deferred and duplicate searches do not append duplicate intent", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search("nothing-matches");
	assert.ok(h.tools.has(REMOTE)); assert.equal(h.active().includes(REMOTE), false);
	await h.search(); const count = h.manager.getBranch().length;
	await h.search(); assert.equal(h.manager.getBranch().length, count);
	assert.equal(count, 1);
	assert.deepEqual(h.active(), ["read", "mcp_search_tools", REMOTE]);
	const saved = JSON.stringify(h.manager.getBranch());
	assert.equal(saved.includes("http://"), false, "session stores identity hashes, not connection configuration");
});

test("cached removed tools are deactivated on reconnect and never execute remotely", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search(); await h.stop();
	f.endpoint.tools = [];
	const resumed = f.host(h.manager); await resumed.start();
	assert.ok(resumed.active().includes(REMOTE));
	const directory = resumed.tools.get("mcp_search_tools");
	const page = await directory.execute("cached", { mode: "names", server: "fixture" });
	assert.deepEqual(page.details.names, [REMOTE]);
	const result = await resumed.tools.get(REMOTE).execute("removed", {});
	assert.equal(result.details.mcpError, "protocol-error");
	assert.equal(f.endpoint.calls, 0);
	assert.equal(resumed.active().includes(REMOTE), false);
	assert.match(JSON.stringify(await resumed.search()), /No deferred/);
	const fresh = await directory.execute("fresh", { mode: "names", server: "fixture" });
	assert.deepEqual(fresh.details.names, []);
	assert.notEqual(fresh.details.revision, page.details.revision);
});

test("disabled servers and earlier session branches do not inherit activation", async t => {
	const f = await fixture(t), h = f.host();
	const before = h.manager.appendCustomEntry("fixture-before-activation", {});
	await h.start(); await h.search();
	h.manager.branch(before);
	await h.events.get("session_tree")({}, h.ctx);
	assert.equal(h.active().includes(REMOTE), false);
	await h.search(); await h.stop();
	f.writeConfig({ enabled: false });
	const disabled = f.host(h.manager); await disabled.start();
	assert.equal(disabled.active().includes(REMOTE), false);
	assert.match(JSON.stringify(await disabled.search()), /No deferred/);
});

test("a replaced generation cannot satisfy an old search or publish its failure", async t => {
	const f = await fixture(t), gate = f.block(), h = f.host();
	await h.start(); await f.endpoint.listed.promise;
	const old = assert.rejects(h.search());
	const next = h.start();
	gate.resolve(); await next; await old;
	await h.search("nothing-matches");
	assert.equal(h.active().includes(REMOTE), false);
	assert.deepEqual(h.notes, []);
});

test("background discovery failure settles searches and is reported once", async t => {
	const f = await fixture(t); f.endpoint.fail = true;
	const h = f.host(); await h.start();
	assert.match(JSON.stringify(await h.search()), /No deferred/);
	await delay(0);
	assert.equal(h.notes.length, 1);
	assert.match(h.notes[0]!, /connection failed/);
	assert.equal(h.active().includes(REMOTE), false);
});

test("one cached-server waiter may abort while another completes the shared connection", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search(); await h.stop();
	const gate = f.block(), resumed = f.host(h.manager); await resumed.start();
	const tool = resumed.tools.get(REMOTE), controller = new AbortController();
	const first = tool.execute("cancelled", {}, controller.signal);
	const second = tool.execute("waiting", {});
	await f.endpoint.listed.promise; controller.abort();
	assert.equal((await first).details.mcpError, "aborted");
	assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	gate.resolve(); assert.equal((await second).content[0].text, "fixture ok");
	assert.equal(f.endpoint.initializes, 2); assert.equal(f.endpoint.calls, 1);
});

test("real AgentSession supports same-script discovery/call, reload and persisted reopen", async t => {
	const f = await fixture(t);
	const manager = SessionManager.create(f.root, join(f.root, "sessions"));
	const errors: unknown[] = [];
	async function open(sessionManager: SessionManager) {
		const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
		const resources = new DefaultResourceLoader({ cwd: f.root, agentDir: f.agentDir, settingsManager: settings,
			noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
			extensionFactories: [mcpBridgeExtension] });
		await resources.reload(); assert.deepEqual(resources.getExtensions().errors, []);
		const { session } = await createAgentSession({ cwd: f.root, agentDir: f.agentDir, resourceLoader: resources,
			settingsManager: settings, sessionManager,
			model: { id: "fixture", name: "fixture", api: "openai-responses", provider: "fixture", baseUrl: "http://unused", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 4096 },
			modelRuntime: { hasConfiguredAuth: () => true, checkAuth: async () => ({ type: "api_key" }), isUsingOAuth: () => false, getModel: () => undefined, getCredentialGeneration: () => 0, getAuth: async () => undefined } as never });
		f.cleanup.push(async () => { try { await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" }); } finally { session.dispose(); } });
		await session.bindExtensions({ onError: error => { errors.push(error); } });
		return session;
	}
	const session = await open(manager);
	let request = 0;
	session.agent.streamFunction = () => {
		const first = request++ === 0;
		const message: AssistantMessage = { role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture", usage: USAGE, timestamp: 1,
			content: first ? [{ type: "toolCall", id: "mcp-script", name: "codemode", arguments: { code: `text(await tools.mcp_search_tools({mode:"servers"})); text(await tools.mcp_search_tools({mode:"names", server:"fixture"})); await tools.mcp_search_tools({server:"fixture",query:"lookup",exact:true}); const r=await callTool("${REMOTE}",{}); await show(r.ref);` } }] : [{ type: "text", text: "done" }], stopReason: first ? "toolUse" : "stop" };
		const stream = new AssistantMessageEventStream(); stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message }); return stream;
	};
	await session.agent.prompt("fixture");
	const results = session.agent.state.messages.filter(message => message.role === "toolResult");
	assert.equal(results.length, 1); assert.equal(results[0]!.isError, false, JSON.stringify(results));
	assert.match(JSON.stringify(results[0]!.content), /mcp__fixture__lookup/);
	assert.match(JSON.stringify(results[0]!.content), /Configured MCP servers/);
	assert.equal(f.endpoint.calls, 1); assert.ok(session.getActiveToolNames().includes(REMOTE));
	const oldTool = session.getToolDefinition(REMOTE)!;
	await session.reload(); assert.ok(session.getActiveToolNames().includes(REMOTE));
	const late = await oldTool.execute("old-generation", {}, undefined, undefined, {} as never);
	assert.equal((late.details as { mcpError: string }).mcpError, "aborted");
	const path = manager.getSessionFile(); assert.ok(path);
	const restored = await open(SessionManager.open(path));
	assert.ok(restored.getActiveToolNames().includes(REMOTE));
	assert.equal(f.endpoint.initializes, 1, "complete cache remains lazy after reload/reopen");
	rmSync(join(f.agentDir, "cache", "mcp-schemas-v1.json"));
	const gate = f.block();
	const uncached = await open(SessionManager.open(path));
	await f.endpoint.listed.promise;
	assert.ok(!uncached.getActiveToolNames().includes(REMOTE));
	const ready = deferred();
	const unsubscribe = uncached.agent.subscribe(event => {
		if (event.type === "tool_execution_end" && event.toolName === "mcp_search_tools") ready.resolve();
	});
	let sent = false;
	uncached.agent.streamFunction = () => {
		const code = `const doc = describeTools(["${REMOTE}"]); const tool = tools.MCP__FIXTURE__Lookup({});
			text(await tools.mcp_search_tools({mode:"servers"})); text(await doc); await show((await tool).ref);`;
		const message: AssistantMessage = { role: "assistant", api: "openai-responses", provider: "fixture", model: "fixture", usage: USAGE, timestamp: 2,
			content: sent ? [{ type: "text", text: "done" }] : [{ type: "toolCall", id: "resumed", name: "codemode", arguments: { code } }],
			stopReason: sent ? "stop" : "toolUse" };
		sent = true;
		const stream = new AssistantMessageEventStream(); stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message }); return stream;
	};
	const prompt = uncached.agent.prompt("resume");
	try {
		assert.equal(await Promise.race([ready.promise.then(() => true), prompt.then(() => false)]), true);
		assert.equal(f.endpoint.calls, 1, "the parked call cannot run before discovery restores intent");
	} finally { gate.resolve(); unsubscribe(); await prompt; }
	const resumed = uncached.agent.state.messages.find(message => message.role === "toolResult" && message.toolCallId === "resumed");
	assert.ok(resumed?.role === "toolResult");
	assert.equal(resumed.isError, false, JSON.stringify(resumed.content));
	assert.match(JSON.stringify(resumed.content), /fixture ok/);
	assert.match(JSON.stringify(resumed.content), /Connecting: fixture/);
	assert.equal(f.endpoint.calls, 2, "only the one new tool call ran");
	assert.ok(uncached.getActiveToolNames().includes(REMOTE), "uncached resume restores after discovery without reactivating by search");
	assert.equal(f.endpoint.initializes, 2);
	assert.deepEqual(errors, []);
});

test("server IDs that map to the same tool prefix do not share activation identity", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search(); await h.stop();
	f.writeConfig({}, "FIXTURE");
	const renamed = f.host(h.manager); await renamed.start(); await renamed.search("nothing-matches");
	assert.ok(renamed.tools.has(REMOTE));
	assert.equal(renamed.active().includes(REMOTE), false);
});

test("a renamed remote tool with the same normalized name does not inherit old activation", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search(); await h.stop();
	rmSync(join(f.agentDir, "cache", "mcp-schemas-v1.json"));
	f.endpoint.tools = [{ name: "LOOKUP", inputSchema: { type: "object" } }];
	const renamed = f.host(h.manager); await renamed.start(); await renamed.search("nothing-matches");
	assert.ok(renamed.tools.has(REMOTE));
	assert.equal(renamed.active().includes(REMOTE), false);
});

test("a rejected catalog cannot leave a partially registered tool active or searchable", async t => {
	const f = await fixture(t);
	f.endpoint.tools.push({ name: "LOOKUP", inputSchema: { type: "object" } });
	const h = f.host(); await h.start();
	assert.match(JSON.stringify(await h.search()), /No deferred/);
	assert.equal(h.active().includes(REMOTE), false);
});

test("runtime close shares completion and releases a pending discovery and callback", async t => {
	const f = await fixture(t), gate = f.block();
	const runtime = new McpBridgeRuntime({ registerTool() {} }, f.root);
	f.cleanup.push(() => runtime.close());
	const config = loadMcpConfig(f.root, false).servers[0];
	let changes = 0; runtime.onToolsChanged = () => { changes++; };
	const result = assert.rejects(runtime.connect(config), { code: "aborted" });
	await f.endpoint.listed.promise;
	const closing = runtime.close(); assert.equal(runtime.close(), closing);
	await closing; await result; gate.resolve();
	const state = runtime.states.get(config.id);
	assert.equal(state.connectPromise, null); assert.equal(state.client, null); assert.equal(state.transport, null);
	assert.equal(runtime.onToolsChanged, null); assert.equal(runtime.activeCalls.size, 0);
	assert.equal(runtime.registeredNames.size, 0); assert.equal(changes, 0);
});

test("a partial cached catalog registration is deactivated when startup fails", async t => {
	const f = await fixture(t);
	const config = loadMcpConfig(f.root, false).servers[0];
	const cache = new McpSchemaCache();
	assert.equal(cache.put(config, f.root, [
		{ name: "lookup", inputSchema: { type: "object" } },
		{ name: "LOOKUP", inputSchema: { type: "object" } },
	], null), true);
	const h = f.host(); await h.start();
	assert.equal(h.active().includes(REMOTE), false);
	assert.equal(h.notes.length, 1); assert.match(h.notes[0]!, /configuration error/);
});

test("lifecycle refuses an aborted attachment and unpublishes a failed runtime", async () => {
	const owner = new McpRuntimeLifecycle(() => {});
	const cancelled = new AbortController();
	const token = await owner.begin(cancelled.signal);
	const runtime = new McpBridgeRuntime({ registerTool() {} }, "lifecycle-fixture");
	cancelled.abort();
	try { assert.equal(await owner.attach(token, runtime), false); }
	finally { await runtime.close(); await owner.shutdown(); }
	const next = await owner.begin();
	const current = new McpBridgeRuntime({ registerTool() {} }, "lifecycle-fixture");
	try {
		assert.equal(await owner.attach(next, current), true);
		assert.equal(owner.publish(next, current), true);
		await current.close(); owner.fail(next, current);
		assert.equal(owner.current, null);
	} finally { await owner.shutdown(); }
});

test("cached catalog remains searchable after connection failure and during explicit retry", async t => {
	const f = await fixture(t);
	const tools = new Map<string, any>();
	const runtime = new McpBridgeRuntime({ registerTool(tool: any) { tools.set(tool.name, tool); } }, f.root);
	f.cleanup.push(() => runtime.close());
	const config = loadMcpConfig(f.root, false).servers[0];
	const state = runtime.addCached(config, { tools: f.endpoint.tools, serverInfo: null });
	const observed: string[][] = [];
	runtime.onToolsChanged = () => { observed.push(runtime.toolNames()); };
	assert.deepEqual(runtime.toolNames(), [REMOTE]);
	f.endpoint.failInitialize = true;
	assert.equal((await tools.get(REMOTE).execute("first", {})).details.mcpError, "protocol-error");
	assert.match(runtime.statusText(), /connection failed/);
	assert.deepEqual(runtime.searchTools("lookup"), [REMOTE]);
	assert.deepEqual(runtime.toolNames(), [REMOTE]);
	assert.deepEqual(observed, [[REMOTE]]);
	assert.equal(state.client, null); assert.equal(state.connectPromise, null);
	assert.equal(f.endpoint.initializes, 1); assert.equal(f.endpoint.calls, 0);
	f.endpoint.failInitialize = false;
	const gate = f.block();
	const second = tools.get(REMOTE).execute("second", {});
	await f.endpoint.listed.promise;
	try {
		assert.deepEqual(runtime.searchTools("lookup"), [REMOTE], "a pending retry still owns the valid catalog");
		assert.deepEqual(runtime.toolNames(), [REMOTE]);
	} finally { gate.resolve(); }
	assert.equal((await second).content[0].text, "fixture ok");
	assert.equal(state.error, null); assert.equal(state.status, "connected");
	assert.equal(f.endpoint.initializes, 2); assert.equal(f.endpoint.calls, 1);
});

test("cached activation survives discovery failure and a second tool call succeeds without reload", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search(); await h.stop();
	const resumed = f.host(h.manager); await resumed.start();
	const entries = resumed.manager.getBranch().length;
	f.endpoint.fail = true;
	assert.equal((await resumed.tools.get(REMOTE).execute("first", {})).details.mcpError, "protocol-error");
	assert.ok(resumed.active().includes(REMOTE));
	assert.match(JSON.stringify(await resumed.search()), /already active/);
	assert.equal(resumed.manager.getBranch().length, entries);
	assert.equal(f.endpoint.initializes, 2, "search must not automatically retry the failed call");
	assert.equal(f.endpoint.calls, 0);
	f.endpoint.fail = false;
	assert.equal((await resumed.tools.get(REMOTE).execute("second", {})).content[0].text, "fixture ok");
	assert.ok(resumed.active().includes(REMOTE));
	assert.equal(f.endpoint.initializes, 3); assert.equal(f.endpoint.calls, 1);
});

test("a rejected replacement catalog cannot reuse prior cached activation", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search(); await h.stop();
	f.endpoint.tools.push({ name: "LOOKUP", inputSchema: { type: "object" } });
	const resumed = f.host(h.manager); await resumed.start();
	assert.ok(resumed.active().includes(REMOTE));
	assert.equal((await resumed.tools.get(REMOTE).execute("collision", {})).details.mcpError, "protocol-error");
	assert.equal(resumed.active().includes(REMOTE), false);
	assert.match(JSON.stringify(await resumed.search()), /No deferred/);
	assert.equal(f.endpoint.calls, 0);
});

test("a remote tool activated outside search survives a later catalog update while it stays valid", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search("nothing-matches"); await h.stop();
	const resumed = f.host(h.manager); await resumed.start();
	assert.equal(resumed.active().includes(REMOTE), false, "cached registration stays deferred");
	resumed.activate(REMOTE);
	assert.equal((await resumed.tools.get(REMOTE).execute("manual", {})).content[0].text, "fixture ok");
	assert.ok(resumed.active().includes(REMOTE), "lazy discovery must not drop a valid manual activation");
	assert.equal(resumed.manager.getBranch().length, 0, "manual activation is not recorded as search intent");
	await resumed.stop();
	const reopened = f.host(h.manager); await reopened.start();
	assert.equal(reopened.active().includes(REMOTE), false, "only search intent is restored");
});

test("a manually activated remote tool is still deactivated when the server removes it", async t => {
	const f = await fixture(t), h = f.host();
	await h.start(); await h.search("nothing-matches"); await h.stop();
	f.endpoint.tools = [];
	const resumed = f.host(h.manager); await resumed.start();
	resumed.activate(REMOTE);
	assert.equal((await resumed.tools.get(REMOTE).execute("removed", {})).details.mcpError, "protocol-error");
	assert.equal(resumed.active().includes(REMOTE), false);
	assert.equal(f.endpoint.calls, 0);
});

test("activation fingerprints are absent rather than throwing when a server identity is missing", () => {
	const runtime = { toolConfig: () => ({ id: "fixture" }), registeredNames: new Map([[REMOTE, "fixture\0lookup"]]) };
	assert.equal(toolActivationFingerprint(runtime, REMOTE, new Map()), undefined);
	assert.equal(toolActivationFingerprint({ ...runtime, toolConfig: () => undefined }, REMOTE, new Map([["fixture", "id"]])), undefined);
	assert.match(toolActivationFingerprint(runtime, REMOTE, new Map([["fixture", "id"]])), /^[0-9a-f]{64}$/);
});

const activationRecords = (manager: SessionManager) => manager.getBranch()
	.filter((entry: any) => entry.type === "custom" && entry.customType === "mcp-tool-activation-v1")
	.map((entry: any) => entry.data);

test("progressive activation persists deltas with linear snapshots and restores every identity", async t => {
	const f = await fixture(t), names: string[] = [];
	f.endpoint.tools = [];
	for (let index = 0; index < 40; index++) {
		const name = `n${String(index).padStart(3, "0")}x`;
		f.endpoint.tools.push({ name, inputSchema: { type: "object" } });
		names.push(`mcp__fixture__${name}`);
	}
	const h = f.host(); await h.start();
	for (let index = 0; index < 40; index++) await h.search(`n${String(index).padStart(3, "0")}x`);
	const records = activationRecords(h.manager);
	const items = records.reduce((sum: number, record: any) => sum + record.tools.length, 0);
	assert.equal(records.length, 40, "one record per changed search");
	assert.ok(records.some((record: any) => !record.base) && records.some((record: any) => record.base));
	assert.ok(items <= 3 * 40, `persisted items stay linear: ${items}`);
	await h.search("n039x");
	assert.equal(activationRecords(h.manager).length, 40, "an unchanged search appends nothing");
	await h.stop();
	const reopened = f.host(h.manager); await reopened.start(); await reopened.search("nothing-matches");
	for (const name of names) assert.ok(reopened.active().includes(name), `${name} restored`);
});

test("the activation bound evicts the least recently refreshed identity", () => {
	const limit = MAX_SERVERS * 128, intent = new Map<string, string>(), fingerprint = (seed: string) => createHash("sha256").update(seed).digest("hex");
	const items = [];
	for (let index = 0; index < limit; index++) items.push({ name: `mcp__s__t${index}`, fingerprint: fingerprint(`old${index}`) });
	applyActivationItems(intent, items);
	applyActivationItems(intent, [{ name: "mcp__s__t0", fingerprint: fingerprint("new0") }]);
	applyActivationItems(intent, [{ name: "mcp__s__fresh", fingerprint: fingerprint("fresh") }]);
	assert.equal(intent.size, limit);
	assert.equal(intent.get("mcp__s__t0"), fingerprint("new0"), "a refreshed identity is not the oldest");
	assert.equal(intent.has("mcp__s__t1"), false);
	assert.ok(intent.has("mcp__s__fresh"));
});

test("only activations accepted by the host tool policy are recorded and reported", async t => {
	const f = await fixture(t), h = f.host(undefined, name => name !== REMOTE);
	await h.start();
	const text = JSON.stringify(await h.search());
	assert.match(text, /Not activated by the host tool policy/);
	assert.doesNotMatch(text, /Activated MCP tools/);
	assert.equal(h.active().includes(REMOTE), false);
	assert.equal(activationRecords(h.manager).length, 0);
	await h.stop();
	const permissive = f.host(h.manager); await permissive.start(); await permissive.search("nothing-matches");
	assert.equal(permissive.active().includes(REMOTE), false, "a rejected activation is never restored");
});

test("MCP search applies current host eligibility before candidate and schema budgets", async t => {
	const f = await fixture(t);
	f.endpoint.tools = Array.from({ length: 10 }, (_, i) => ({ name: i < 9 ? `blocked_${i}` : "lookup", inputSchema: { type: "object" } }));
	let reads = 0, empty = false, blockedBudgetReads = 0;
	let readsAfterDiscovery = 0;
	const originalBytes = McpBridgeRuntime.prototype.toolSchemaBytes;
	const originalWait = McpBridgeRuntime.prototype.waitForDiscovery;
	McpBridgeRuntime.prototype.waitForDiscovery = async function (...args: unknown[]) {
		const result = await originalWait.apply(this, args);
		readsAfterDiscovery = reads;
		return result;
	};
	McpBridgeRuntime.prototype.toolSchemaBytes = function (name: string) {
		if (name.includes("blocked")) blockedBudgetReads++;
		return originalBytes.call(this, name);
	};
	t.after(() => { McpBridgeRuntime.prototype.toolSchemaBytes = originalBytes; McpBridgeRuntime.prototype.waitForDiscovery = originalWait; });
	const catalog = (tools: Map<string, any>, active: string[]) => {
		reads++;
		return { tools: empty ? [] : [...tools.values()].filter(tool => !tool.name.includes("blocked") || tool.name.endsWith("blocked_8"))
			.map(tool => ({ name: tool.name, available: tool.name.endsWith("blocked_8") ? false : undefined })), activeTools: [...active] };
	};
	const h = f.host(undefined, name => !name.includes("blocked"), catalog);
	const gate = f.block();
	await h.start(); await f.endpoint.listed.promise;
	const startupReads = reads;
	const pending = h.search("fixture");
	await Promise.resolve(); assert.equal(reads, startupReads, "the waiting search does not read host eligibility");
	gate.resolve(); f.endpoint.gate = undefined;
	const result = await pending;
	assert.match(JSON.stringify(result), /Activated MCP tools: mcp__fixture__lookup/);
	assert.equal(readsAfterDiscovery - startupReads, 1, "discovery completion synchronizes its own catalog once");
	assert.equal(reads - readsAfterDiscovery, 1, "search reads once after discovery and automatic sync complete");
	assert.equal(blockedBudgetReads, 0, "excluded and unavailable candidates consume no schema budget reads");
	assert.ok(h.active().includes(REMOTE));
	empty = true;
	assert.match(JSON.stringify(await h.search("fixture")), /No deferred MCP tools matched/);
	assert.equal(reads - readsAfterDiscovery, 1);
	empty = false;
	assert.match(JSON.stringify(await h.search("fixture")), /already active/);
	assert.equal(reads - readsAfterDiscovery, 1);
	await h.stop();
	// Visibility is not a grant: a modern host can still reject the final activation.
	const rejecting = f.host(undefined, name => name !== REMOTE, catalog);
	await rejecting.start();
	assert.match(JSON.stringify(await rejecting.search("fixture")), /Not activated by the host tool policy/);
	assert.equal(activationRecords(rejecting.manager).length, 0);
	assert.equal(rejecting.active().includes(REMOTE), false);
});

test("persisted activation identities are keyed by a machine-local secret", async t => {
	const f = await fixture(t), h = f.host();
	f.writeConfig({ headers: { Authorization: "Bearer low-entropy-secret" } });
	await h.start(); await h.search(); await h.stop();
	const keyPath = join(f.agentDir, "mcp-activation.key");
	assert.equal(readFileSync(keyPath).length, 32);
	const config = loadMcpConfig(f.root, false).servers[0];
	const unkeyed = configFingerprint(config, f.root);
	const legacy = createHash("sha256").update(unkeyed).update("\0").update("fixture\0lookup").digest("hex");
	const saved = JSON.stringify(h.manager.getBranch());
	assert.equal(saved.includes(unkeyed) || saved.includes(legacy) || saved.includes("low-entropy-secret"), false);
	const resumed = f.host(h.manager); await resumed.start(); await resumed.search("nothing-matches");
	assert.ok(resumed.active().includes(REMOTE), "the same machine key restores activation");
	await resumed.stop();
	writeFileSync(keyPath, Buffer.alloc(32, 7));
	const rekeyed = f.host(h.manager); await rekeyed.start(); await rekeyed.search("nothing-matches");
	assert.equal(rekeyed.active().includes(REMOTE), false, "a session copied to another key does not restore");
	await rekeyed.stop();
	rmSync(keyPath); mkdirSync(keyPath);
	assert.equal(loadActivationKey(keyPath), undefined);
	const keyless = f.host(); await keyless.start();
	assert.match(JSON.stringify(await keyless.search()), /Activated MCP tools/);
	assert.equal(activationRecords(keyless.manager).length, 0, "without a key, intent is not recorded");
});
