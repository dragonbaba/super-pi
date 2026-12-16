import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { benchmarkInputsModified, currentCommit } from "./benchmark.ts";
import { distribution } from "./tui-baseline-metrics.ts";

const require = createRequire(import.meta.url);
const { spawn } = require("node-pty");
const { Terminal } = require("@xterm/headless");
assert.equal(process.platform, "win32", "requires Windows ConPTY");
const { values: { heavy, slow, gate, startup, bundled, traceFs, idle: idleProbe, wide } } = parseArgs({ options: {
	heavy: { type: "boolean", default: false }, slow: { type: "boolean", default: false }, gate: { type: "boolean", default: false },
	startup: { type: "boolean" }, bundled: { type: "boolean" }, traceFs: { type: "boolean" }, idle: { type: "boolean" },
	wide: { type: "boolean" },
} });
assert.ok(!traceFs || startup, "use --traceFs with --startup only");
assert.ok(!wide || idleProbe, "use --wide with --idle only");
assert.ok(!(startup && idleProbe) && (startup || idleProbe ? !heavy && !slow && !gate : !bundled));
const idleFromMs = 5000, idleToMs = 67000;
const cli = path.resolve(bundled ? "scripts/superpi.mjs" : "packages/coding-agent/dist/cli.js");
const fixture = path.resolve("tests/fixtures/tui-responsiveness-provider.mjs");
assert.ok(fs.existsSync(cli) && fs.existsSync(fixture), "Run from the repository root after build:offline");
const root = path.resolve(".task-tmp");
fs.mkdirSync(root, { recursive: true });
assert.equal(path.relative(root, fs.realpathSync(root)), "");
let term = new Terminal({ cols: wide ? 180 : 80, rows: 24, allowProposedApi: true });
const cwd = fs.mkdtempSync(path.join(root, "tui-responsiveness-"));
const initialLines = heavy ? 1600 : 60;
let child, exitCode, observer, bytes = 0;
let follow = false, highWater = 0, lastProgress = 0, maxGapMs = 0, progressFrames = 0;
function screen() {
	const b = term.buffer.active;
	const lines = [];
	for (let i = 0; i < term.rows; i++) lines.push(b.getLine(b.viewportY + i)?.translateToString(true) ?? "");
	return lines.join("\n");
}

function lastId(text) {
	let id = 0;
	for (const match of text.matchAll(/B(\d{5})/g)) id = Math.max(id, Number(match[1]));
	return id;
}

function painted() {
	const text = screen();
	const now = performance.now();
	if (follow) {
		const id = lastId(text);
		if (id > highWater) {
			maxGapMs = Math.max(maxGapMs, now - lastProgress);
			highWater = id;
			lastProgress = now;
			progressFrames++;
		}
	}
	observer?.(text, now);
}

// Resolve only after xterm has applied the output. Each measured input must
// change an observable predicate, even if a spinner or unrelated delta arrives.
function until(label, matches, data) {
	assert.ok(!observer);
	if (matches(screen())) {
		assert.equal(data, undefined, "pre-existing screen match for " + label);
		return Promise.resolve(0);
	}
	return new Promise((resolve, reject) => {
		const deadline = setTimeout(() => {
			observer = undefined;
			reject(new Error("Timed out waiting for " + label + ", exit=" + exitCode + ", last row=" + lastId(screen())));
		}, 15000);
		const start = performance.now();
		observer = (text, now) => {
			if (!matches(text)) return;
			observer = undefined;
			clearTimeout(deadline);
			resolve(now - start);
		};
		if (data !== undefined) child.write(data);
	});
}

function start(origin) {
	const agent = path.join(cwd, "agent");
	fs.mkdirSync(path.join(agent, "config"), { recursive: true });
	fs.writeFileSync(path.join(agent, "config", "settings.json"), JSON.stringify({ theme: "dark", enableInstallTelemetry: false }));
	const env = {
		HOME: cwd, USERPROFILE: cwd, SP_CODING_AGENT_DIR: agent, SP_CODING_AGENT_SESSION_DIR: path.join(cwd, "sessions"),
		TMP: cwd, TEMP: cwd, TMPDIR: cwd, SP_OFFLINE: "1", TERM: "xterm-256color", COLORTERM: "truecolor",
		APPDATA: cwd, LOCALAPPDATA: cwd, XDG_CONFIG_HOME: cwd, SP_BENCH_LINES: String(initialLines),
		SP_BENCH_GATE: gate ? "1" : "0",
	};
	for (const name of ["Path", "PATH", "SystemRoot", "ComSpec", "PATHEXT", "WINDIR", "SystemDrive"]) {
		if (process.env[name]) env[name] = process.env[name];
	}
	const preload = [];
	if (idleProbe) {
		// Keep the enclosing worktree's changes out of periodic git status.
		execFileSync("git", ["init", "--quiet", "--template=", "--initial-branch=fixture"], { cwd, env, windowsHide: true });
		fs.writeFileSync(path.join(cwd, ".gitignore"), "*\n");
		env.SP_BENCH_START_NS = String(origin);
		env.SP_BENCH_FROM_MS = String(idleFromMs);
		env.SP_BENCH_TO_MS = String(idleToMs);
		preload.push("--import", new URL("../../tests/fixtures/tui-idle-counts.mjs", import.meta.url).href);
	}
	if (startup) {
		env.SP_TIMING = "1";
		env.SP_BENCH_START_NS = String(origin);
		env.SP_BENCH_FS = traceFs ? "1" : "0";
		preload.push("--import", new URL("../../tests/fixtures/tui-startup-timing.mjs", import.meta.url).href);
	}
	child = spawn(process.execPath, [...preload, cli, "--offline", "--no-session", ...(bundled ? [] : ["--no-extensions"]), "--no-tools", "--no-mcp",
		"--no-context-files", "--no-skills", "--no-prompt-templates", "--provider", "responsiveness-fixture",
		"--model", "fixture", "-e", fixture], { cwd, env, cols: term.cols, rows: term.rows, name: "xterm-256color" });
	const active = child;
	child.onExit(e => { if (active === child) exitCode = e.exitCode; });
	child.onData(data => {
		if (active !== child) return;
		bytes += Buffer.byteLength(data);
		term.write(data, painted);
	});
}

async function exitFixture() {
	await until("exit command", text => text.includes("/endcheck"), "/endcheck");
	child.write("\r");
	for (let n = 0; n < 200 && exitCode === undefined; n++) await wait(50);
	assert.equal(exitCode, 0);
	return JSON.parse(fs.readFileSync(path.join(cwd, "outcomes.json"), "utf8"));
}

async function startupPair() {
	const results = [];
	for (const phase of ["cold", "warm"]) {
		const origin = process.hrtime.bigint();
		start(origin);
		const spawnMs = Number(process.hrtime.bigint() - origin) / 1e6;
		await until("initial footer", text => text.includes("沙箱读写"));
		const firstScreenMs = Number(process.hrtime.bigint() - origin) / 1e6;
		const firstKeyMs = await until("first key", text => text.includes("Ω"), "Ω");
		await until("clear draft", text => !text.includes("Ω"), "\x15");
		assert.deepEqual(await exitFixture(), []);
		const file = path.join(cwd, "startup.json");
		const stages = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.ok(stages.factories >= 1 && stages.mainMs >= 0 && stages.extensionsMs >= 0 && stages.modelSelectionMs >= 0);
		assert.equal(stages.compileCache, true);
		assert.equal(stages.factories > 1, !!bundled);
		assert.equal(stages.operations > 0, !!traceFs);
		results.push({ phase, spawnMs, ...stages, firstScreenMs, firstKeyMs, exitCode });
		if (phase === "cold") {
			fs.unlinkSync(file);
			fs.unlinkSync(path.join(cwd, "outcomes.json"));
			child = undefined;
			exitCode = undefined;
			term.dispose();
			term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
		}
	}
	return { commit: currentCommit(), modifiedInputs: benchmarkInputsModified(), node: process.version,
		bundled: !!bundled, traceFs: !!traceFs, results };
}

async function idleRun() {
	const origin = process.hrtime.bigint();
	const elapsed = () => Number(process.hrtime.bigint() - origin) / 1e6;
	start(origin);
	await until("initial footer", text => text.includes("沙箱读写"));
	await until("draft", text => text.includes("Ω"), "Ω");
	assert.ok(elapsed() < idleFromMs, "first input missed the warmup window");
	const clockVisible = /\d\d:\d\d/.test(screen().split("\n").slice(-4).join("\n"));
	await wait(idleToMs - elapsed() + 100);
	const keyMs = await until("committed input", text => text.includes("Ω中"), "中");
	await until("clear draft", text => !text.includes("Ω中"), "\x15");
	assert.deepEqual(await exitFixture(), []);
	const counts = JSON.parse(fs.readFileSync(path.join(cwd, "idle-counts.json"), "utf8"));
	assert.ok(counts.active);
	return { commit: currentCommit(), modifiedInputs: benchmarkInputsModified(), node: process.version,
		bundled: !!bundled, columns: term.cols, clockVisible, durationMs: idleToMs - idleFromMs, counts, keyMs, exitCode };
}

async function run() {
	if (idleProbe) return idleRun();
	if (startup) return startupPair();
	const startTime = performance.now();
	start();
	await until("initial footer", text => text.includes("沙箱读写"));
	const firstScreenMs = performance.now() - startTime;
	const firstKeyMs = await until("first key", text => text.includes("Ω"), "Ω");
	const interactiveMs = performance.now() - startTime;
	const idle = [], streaming = [], paused = [], pauseDurations = [], pageUp = [], bottomKey = [];
	let prompt = "Ω";
	for (const c of "abcdefghijklmno中文输入界面测试连续滚动性能好") {
		prompt += c;
		idle.push(await until("idle key", text => text.includes(prompt), c));
		await wait(15);
	}
	const firstDeltaMs = await until("first stream", text => lastId(text) >= initialLines, "\r");
	highWater = lastId(screen());
	lastProgress = performance.now();
	follow = true;
	let typed = "";
	for (const c of "Ψwertyuiop输入测试甲乙丙丁戊己") {
		typed += c;
		const pause = slow && typed.length % 5 === 0;
		if (pause) {
			child.pause();
			const begin = performance.now();
			setTimeout(() => {
				pauseDurations.push(performance.now() - begin);
				child.resume();
			}, 200);
		}
		(pause ? paused : streaming).push(await until("streaming key", text => text.includes(typed), c));
		assert.equal(paused.length, pauseDurations.length, "echo arrived before reader resumed");
		await wait(20);
	}
	await until("clear draft", text => !text.includes(typed), "\x15");
	maxGapMs = Math.max(maxGapMs, performance.now() - lastProgress);
	follow = false;
	assert.ok(progressFrames > 0, "no new stream rows during input");
	for (let i = 0; i < 5; i++) {
		const bottom = lastId(screen());
		pageUp.push(await until("page up", text => lastId(text) > 0 && lastId(text) < bottom, "\x1b[5~"));
		bottomKey.push(await until("return to bottom", text => lastId(text) >= bottom, "\x1b[1;5F"));
	}
	const cancelMs = await until("cancellation", text => text.includes("TURN_1_aborted"), "\x1b");
	await until("next prompt", text => text.includes("nextcheck"), "nextcheck");
	const finalMs = await until("next complete turn", text => text.includes("TURN_2_stop") && text.includes("F00080"), "\r");
	const requests = await exitFixture();
	assert.deepEqual(requests.map(r => r.outcome), ["aborted", "stop"]);
	assert.equal(requests[1].deltas, 40);
	if (gate) assert.ok(requests[0].bufferedWindows > 0, "no writes held");
	assert.equal(requests[1].bufferedWindows, 0);
	function stats(times) { return times.length ? { count: times.length, ...distribution(times) } : null; }
	return { commit: currentCommit(), modifiedInputs: benchmarkInputsModified(), node: process.version,
		initialLines, slow, gate, firstScreenMs, firstKeyMs, interactiveMs, firstDeltaMs, idle: stats(idle), streaming: stats(streaming),
		paused: stats(paused), pauseDurations, pageUp: stats(pageUp), bottomKey: stats(bottomKey),
		maxGapMs, progressFrames, cancelMs, finalMs, requests, bytes, exitCode };
}

async function finish(code, message) {
	if (child && exitCode === undefined) {
		child.kill();
		for (let n = 0; n < 120 && exitCode === undefined; n++) await wait(50);
	}
	term.dispose();
	if (child && exitCode === undefined) throw new Error("Child did not exit. Preserved " + cwd);
	assert.equal(path.dirname(cwd), root);
	assert.equal(path.relative(cwd, fs.realpathSync(cwd)), "");
	fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 4 });
	fs.writeSync(code === 0 ? 1 : 2, message + "\n");
	// node-pty can retain a Windows helper handle after the child exit event.
	process.exit(code);
}
run().then(result => finish(0, JSON.stringify(result)), error => finish(1, error.stack));
