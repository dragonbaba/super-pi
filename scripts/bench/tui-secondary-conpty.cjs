/** Windows-only smoke test of the compiled CLI. Run after build:offline from the repository root. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { setTimeout: wait } = require("node:timers/promises");
const { spawn } = require("node-pty");
const { Terminal } = require("@xterm/headless");
const { execFileSync } = require("node:child_process");

assert.equal(process.platform, "win32", "requires Windows ConPTY");
const theme = process.argv[2] || "dark";
assert.ok(theme === "light" || theme === "dark");
const cli = path.resolve("packages/coding-agent/dist/cli.js");
assert.ok(fs.existsSync(cli), "build the workspace first");
const revision = execFileSync("git", ["rev-parse", "HEAD"], {encoding: "utf8"}).trim();
const modifiedInputs = !!execFileSync("git", ["status", "--porcelain", "--", "packages", "scripts/bench", "tests"], {encoding: "utf8"}).length;
const root = path.resolve(".task-tmp");
fs.mkdirSync(root, { recursive: true });
assert.equal(path.relative(root, fs.realpathSync(root)), "", "scratch root must not be redirected");
const cwd = fs.mkdtempSync(path.join(root, "panels-conpty-"));

// Serialized to a temporary extension. All servers, skills and decisions are fixtures.
function fixture(pi) {
	pi.registerCommand("panelcheck", { description: "Open a test dialog", async handler(_, ctx) {
		const result = await ctx.ui.select("CHECK_DIALOG", ["CHOICE_A", "CHOICE_B"], {
			kind: "permission",
			details: Array.from({ length: 80 }, (_, i) => "ROW-" + String(i).padStart(3, "0") + " TXT").join("\n"),
		});
		ctx.ui.notify("RESULT_" + result, "info");
	}});
	pi.registerCommand("questions", { description: "Test pages", async handler(_, ctx) {
		let selected = 0, text = "";
		for (;;) {
			const first = await ctx.ui.questionPage({title: "ASK_FIRST", options: ["FIXED"], selected, index: 0, count: 2, text});
			if (!first) return;
			selected = first.selected;
			text = first.text;
			const second = await ctx.ui.questionPage({title: "ASK_SECOND", options: [], selected: 0, index: 1, count: 2, text: ""});
			if (second?.back) continue;
			ctx.ui.notify("ANSWER_" + selected + "_" + text + "_" + second?.text, "info");
			return;
		}
	}});
	pi.registerCommand("mcptest", { description: "Test MCP", async handler(_, ctx) {
		const servers = [{ id: "MOCK_" + "长".repeat(65), enabled: true }, { id: "demo2", enabled: true }];
		const state = { status: "connected", tools: new Map([["first", { description: "first" }],
			["target", { description: "示例".repeat(25) + " ENDWORD" }]]) };
		let snapshots = 0;
		const config = { servers }, runtime = { states: new Map([[servers[0].id, state]]) };
		await chooseMcpAction(config, runtime, null, ctx, new AbortController().signal, () => {
			if (++snapshots === 2) state.tools.set("third", { description: "new" });
			return { config, runtime };
		});
		ctx.ui.notify("MCP_EXIT", "info");
	}});
	pi.registerCommand("skilltest", { description: "Test skills", async handler(_, ctx) {
		const skills = Array.from({ length: 100 }, (_, i) => ({
			name: "DEMO_SKILL_" + i, skillId: String(i), scope: "global", path: "./fixture/" + i + "/SKILL.md",
		}));
		await ctx.ui.custom((ui, colors, keys, done) => new SkillsManagerModal(ui, colors, [], {
			close: () => done(), projectName: null,
		}, { managedSkills: skills }), { overlay: true, overlayOptions: {anchor: "bottom-left", width: "100%", margin: {bottom: 1}} });
		ctx.ui.notify("SKILLS_EXIT", "info");
	}});
	pi.registerCommand("endcheck", { description: "Finish", handler: async (_, ctx) => ctx.shutdown() });
}

const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, scrollback: 80 });
let child, exitCode;
function screen() {
	const b = term.buffer.active;
	return Array.from({length: term.rows}, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) || "");
}
async function until(pattern) {
	for (let n = 0; n < 150; n++) {
		await wait(50);
		const lines = screen();
		if (pattern.test(lines.join("\n"))) return lines;
		if (exitCode !== undefined) break;
	}
	throw Error("Expected " + pattern + ", child exit " + exitCode);
}
async function key(data) { child.write(data); await wait(200); }
async function command(name, pattern) { await key("/" + name); await key("\r"); return until(pattern); }
async function resize(width, height) { term.resize(width, height); child.resize(width, height); await wait(400); }
function start() {
	const agent = path.join(cwd, "agent"), ext = path.join(cwd, "panel.mjs");
	fs.mkdirSync(path.join(agent, "config"), { recursive: true });
	fs.writeFileSync(path.join(agent, "config", "settings.json"), JSON.stringify({ theme, enableInstallTelemetry: false }));
	const manager = pathToFileURL(path.resolve("packages/mcp-bridge/src/manager.js")).href;
	const skills = pathToFileURL(path.resolve("packages/memory/dist/handlers/skills-command.js")).href;
	fs.writeFileSync(ext, 'import { chooseMcpAction } from "' + manager + '";\nimport { SkillsManagerModal } from "' +
		skills + '";\nexport default ' + fixture.toString());
	const env = {
		HOME: cwd, USERPROFILE: cwd, SP_CODING_AGENT_DIR: agent, SP_CODING_AGENT_SESSION_DIR: path.join(cwd, "sessions"),
		TMP: cwd, TEMP: cwd, TMPDIR: cwd, SP_OFFLINE: "1", TERM: "xterm-256color", COLORTERM: "truecolor",
		APPDATA: cwd, LOCALAPPDATA: cwd, XDG_CONFIG_HOME: cwd,
	};
	for (const name of ["Path", "PATH", "SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "SystemDrive"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	child = spawn(process.execPath, [cli, "--offline", "--no-session", "--no-extensions", "--no-tools", "--no-mcp",
		"--no-context-files", "--no-skills", "--no-prompt-templates", "-e", ext],
		{ cwd, env, cols: 80, rows: 24, name: "xterm-256color" });
	child.onExit(e => { exitCode = e.exitCode; });
	child.onData(data => term.write(data));
}

async function run() {
	start();
	await until(/沙箱读写/);
	await wait(450);
	await command("panelcheck", /ROW-000/);
	await key("\x1b[6~"); await until(/ROW-01[789]/);
	assert.ok(!screen().join("").includes("ROW-000"));
	await key("\x1b[5~");
	const before = await until(/ROW-000/);
	await key("\x1b[B");
	const after = await until(/› CHOICE_B/);
	const changed = before.filter((line, i) => line !== after[i]).length;
	assert.equal(changed, 2);
	const index = after.findIndex(line => line.includes("› CHOICE_B"));
	const buffer = term.buffer.active;
	const color = buffer.getLine(buffer.viewportY + index).getCell(after[index].indexOf("›")).getBgColor();
	assert.equal(color, theme === "dark" ? 0x3a3a4a : 0xd0d0e0);
	await resize(40, 8);
	const small = await until(/› CHOICE_B/);
	assert.ok(small.some(row => row.includes("CHECK_DIALOG")));
	assert.equal(small.length, 8);
	await key("\r"); await until(/RESULT_CHOICE_B/);
	await command("questions", /ASK_FIRST/);
	await key("\r"); await until(/ASK_SECOND/);
	await key("\x1b"); await until(/ASK_FIRST/);
	await key("\x1b[B"); await until(/› 2\. 自定义回答/);
	await key("custom"); await until(/custom/);
	await key("\r"); await until(/ASK_SECOND/);
	await key("\x1b"); await until(/ASK_FIRST/);
	assert.ok(screen().some(s => s.includes("custom")));
	await key("\r"); await until(/ASK_SECOND/);
	await key("mytext"); await key("\r"); await until(/ANSWER_1_custom_mytext/);

	await command("settings", /设置/);
	await key("theme"); await until(/› Theme/);
	await key("\r"); await until(/Automatic/);
	await key("\x1b[A");
	if (theme === "light") await key("\x1b[A");
	await until(/› Automatic/); await key("\r");
	const auto = await until(/› Light theme/);
	assert.ok(auto.some(s => s.includes("Dark theme")) && auto.some(s => s.includes("Apply")));
	assert.ok(auto.at(-1).includes("沙箱读写"));
	await key("\x1b"); await until(/› Theme/); await key("\x1b");
	await command("trust", /› 不更改/);
	await key("\x1b[A"); await until(/› Do not trust/);
	await key("\x1b[B"); await until(/› 不更改/);
	await key("\x1b");
	for (const [name, expected] of [["model", /切换模型/], ["resume", /恢复会话/], ["tree", /会话树/]]) {
		const opened = await command(name, expected);
		assert.ok(opened.at(-1).includes("沙箱读写"));
		await key("probe");
		const filtered = await until(/probe/);
		assert.ok(expected.test(filtered.join("\n")));
		await key("\x1b");
		if (name === "tree") {
			assert.ok(expected.test(screen().join("\n")) && !screen().join("\n").includes("probe"));
			await key("\x1b");
		}
		assert.ok(!expected.test(screen().join("\n")), name + " did not close");
	}
	await command("fork", /No messages to fork from/);
	await resize(80, 24);
	await command("skilltest", /› .*DEMO_SKILL_0/);
	await key("\x1b[B"); await until(/› .*DEMO_SKILL_1/);
	await key("\x1b"); await until(/SKILLS_EXIT/);
	await command("mcptest", /› MOCK_.*2 个工具/);
	await key("R");
	const rootRows = await until(/› MOCK_.*3 个工具/);
	const selected = rootRows.findIndex(line => line.includes("› MOCK_"));
	assert.ok(rootRows[selected].includes("已连接"));
	const row = term.buffer.active.getLine(term.buffer.active.viewportY + selected);
	for (let x = rootRows[selected].indexOf("›"); x < term.cols; x++) assert.equal(row.getCell(x).getBgColor(), color);
	await key("\r"); await until(/浏览工具/);
	await key("\r"); await until(/› first/);
	await key("endword"); await until(/› target/);
	await resize(40, 8);
	await until(/› target.*示例/);
	await key("\r");
	await until(/target/);
	await key("\x1b[6~");
	const detail = await until(/示例.*示例/);
	assert.ok(detail.at(-1).includes("沙箱读写"));
	await key("\x1b"); await until(/› target/);
	for (let i = 0; i < 3; i++) await key("\x1b");
	await until(/MCP_EXIT/);
	await key("/endcheck"); await key("\r");
	for (let i = 0; i < 120 && exitCode === undefined; i++) await wait(50);
	assert.equal(exitCode, 0);
	return {revision, modifiedInputs, theme, color: color.toString(16), changed, exitCode};
}

async function finish(code, result) {
	if (child && exitCode === undefined) {
		child.kill();
		for (let i = 0; i < 120 && exitCode === undefined; i++) await wait(50);
	}
	term.dispose();
	if (child && exitCode === undefined) throw Error("ConPTY child did not exit. Preserved " + cwd);
	assert.equal(path.dirname(cwd), root);
	assert.equal(path.relative(cwd, fs.realpathSync(cwd)), "", "owned directory changed");
	fs.rmSync(cwd, {recursive: true, force: true, maxRetries: 4});
	// node-pty can keep a Windows helper handle after the public exit event.
	fs.writeSync(code === 0 ? 1 : 2, result + "\n");
	process.exit(code);
}
run().then(result => finish(0, JSON.stringify(result)), error => finish(1, error.message));
