/** Offline. Drive compiled selector methods and the Alt compositor with a synthetic host and synchronous sink. */
import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters as strip } from "node:util";
import { Container, Text, VStack } from "@super-pi/tui";
import { ExtensionSelectorComponent } from "../../packages/coding-agent/dist/modes/interactive/components/extension-selector.js";
import { OAuthSelectorComponent } from "../../packages/coding-agent/dist/modes/interactive/components/oauth-selector.js";
import { UserMessageSelectorComponent } from "../../packages/coding-agent/dist/modes/interactive/components/user-message-selector.js";
import { InteractiveMode } from "../../packages/coding-agent/dist/modes/interactive/interactive-mode.js";
import { initTheme, theme } from "../../packages/coding-agent/dist/modes/interactive/theme/theme.js";
import { chooseMcpAction } from "../../packages/mcp-bridge/src/manager.js";
import { MAX_SERVERS } from "../../packages/mcp-bridge/src/security.js";
import { TuiAltScreen } from "@super-pi/tui";
import { FakeTerminal } from "../../tests/helpers/runtime-instrumentation.ts";
import { benchmarkInputsModified, currentCommit, readIntegerOption } from "./benchmark.ts";

if (!globalThis.gc) throw new Error("Run with --expose-gc");
const runs = readIntegerOption("--runs", 1000);
assert.ok(runs >= 2);
const timingOnly = process.argv.includes("--timing-only");
const menuFixture = process.argv.includes("--menu");
const plain = process.argv.includes("--plain");
const auth = process.argv.includes("--auth");
const fork = process.argv.includes("--fork");
const inline = auth || fork;
const skills = process.argv.includes("--skills");
const scroll = process.argv.includes("--scroll");
const filter = process.argv.includes("--filter");
const fixture = skills ? "skills" : menuFixture ? "menu" : plain ? "plain" : auth ? "auth" : fork ? "fork" : "mcp";
assert.ok(fixture !== "mcp" || !scroll, "use --menu for unbounded scroll, MCP is capped");
const workload = scroll ? "scroll" : filter ? "filter" : "toggle";
assert.ok(!filter || (menuFixture && !scroll), "--filter requires --menu without --scroll");
if (scroll) assert.ok(runs <= 9700, "leave room for continuous scroll warmup");
assert.ok(Number(auth) + Number(plain) + Number(menuFixture) + Number(fork) + Number(process.argv.includes("--skills")) <= 1, "choose one control");
initTheme("dark", false);

function countSites(node, totals: Map<string, number>) {
	const frame = node.callFrame;
	const key = (frame.url.split("/").at(-1) ?? "") + ":" + (frame.lineNumber + 1) + " " + frame.functionName;
	if (node.selfSize) totals.set(key, (totals.get(key) ?? 0) + node.selfSize);
	for (const child of node.children ?? []) countSites(child, totals);
}

async function measure(ui: TuiAltScreen, terminal: FakeTerminal, view: Pick<ExtensionSelectorComponent, "handleInput">) {
	const durations = new Float64Array(runs);
	const inspector = new Session();
	const sites = new Map<string, number>();
	// Observe each fixture's rendered first row. No strings or snapshots needed per key.
	const owner = view as any;
	const top = (): number => {
		if (skills) {
			if (owner.rowStart !== undefined) return owner.rowStart;
			// Baseline before row caching. Recover the first visible index from its layout.
			const size = owner.getMaxVisibleRows();
			return Math.max(0, Math.min(owner.selectedIndex - Math.floor(size / 2), owner.filteredRows.length - size));
		}
		return fork ? owner.start : plain ? owner.menu.top : owner.top;
	};
	const step = (i: number) => {
		view.handleInput(filter ? (i % 2 ? "\x7f" : "9") : scroll || i % 2 === 0 ? "\x1b[B" : "\x1b[A");
		ui.renderNow();
	};
	for (let i = 0; i < 200; i++) step(i);
	terminal.writes.length = 0;
	ui.renderNow();
	assert.equal(terminal.bytesWritten, 0, "unchanged overlay");
	globalThis.gc!();
	let peakHeap = process.memoryUsage().heapUsed;
	const heapBefore = peakHeap;
	let bytes = 0;
	let writes = 0;
	if (!timingOnly) {
		inspector.connect();
		await inspector.post("HeapProfiler.enable");
		await inspector.post("HeapProfiler.startSampling", {
			samplingInterval: 8192, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
		});
	}
	let viewportChanges = 0, previous = top(), filterChanges = 0;
	const cpu = timingOnly ? process.cpuUsage() : undefined;
	for (let i = 0; i < runs; i++) {
		const start = timingOnly ? performance.now() : 0;
		step(i);
		if (timingOnly) durations[i] = (performance.now() - start) * 1000;
		const first = top();
		if (first !== previous) viewportChanges++;
		previous = first;
		if (filter && owner.input.getValue() === (i % 2 ? "" : "9")) filterChanges++;
		bytes += terminal.bytesWritten;
		writes += terminal.writes.length;
		terminal.writes.length = 0;
		if (i % 32 === 0 || i + 1 === runs) peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
	}
	const used = cpu && process.cpuUsage(cpu);
	if (!timingOnly) {
		const { profile } = await inspector.post("HeapProfiler.stopSampling");
		inspector.disconnect();
		countSites(profile.head, sites);
	}
	assert.equal(writes, runs, "each movement must reach the sink");
	if (scroll) assert.equal(viewportChanges, runs, "must shift the viewport on every measured input");
	if (filter) assert.equal(filterChanges, runs, "every edit must update filter text");
	if (timingOnly) durations.sort();
	return {
		writes, bytes, workload, viewportChanges, filterChanges,
		p50us: timingOnly ? durations[Math.floor(runs / 2)] : undefined,
		p95us: timingOnly ? durations[Math.ceil(runs * 0.95) - 1] : undefined,
		maxUs: timingOnly ? durations[runs - 1] : undefined,
		cpuUs: used ? used.user + used.system : undefined, heapBefore, peakHeap,
		sampledBytesPerMove: timingOnly ? null : [...sites.values()].reduce((a, b) => a + b, 0) / runs,
		topSites: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 5),
	};
}

async function scenario(n: number, columns: number, rows: number, profile: boolean) {
	const servers = Array.from({ length: n }, (_, i) => ({ id: i === 0 ? "blender" : i === 1 ? "godot-ai" : "server-" + i, enabled: true }));
	const states = inline || plain || menuFixture ? undefined : new Map(servers.map(({ id }, i) => [id, {
		status: i ? "connected" : "cached", tools: new Map(Array.from({ length: i ? 47 : 26 }, (_, j) => ["tool_" + j, {}])),
	}]));
	const terminal = new FakeTerminal(columns, rows);
	const ui = new TuiAltScreen(terminal);
	const mode = Object.create(InteractiveMode.prototype);
	mode.ui = ui;
	mode.editor = new Container();
	mode.editorContainer = new Container();
	ui.setLayoutRoot(new VStack([
		{ component: new Text("history\n".repeat(rows)), basis: inline ? 0 : "auto", grow: inline ? 1 : 0, shrink: 1, minSize: 1 },
		{ component: mode.editorContainer, minSize: 3, shrink: 1 },
		{ component: new Text("footer"), minSize: 1, shrink: 0 },
	]));
	const controller = new AbortController();
	ui.start();
	const select = mode.showExtensionSelector.bind(mode);
	// Explicit control for the generic list. Never benchmark a blocked manager as a success.
	if (fork) mode.showSelector((done: () => void) => {
		const picker = new UserMessageSelectorComponent(servers.map(({ id }) => ({ id, text: id + "\n下一行" })), done, done, "blender");
		return { component: picker, focus: picker.getMessageList() };
	});
	if (auth) mode.showSelector((done: () => void) => {
		const picker = new OAuthSelectorComponent("login", servers.map(({ id }) => ({ id, name: id, authType: "oauth" })), done, done);
		return { component: picker, focus: picker };
	});
	const pending = inline ? undefined : plain ? select("MCP", servers.map(server => server.id), { signal: controller.signal }) : menuFixture
		? select("MCP", servers.map(server => server.id), { signal: controller.signal, menu: {
			searchable: filter, rows: servers.map((server, i) => ({ label: server.id, status: i ? "已连接" : "已缓存", meta: i ? "47 个工具" : "26 个工具" })),
		} })
		: chooseMcpAction({ servers }, { states }, undefined, { hasUI: true, mode: "tui", ui: { select } }, controller.signal);
	try {
		ui.renderNow(true);
		await ui.flushTerminalFrames();
		const view = fork ? mode.editorContainer.children[0].getMessageList() : auth ? mode.editorContainer.children[0] : mode.extensionSelector;
		const screen = ui as unknown as { previousScreen: string[] };
		const first = screen.previousScreen.map(strip);
		const firstRow = first.findIndex(s => s.includes("MCP") || (fork && s.includes("创建分支")) || s.includes("Enlarge") || (auth && (s.includes("登录") || s.includes("Select provider"))));
		view.handleInput("\x1b[B");
		ui.renderNow();
		const changedRows = screen.previousScreen.filter((s, i) => strip(s) !== first[i]).length;
		const moved = screen.previousScreen.some(s => strip(s).includes("godot-ai") && /[→›]/u.test(strip(s)));
		view.handleInput("\x1b[A");
		ui.renderNow();
		assert.ok(moved, `navigation failed at ${n} ${columns}x${rows}: ${screen.previousScreen.map(strip).join("\n")}`);
		return {
			n, columns, rows, exceedsServerLimit: n > MAX_SERVERS, firstRow: firstRow + 1, moved, changedRows,
			snapshot: n === 2 && columns === 80 ? first.map(s => s.trimEnd()).filter(s => s && !/^\s*(history|footer)$/.test(s)) : undefined,
			metrics: profile ? await measure(ui, terminal, view) : undefined,
			ref: new WeakRef(view),
			owners: { mode, ui, terminal, controller },
		};
	} finally {
		if (fork) mode.editorContainer.children[0].getMessageList().handleInput("\x1b");
		if (auth) mode.editorContainer.children[0].handleInput("\x1b");
		controller.abort();
		await pending;
		await ui.stop();
	}
}

async function skillsFixture(n: number) {
	const path = "../../packages/extensions/skills/skills-command.ts";
	const { SkillsManagerModal } = await import(path);
	const terminal = new FakeTerminal(80, 24);
	const ui = new TuiAltScreen(terminal);
	ui.setLayoutRoot(new Text("history\n".repeat(24)));
	ui.start();
	const skills = Array.from({ length: n }, (_, i) => ({
		name: "skill" + String(i).padStart(6, "0"), skillId: String(i), scope: "global",
		path: "./fixture/" + i + "/SKILL.md", updated: "", created: "", description: "sample description",
	}));
	const picker = new SkillsManagerModal(ui, theme, [], { projectName: null, close() {} }, { managedSkills: skills });
	const overlay = ui.showOverlay(picker, { anchor: "bottom-left", width: "100%", margin: { bottom: 1 }, maxHeight: "100%" });
	try {
		ui.renderNow(true);
		await ui.flushTerminalFrames();
		const rows = picker.render(80).length;
		picker.handleInput("\x1b[B");
		ui.renderNow();
		assert.ok(picker.render(80).some((line: string) => strip(line).includes("›") && strip(line).includes("skill000001")));
		picker.handleInput("\x1b[A");
		ui.renderNow();
		return { n, rows, metrics: await measure(ui, terminal, picker), ref: new WeakRef(picker), ui, terminal };
	} finally {
		overlay.hide();
		picker.dispose?.();
		await ui.stop();
	}
}

if (process.argv.includes("--skills")) {
	const results = [];
	for (const size of scroll ? [10000] : [16, 1000, 10000]) {
		const { ref, ui, terminal, ...data } = await skillsFixture(size);
		await setImmediate();
		globalThis.gc!();
		await setImmediate();
		globalThis.gc!();
		const released = !ref.deref();
		assert.equal(ui.terminal, terminal);
		results.push({ ...data, released, heapAfterGc: process.memoryUsage().heapUsed });
	}
	console.log(JSON.stringify({ commit: currentCommit(), modifiedInputs: benchmarkInputsModified(), workload, fixture, modules: "source skills + dist TUI", node: process.version, timingOnly, runs, results }, null, 2));
	assert.ok(results.every(row => row.released && row.rows <= 23));
} else {
	await panelFixtures();
}

async function panelFixtures() {
	const results = [];
	for (const [n, cols, rows] of [[2, 80, 24], [MAX_SERVERS, 60, 16], [MAX_SERVERS, 80, 24], [17, 80, 24], [18, 80, 24], [2, 40, 8], [100, 120, 40], [1000, 160, 48], [10000, 80, 24]]) {
		if (fixture === "mcp" && n > MAX_SERVERS) continue;
		if ((scroll || filter) && n !== 10000) continue;
		const { ref, owners, ...data } = await scenario(n, cols, rows, cols === 80);
		await setImmediate();
		globalThis.gc!();
		await setImmediate();
		globalThis.gc!();
		const released = !ref.deref();
		// Keep the owner graph reachable through the observation, excluding it from JSON.
		assert.equal(owners.mode.ui, owners.ui);
		assert.equal(owners.ui.terminal, owners.terminal);
		assert.ok(owners.controller.signal.aborted);
		results.push({ ...data, released, heapAfterGc: process.memoryUsage().heapUsed });
	}
	console.log(JSON.stringify({ commit: currentCommit(), modifiedInputs: benchmarkInputsModified(), workload, fixture, modules: "dist", node: process.version, menuFixture, plain, auth, fork, timingOnly, runs, results }, null, 2));
	assert.ok(results.every(result => result.released), "selector retained by a live owner");
}
