import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ajv } from "ajv";
// @ts-expect-error The JavaScript bridge has no declaration file.
import { loadMcpConfig } from "../packages/mcp-bridge/src/config.js";

const globalUrl = new URL("../packages/mcp-bridge/schemas/mcp.schema.json", import.meta.url);
const projectUrl = new URL("project-mcp.schema.json", globalUrl);
const ajv = new Ajv({ strict: true });
for (const url of [globalUrl, projectUrl]) ajv.addSchema(JSON.parse(readFileSync(url, "utf8")), url.href);
const globalConfig = ajv.getSchema(globalUrl.href)!;
const projectConfig = ajv.getSchema(projectUrl.href)!;

test("MCP editor schemas support existing files, complete servers and project inheritance", t => {
	const root = mkdtempSync(join(tmpdir(), "sp-mcp-config-schema-"));
	const globalDir = join(root, "config");
	const projectDir = join(root, ".sp", "config");
	const previous = process.env.SP_CODING_AGENT_DIR;
	process.env.SP_CODING_AGENT_DIR = root;
	t.after(() => {
		if (previous === undefined) delete process.env.SP_CODING_AGENT_DIR;
		else process.env.SP_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	mkdirSync(globalDir);
	mkdirSync(projectDir, { recursive: true });
	const file = join(globalDir, "mcp.json");
	const write = (value: unknown) => writeFileSync(file, JSON.stringify(value));
	for (const server of [
		{ command: process.execPath, args: ["--version"], envFrom: ["PATH"], onDemand: true },
		{ transport: "http", url: "http://127.0.0.1/mcp", oauth: { clientId: "test", callbackPort: 9123 } },
		{ transport: "sse", url: "https://example.invalid/mcp", headers: { "X-Test": "fixture" } },
	]) {
		const config = { version: 1, servers: { fixture: server } };
		assert.equal(globalConfig(config), true);
		write(config);
		assert.equal(loadMcpConfig(root, false).servers[0].id, "fixture");
	}
	const global = { $schema: globalUrl.href, version: 1, allowProjectConfig: true, servers: { fixture: { command: process.execPath } } };
	const project = { $schema: projectUrl.href, version: 1, servers: { fixture: { toolTimeoutMs: 45000 } } };
	assert.equal(globalConfig(global), true);
	assert.equal(projectConfig(project), true);
	assert.equal(globalConfig(project), false);
	write(global);
	writeFileSync(join(projectDir, "mcp.json"), JSON.stringify(project));
	assert.equal(loadMcpConfig(root, false).servers[0].toolTimeoutMs, 120000);
	const merged = loadMcpConfig(root, true).servers[0];
	assert.equal(merged.toolTimeoutMs, 45000);
	assert.equal(merged.command, process.execPath);
	for (const server of [
		{}, { command: process.execPath, oauth: true }, { transport: "http" },
		{ transport: "http", url: "https://example.invalid", oauth: { clientId: "fixture" } },
		{ transport: "http", url: "https://example.invalid", headers: { aUtHoRiZaTiOn: "fixture" }, oauth: true },
		{ command: process.execPath, args: ["a\nb"] }, { command: process.execPath, env: { "bad.name": "x" } },
		{ command: process.execPath, maxTools: 129 }, { command: process.execPath, startupTimeoutMs: 999 },
		{ command: process.execPath, toolTimeoutMs: 1800001 },
	]) {
		const config = { version: 1, servers: { fixture: server } };
		assert.equal(globalConfig(config), false, JSON.stringify(server));
		write(config);
		assert.throws(() => loadMcpConfig(root, false));
	}
});

test("both schemas catch invalid ids and per-file capacity, project overrides retain field validation", () => {
	for (const validate of [globalConfig, projectConfig]) {
		assert.equal(validate({ version: 1 }), true);
		assert.equal(validate({ version: 2 }), false);
		assert.equal(validate({ version: 1, servers: { "bad id": { command: process.execPath } } }), false);
		const servers = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i, { command: process.execPath }]));
		assert.equal(validate({ version: 1, servers }), false);
	}
	assert.equal(projectConfig({ version: 1, allowProjectConfig: true }), false);
	assert.equal(projectConfig({ version: 1, servers: { fixture: { env: null } } }), false);
	assert.equal(projectConfig({ version: 1, servers: { fixture: { env: {}, oauth: false } } }), true);
});
