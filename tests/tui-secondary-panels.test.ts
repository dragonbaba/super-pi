import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters as strip } from "node:util";
import { SettingsList, SelectList, Container, getKeybindings, Input, setKeybindings, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@super-pi/tui";
import { createRequire } from "node:module";
import { SessionSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/session-selector.ts";
import { MenuPanel, panelRow } from "../packages/coding-agent/src/modes/interactive/components/menu-panel.ts";
import { InteractiveMode } from "../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { TuiAltScreen } from "../packages/tui/src/tui-alt-screen.ts";
import { FakeTerminal } from "./helpers/runtime-instrumentation.ts";

initTheme("dark", false);

test("ten thousand choices stay bounded, scroll, resize and release their source", () => {
	const terminal = new FakeTerminal(40, 8);
	const values = Array.from({ length: 10000 }, (_, i) => "id-" + i);
	const received: unknown[] = [];
	const menu = new MenuPanel("菜单", values, {}, terminal, value => received.push(value));
	const first = menu.render(40);
	assert.equal(first.length, 7);
	assert.equal(menu.render(40), first);
	menu.handleInput("\x1b[B");
	const second = menu.render(40);
	assert.equal(first.filter((line, i) => line !== second[i]).length, 2);
	menu.handleInput("\x1b[6~");
	assert.ok(menu.render(40).map(strip).some(line => line.startsWith("› id-5")));
	menu.handleInput("\x1b[F");
	assert.match(menu.render(40).map(strip).join("\n"), /9997–10000 \/ 10000/);
	terminal.columns = 3;
	menu.handleInput("\r");
	assert.equal(menu.render(3).length, 1);
	menu.handleInput("\r");
	assert.equal(received.length, 0);
	terminal.columns = 60;
	assert.match(menu.render(60).map(strip).join("\n"), /› id-9999/);
	menu.handleInput("\r");
	menu.handleInput("\r");
	menu.cancel();
	assert.deepEqual(received, ["id-9999"]);
	assert.deepEqual(menu.render(60), []);
	assert.equal((menu as any).rows.length, 0);
	assert.equal((menu as any).options.length, 0);
	assert.equal((menu as any).frame, undefined);
	assert.equal(values.length, 10000);
});

test("sanitized, filtered rows retain original values and key bindings", () => {
	const old = getKeybindings();
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": ["ctrl+y"] }));
	try {
		const values = ["a", "opaque"];
		const received: unknown[] = [];
		const menu = new MenuPanel("工具", values, { searchable: true, rows: [
			{ label: "first" }, { label: "j中文😀e\u0301\n\x1b[32m", status: "可用", meta: "47" },
		] }, new FakeTerminal(48, 10), result => received.push(result));
		values[1] = "mutated";
		menu.render(48);
		menu.handleInput("j");
		const lines = menu.render(48);
		assert.ok(lines.every(line => visibleWidth(line) <= 48 && !line.includes("\n")));
		assert.match(lines.map(strip).join("\n"), /› j中文😀é\\n\\u001b/);
		assert.match(lines.map(strip).join("\n"), /Ctrl\+Y/);
		menu.handleInput("\r");
		assert.equal(received.length, 0);
		menu.handleInput("\x19");
		assert.deepEqual(received, ["opaque"]);
	} finally { setKeybindings(old); }
});

test("the interactive host restores the draft, aborts stale menus and keeps approvals separate", async () => {
	const terminal = new FakeTerminal(80, 24);
	let input!: (data: string) => void;
	(terminal as any).start = (fn: typeof input) => { input = fn; };
	const ui = new TuiAltScreen(terminal);
	const mode = Object.create(InteractiveMode.prototype);
	mode.ui = ui;
	mode.editor = new Input();
	mode.editor.setValue("中文 draft");
	mode.editorContainer = new Container();
	mode.editorContainer.addChild(mode.editor);
	ui.addChild(mode.editorContainer);
	ui.setFocus(mode.editor);
	ui.start();
	try {
		const controller = new AbortController();
		const pending = mode.showExtensionSelector("Menu", ["a", "b"], { menu: {}, signal: controller.signal });
		ui.renderNow();
		assert.ok(mode.extensionSelector instanceof MenuPanel);
		assert.equal((ui as any).resolvedOverlayRow, 18);
		input("\x1b[B");
		input("\r");
		assert.ok(mode.extensionSelector instanceof MenuPanel, "unpainted navigation must not settle");
		ui.renderNow();
		input("\r");
		assert.equal(await pending, "b");
		assert.equal(mode.editor.focused, true);
		assert.equal(mode.editor.getValue(), "中文 draft");
		const closing = mode.showExtensionSelector("Other", ["a"], { menu: {}, signal: controller.signal });
		const stale = mode.extensionSelector;
		controller.abort();
		assert.equal(await closing, undefined);
		const approval = mode.showExtensionSelector("approval", ["approve", "deny"], { menu: {}, details: "full request", kind: "permission" });
		stale.handleInput("\r");
		assert.ok(!(mode.extensionSelector instanceof MenuPanel));
		assert.match(mode.extensionSelector.render(80).map(strip).join("\n"), /full request/);
		input("\x1b");
		assert.equal(await approval, undefined);
	} finally {
		mode.hideExtensionSelector();
		await ui.stop();
	}
});

for (const count of [100, 1000]) test("the title shares columns with the range of " + count + " entries", () => {
	const title = "x".repeat(64) + "SUFFIX";
	const terminal = new FakeTerminal(80, 24);
	const menu = new MenuPanel(title, Array.from({ length: count }, (_, i) => "id-" + i), {}, terminal, () => {});
	assert.ok(menu.render(80).map(strip).join("\n").includes("1–13 / " + count));
	menu.handleInput("\x1b[C");
	assert.match(menu.render(80).map(strip).join("\n"), /SUFFIX/);
	menu.handleInput("\x1b[D");
	terminal.columns = 120;
	assert.match(menu.render(120).map(strip).join("\n"), /SUFFIX/);
	assert.doesNotMatch(menu.render(120).map(strip).join("\n"), /→ 详情/);
	menu.dispose();
});

test("inspection bounds a MiB label, preserves crossing surrogates, resizes and releases the window", () => {
	const terminal = new FakeTerminal(80, 24);
	const menu = new MenuPanel("T", ["x".repeat(4092) + "😀" + "y".repeat(1048576)], {}, terminal, () => {});
	menu.render(80);
	menu.handleInput("\x1b[C");
	const pages = (menu as any).preview;
	assert.equal(menu.render(80).length, 23);
	assert.ok(pages.lines.length < 60);
	assert.ok(pages.lines.join("").isWellFormed());
	for (let i = 0; i < 3; i++) {
		menu.handleInput("\x1b[6~");
		menu.render(80);
	}
	assert.match(pages.lines[0], /^😀/);
	terminal.columns = 40;
	menu.render(40);
	assert.ok(pages.lines.length < 120);
	menu.handleInput("\x1b[5~");
	menu.render(40);
	assert.equal(pages.lines[0], "T");
	assert.equal(pages.lines.slice(1).join(""), "x".repeat(4092));
	menu.handleInput("\x1b[D");
	assert.deepEqual(pages.lines, []);
	assert.equal(pages.source, "");
	menu.dispose();
});

test("a confirmation title remains inspectable after shrinking an open terminal", async () => {
	const terminal = new FakeTerminal(80, 8);
	const ui = new TuiAltScreen(terminal);
	const mode = Object.assign(Object.create(InteractiveMode.prototype), { ui });
	ui.start();
	try {
		const pending = mode.showExtensionConfirm("x".repeat(65) + "TITLE-END", "message");
		const view = mode.extensionSelector;
		assert.match(view.render(80).map(strip).join("\n"), /TITLE-END/);
		terminal.columns = 40;
		let all = view.render(40).map(strip).join("\n");
		for (let i = 0; i < 3; i++) {
			view.handleInput("\x1b[6~");
			all += view.render(40).map(strip).join("\n");
		}
		assert.match(all, /TITLE-END/);
		assert.match(all, /message/);
		view.cancel();
		assert.equal(await pending, false);
	} finally {
		mode.cancelExtensionDialogs();
		await ui.stop();
	}
});

test("plain extension selection keeps the complete original value without building offscreen Text children", async () => {
	const { ExtensionSelectorComponent } = await import("../packages/coding-agent/src/modes/interactive/components/extension-selector.ts");
	const values = Array.from({ length: 1000 }, (_, i) => "value " + i);
	values[999] = "中文".repeat(50) + "FINAL";
	const received: string[] = [];
	const list = new ExtensionSelectorComponent("菜单", values, value => received.push(value), () => assert.fail());
	list.render(40);
	list.handleInput("\x1b[F");
	assert.equal(list.children.length, 0);
	const lines = list.render(40);
	assert.ok(lines.length <= 23);
	assert.equal(lines, list.render(40));
	assert.match(lines.map(strip).join("\n"), /详情/);
	list.handleInput("\x1b[C");
	assert.match(list.render(40).map(strip).join("\n"), /FINAL/);
	list.handleInput("\r");
	assert.deepEqual(received, []);
	list.handleInput("\x1b[D");
	list.render(40);
	list.handleInput("\r");
	assert.deepEqual(received, [values[999]]);
	list.dispose();
});

test("extension input shows its hint, pages the title and restores draft and focus", async () => {
	const ui = new TuiAltScreen(new FakeTerminal(40, 8));
	const mode = Object.create(InteractiveMode.prototype);
	mode.ui = ui;
	mode.editor = new Input();
	mode.editor.setValue("preserved");
	mode.editorContainer = new Container();
	ui.addChild(mode.editor);
	ui.setFocus(mode.editor);
	ui.start();
	try {
		const pending = mode.showExtensionInput("step\n".repeat(6) + "last", "example");
		const component = mode.extensionInput;
		ui.renderNow();
		assert.equal(component.focused, true);
		assert.match(component.render(40).map(strip).join("\n"), /example/);
		component.handleInput("\x1b[6~");
		assert.match(component.render(40).map(strip).join("\n"), /last/);
		component.handleInput("new");
		assert.doesNotMatch(component.render(40).map(strip).join("\n"), /example/);
		component.handleInput("\r");
		assert.equal(await pending, "new");
		assert.deepEqual(component.render(40), []);
		assert.equal(mode.editor.focused, true);
		assert.equal(mode.editor.getValue(), "preserved");
		const confirm = mode.showExtensionConfirm("标题", "内容\n".repeat(200) + "末尾");
		ui.renderNow();
		const view = mode.extensionSelector;
		for (let i = 0; i < 210; i++) view.handleInput("\x1b[6~");
		assert.match(view.render(40).map(strip).join("\n"), /末尾/);
		view.handleInput("\x1b[B");
		view.handleInput("\r");
		assert.equal(mode.extensionSelector, view, "unpainted focus cannot settle a confirmation");
		assert.match(view.render(40).map(strip).join("\n"), /› 否/);
		view.handleInput("\r");
		assert.equal(await confirm, false);
	} finally {
		mode.cancelExtensionDialogs();
		await ui.stop();
	}
});

test("MCP TUI uses snapshot rows, restores search and distinguishes refresh from reload", async () => {
	// @ts-expect-error JavaScript extension package.
	const { chooseMcpAction } = await import("../packages/mcp-bridge/src/manager.js");
	const terminal = new FakeTerminal(40, 8);
	const ui = new TuiAltScreen(terminal);
	const mode = Object.create(InteractiveMode.prototype);
	mode.ui = ui;
	mode.editor = new Input();
	mode.editorContainer = new Container();
	ui.addChild(mode.editorContainer);
	ui.start();
	const controller = new AbortController();
	const servers = Array.from({ length: 16 }, (_, i) => ({ id: "sv" + i, enabled: true, source: "global", transport: "stdio" }));
	const tools = new Map(Array.from({ length: 47 }, (_, i) => ["tool_" + i, { description: "说明 " + i + "\x1b[31m" }]));
	const state = { status: "cached", tools };
	const pending = chooseMcpAction({ servers }, { states: new Map([["sv15", state]]) }, undefined,
		{ mode: "tui", ui: { select: mode.showExtensionSelector.bind(mode) } }, controller.signal);
	async function screen(key = "") {
		if (key) mode.extensionSelector.handleInput(key);
		await new Promise<void>(resolve => setImmediate(resolve));
		ui.renderNow();
		const lines = mode.extensionSelector.render(40).map(strip);
		assert.ok(lines.length <= terminal.rows);
		return lines.join("\n");
	}
	try {
		const start = await screen();
		assert.doesNotMatch(start, /window 1|Reload configuration|Enlarge/);
		assert.match(start, /Tab 操作/);
		assert.match(await screen("\x1b[F"), /› sv15.*已缓存.*47 个工具/);
		state.status = "connected";
		assert.match(await screen("r"), /› sv15.*已连接/);
		assert.match(await screen("\r"), /浏览工具/);
		assert.match(await screen("\r"), /\/ 47/);
		assert.match(await screen("\x1b[200~tool_4\x1b[201~"), /› tool_4 /);
		assert.match(await screen("\x1b[B"), /› tool_40/);
		tools.clear();
		assert.match(await screen("\r"), /说明 40/);
		const restored = await screen("\x1b");
		assert.match(restored, /> tool_4/);
		assert.match(restored, /› tool_40/);
		assert.match(await screen("\x1b"), /浏览工具/);
		assert.match(await screen("\x1b"), /› sv15.*0 个工具/);
		assert.match(await screen("\x1b[A"), /› sv14/);
		assert.match(await screen("\t"), /重新加载配置/);
		assert.match(await screen("\x1b"), /› sv14/);
		assert.match(await screen("\r"), /MCP.*sv14/);
		assert.match(await screen("\x1b"), /› sv14/);
		await screen("\t");
		await screen("\x1b[B");
		mode.extensionSelector.handleInput("\r");
		assert.deepEqual(await pending, { action: "reload" });
		assert.equal(mode.extensionSelector, undefined);
	} finally {
		controller.abort();
		await pending;
		await ui.stop();
	}
});

test("selected background covers ellipsis, status, metadata and padding and ends at the next cell", async () => {
	const { Terminal } = createRequire(import.meta.url)("@xterm/headless");
	const term = new Terminal({ cols: 64, rows: 4, allowProposedApi: true });
	try {
		const line = panelRow("long label ".repeat(15), true, 46, "已连接", "47 个工具");
		assert.match(strip(line), /\.\.\..*已连接.*47/);
		await new Promise<void>(resolve => term.write(line + "x", resolve));
		const row = term.buffer.active.getLine(0);
		const first = row.getCell(0);
		assert.ok(!first.isBgDefault());
		for (let col = 0; col < 46; col++) assert.equal(row.getCell(col).getBgColor(), first.getBgColor(), "column " + col);
		assert.ok(row.getCell(46).isBgDefault());
	} finally { term.dispose(); }
});

test("narrow menu supports Shift+R, Kitty navigation, invalid tones and status-aware details", () => {
	const result: unknown[] = [];
	const menu = new MenuPanel("Title", ["label ending HIDDEN_END", "b", "refresh"],
		{ rows: [{ label: "label ending HIDDEN_END", status: "connected", meta: "47 tools", tone: "wrong" as never }],
			footer: [{ key: "r", index: 2, label: "刷新" }] }, new FakeTerminal(100, 18), v => result.push(v));
	menu.render(40);
	menu.handleInput("\x1b[C");
	assert.match(menu.render(40).map(strip).join(""), /HIDDEN_END/);
	menu.handleInput("\x1b[D");
	menu.handleInput("\x1b[106u");
	assert.match(menu.render(40).map(strip).join(""), /› b/);
	menu.handleInput("\x1b[107u");
	assert.match(menu.render(40).map(strip).join(""), /› label/);
	menu.handleInput("R");
	assert.deepEqual(result, ["refresh"]);
});

test("refresh re-reads published MCP state and searches beyond the one-line description preview", async () => {
	const bridge = "../packages/mcp-bridge/src/";
	const { chooseMcpAction } = await import(bridge + "manager.js");
	const { sanitizeText } = await import(bridge + "security.js");
	assert.ok(!sanitizeText("1234😀abc", 6).includes("\ud83d"));
	const config = { servers: [{ id: "demo", enabled: true }] };
	const runtime = { states: new Map([["demo", { status: "connected", tools: new Map([
		["first", { description: "unrelated" }], ["target", { description: "中文\n\t".repeat(60)+"ENDWORD" }],
	]) }]]) };
	let step = 0;
	await chooseMcpAction(null, null, null, { mode: "tui", ui: {
		select: async (title: string, options: string[], presentation: any) => {
			switch (++step) {
				case 1: return "刷新状态";
				case 2: assert.match(options[0]!, /connected; 2 tools/); return options[0];
				case 3: return "View tools";
				case 4: {
					const menu = new MenuPanel(title, options, presentation.menu, new FakeTerminal(80, 12), () => {});
					menu.render(80);
					menu.acceptPaste("endword");
					const frame = menu.render(80).map(strip).join("");
					assert.match(frame, /› target.*中文/);
					assert.doesNotMatch(frame, /\\n|\\t|unrelated/);
					menu.dispose(); return;
				}
				default: return;
			}
		},
	} }, new AbortController().signal, () => step ? { config, runtime } : {});
	assert.equal(step, 6);
});

test("rolling and filtered menu frames agree with uncached rendering and never expose inactive indices", () => {
	const terminal = { columns: 55, rows: 12 };
	const values = Array.from({length: 60}, (_, i) => "row-" + i);
	const results: unknown[] = [];
	const menu = new MenuPanel("Menu", values, {searchable: true}, terminal, value => results.push(value));
	menu.render(55);
	for (const key of [...Array(17).fill("\x1b[B"), ...Array(8).fill("\x1b[A"), "\x1b[6~", "\x1b[5~", "9", "\x7f", "x"]) {
		menu.handleInput(key);
		const actual = menu.render(55);
		menu.invalidate();
		assert.deepEqual(actual, menu.render(55));
	}
	menu.handleInput("\r");
	assert.deepEqual(results, []);
	menu.handleInput("\x7f"); menu.render(55); menu.handleInput("\r");
	assert.deepEqual(results, ["row-0"]);
	assert.equal((menu as any).indices.length, 0);
});

test("truncated selections keep color through descriptions and nested SGR resets", async () => {
	const { Terminal } = createRequire(import.meta.url)("@xterm/headless");
	const term = new Terminal({ cols: 90, rows: 5, allowProposedApi: true });
	const plain = (s: string) => s;
	const list = new SelectList([{ value: "long", label: "long".repeat(20), description: "description" }], 4, {
		selectedText: text => theme.fg("accent", text), description: plain, selectedPrefix: plain, noMatch: plain, scrollInfo: plain,
	});
	try {
		const row = list.render(80)[0]!;
		const index = strip(row).indexOf("description");
		assert.ok(index > 0);
		const nested = theme.bg("selectedBg", "A\x1b[mB\x1b[39;49mC\x1b[38;2;0;49;0mD");
		await new Promise<void>(resolve => term.write(row + "\r\n" + nested + "X", resolve));
		const top = term.buffer.active.getLine(0);
		assert.ok(!top.getCell(0).isFgDefault());
		assert.equal(top.getCell(index).getFgColor(), top.getCell(0).getFgColor());
		const second = term.buffer.active.getLine(1);
		for (let i = 0; i < 4; i++) assert.ok(!second.getCell(i).isBgDefault(), "cell " + i);
		assert.ok(second.getCell(4).isBgDefault());
	} finally { term.dispose(); }
});

test("empty action menus deduplicate shortcuts and narrow menus keep a readable description", () => {
	const terminal = new FakeTerminal(40, 12);
	const panel = new MenuPanel("Servers", ["refresh"], { footer: [
		{ key: "r", index: 0, label: "刷新" }, { key: "r", index: 0, label: "重复" },
	] }, terminal, () => {});
	const empty = strip(panel.render(40).join("\n"));
	assert.match(empty, /R 刷新/);
	assert.doesNotMatch(empty, /重复|Enter|无匹配/i);
	panel.dispose();
	const tools = new MenuPanel("Tools", ["a"], { searchable: true,
		rows: [{ label: "name", meta: "中文".repeat(24) }] }, terminal, () => {});
	assert.match(strip(tools.render(40).join("")), /name.*中文.*…/);
	tools.dispose();
});

test("session paths keep selection coverage and settings ellipses keep foreground", async () => {
	const { Terminal } = createRequire(import.meta.url)("@xterm/headless");
	const term = new Terminal({ cols: 90, rows: 5, allowProposedApi: true });
	const load = async () => [{ path: "dir/".repeat(24) + "log", id: "test", name: "long".repeat(18), cwd: ".",
		firstMessage: "test", created: new Date(1), modified: new Date(1), messageCount: 1, allMessagesText: "" }];
	const empty = () => {};
	const selector = new SessionSelectorComponent(load, load, empty, empty, empty, empty);
	const plain = (value: string) => value;
	const list = new SettingsList([{ id: "test", label: "long".repeat(20), currentValue: "ok" }], 5, {
		cursor: "› ", label: value => theme.fg("accent", value), value: plain, hint: plain, description: plain,
	}, empty, empty);
	try {
		await new Promise(resolve => setImmediate(resolve));
		(selector as any).sessionList.showPath = true;
		for (const width of [16, 40]) {
			const line = selector.render(width).find(s => strip(s).startsWith("› "))!;
			assert.equal(visibleWidth(line), width);
			const setting = list.render(width)[0]!;
			const dots = strip(setting).indexOf("...");
			assert.ok(dots > 2);
			await new Promise<void>(resolve => term.write("\x1b[H" + line + "x\r\n" + setting, resolve));
			const row = term.buffer.active.getLine(0);
			for (let i = 0; i < width; i++) assert.ok(!row.getCell(i).isBgDefault(), "column " + i);
			assert.ok(row.getCell(width).isBgDefault());
			assert.ok(!row.getCell(strip(line).indexOf("…")).isFgDefault());
			assert.ok(!term.buffer.active.getLine(1).getCell(dots).isFgDefault());
		}
	} finally {
		selector.dispose();
		term.dispose();
	}
});

test("selected background respects explicit RGB, palette indices and the last background in each SGR", async () => {
	const { Terminal } = createRequire(import.meta.url)("@xterm/headless");
	const term = new Terminal({ cols: 90, rows: 5, allowProposedApi: true });
	const bg = theme.getBgAnsi("selectedBg");
	const nested = "\x1b[48;2;0;100;200mA\x1b[48;5;49mB\x1b[0;44mC\x1b[49mD\x1b[48;5;0;49mE";
	try {
		await new Promise<void>(resolve => term.write(theme.bg("selectedBg", "X" + nested) + "Y", resolve));
		const row = term.buffer.active.getLine(0);
		assert.ok(row.getCell(1).isBgRGB());
		assert.equal(row.getCell(1).getBgColor(), 0x0064c8);
		assert.ok(row.getCell(2).isBgPalette());
		assert.equal(row.getCell(2).getBgColor(), 49);
		assert.equal(row.getCell(3).getBgColor(), 4);
		for (const column of [4, 5]) assert.equal(row.getCell(column).getBgColor(), row.getCell(0).getBgColor());
		assert.ok(row.getCell(6).isBgDefault());
		for (const text of [theme.fg("warning", "X"), "\x1b[38;2;0;49;0mX", "\x1b[58;5;49mX", "\x1b[48:2::0:49:0mX",
			"\x1b[0;48;2;0;49;0mX", "\x1b[49;101mX", "\x1b[0;48:5:49mX"]) {
			assert.equal(theme.bg("selectedBg", text), bg + text + "\x1b[49m");
		}
		for (const reset of ["\x1b[m", "\x1b[;1m", "\x1b[039;049m", "\x1b[43;0m", "\x1b[0;38;2;49;0;0m"]) {
			assert.equal(theme.bg("selectedBg", reset + "X"), bg + reset + bg + "X\x1b[49m");
		}
	} finally { term.dispose(); }
});
