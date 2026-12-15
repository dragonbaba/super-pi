import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters as strip } from "node:util";
import { Container, getKeybindings, Input, setKeybindings, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@super-pi/tui";
import { MenuPanel } from "../packages/coding-agent/src/modes/interactive/components/menu-panel.ts";
import { InteractiveMode } from "../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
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
