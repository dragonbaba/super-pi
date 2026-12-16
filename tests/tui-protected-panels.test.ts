import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters as strip } from "node:util";
import { getKeybindings, setKeybindings, TUI_KEYBINDINGS, KeybindingsManager, visibleWidth } from "@super-pi/tui";
import { ExtensionSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/extension-selector.ts";
import { TrustSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/trust-selector.ts";
import { InteractionPanel } from "../packages/coding-agent/src/modes/interactive/components/interaction-panel.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { FakeTerminal } from "./helpers/runtime-instrumentation.ts";

initTheme("dark", false);

function paste(panel: { handleInput(data: string): void }): void {
	for (const key of ["\x1b[20", "0~", "\x1b[B", "\r", "\x1b", "[20", "1~"]) panel.handleInput(key);
}

test("full selected labels, current dimensions and a rendered focus are required for decisions", () => {
	const terminal = new FakeTerminal(32, 8);
	const received: string[] = [];
	const labels = ["only once", "精确白名单 " + "a".repeat(110) + "END", "reject"];
	const panel = new ExtensionSelectorComponent("请求", labels, value => received.push(value), () => assert.fail(),
		{ tui: { terminal } as never, details: "example\n".repeat(1000) });
	panel.render(32);
	paste(panel);
	assert.match(panel.render(32).map(strip).join("\n"), /› only once/);
	panel.handleInput("j");
	panel.handleInput("\r");
	const short = panel.render(32);
	assert.match(short.map(strip).join("\n"), /放大窗口/);
	panel.handleInput("\r");
	terminal.rows = 16;
	const full = panel.render(32);
	assert.ok(full.length <= terminal.rows && full.every(row => visibleWidth(row) <= 32));
	assert.match(full.map(strip).join("\n"), /END/);
	terminal.columns = 26;
	panel.handleInput("\r");
	panel.render(26);
	terminal.rows = 15;
	panel.handleInput("\r");
	panel.render(26);
	panel.handleInput("\x1b[13;1:2u");
	assert.deepEqual(received, []);
	panel.handleInput("\r");
	panel.handleInput("\r");
	assert.deepEqual(received, [labels[1]]);
	panel.dispose();
	assert.deepEqual(panel.render(32), []);
});

test("unreadable options do not block a visible rejection or cancellation", () => {
	const terminal = new FakeTerminal(40, 9);
	const received: string[] = [];
	for (const cancel of [false, true]) {
		const panel = new ExtensionSelectorComponent("permission", ["x".repeat(1024 * 1024), "deny"],
			value => received.push(value), () => received.push("cancel"), { tui: { terminal } as never, details: "operation" });
		panel.render(40);
		panel.handleInput("\r");
		panel.handleInput("j");
		panel.handleInput("\r");
		assert.match(panel.render(40).map(strip).join("\n"), /› deny/);
		panel.handleInput(cancel ? "\x1b" : "\r");
		panel.dispose();
	}
	assert.deepEqual(received, ["deny", "cancel"]);
});

test("trust preserves the saved choice and ignores paste, repeats and pre-render Enter", () => {
	const terminal = new FakeTerminal(80, 18);
	const received: boolean[] = [];
	const cwd = process.cwd();
	const panel = new TrustSelectorComponent({ tui: { terminal } as never, cwd, savedDecision: { path: cwd, decision: false },
		projectTrusted: false, onSelect: value => received.push(value.trusted), onCancel: () => assert.fail() });
	panel.handleInput("\r");
	const lines = panel.render(80).map(strip).join("\n");
	assert.match(lines, /› ✓ Do not trust/);
	paste(panel);
	panel.handleInput("\x1b[13;1:2u");
	assert.deepEqual(received, []);
	panel.handleInput("\r");
	assert.deepEqual(received, [false]);
	panel.dispose();
});

test("questions separate choice paste from free text and guard a stale viewport", () => {
	const terminal = new FakeTerminal(48, 12);
	const answers: unknown[] = [];
	const panel = InteractionPanel.forQuestion({ title: "pick", options: ["first", "second"], index: 0, count: 1,
		selected: 0, text: "" }, terminal, result => answers.push(result));
	const frame = panel.render(48);
	assert.equal(visibleWidth(frame.find(line => strip(line).startsWith("› first"))!), 48);
	paste(panel);
	panel.handleInput("\x1b[B");
	panel.handleInput("\r");
	assert.match(panel.render(48).map(strip).join("\n"), /› second/);
	terminal.columns = 38;
	panel.handleInput("\r");
	assert.deepEqual(answers, []);
	panel.handleInput("\x1b[B");
	panel.render(38);
	for (const chunk of ["\x1b[20", "0~", "typed ", "\r", "answer", "\x1b[20", "1~"]) panel.handleInput(chunk);
	assert.deepEqual(answers, []);
	panel.render(38);
	panel.handleInput("\r");
	assert.deepEqual(answers, [{ back: false, selected: 2, text: "typed answer" }]);
	panel.dispose();
	assert.deepEqual(panel.render(38), []);
});

test("protected dialogs settle only once and five choices scroll in an eight-row terminal", () => {
	const events: string[] = [];
	const terminal = new FakeTerminal(40, 8);
	const panel = new ExtensionSelectorComponent("信任", ["Trust", "parent", "once", "deny", "no change"],
		v => events.push(v), () => events.push("cancel"), { tui: { terminal } as never, details: "project\nimpact", initialIndex: 4 });
	const frame = panel.render(40);
	assert.ok(frame.length <= 8);
	assert.match(frame.map(strip).join(""), /› no change/);
	panel.handleInput("\x1b");
	panel.handleInput("\r");
	panel.handleInput("\x1b");
	assert.deepEqual(events, ["cancel"]);
	const empty = new ExtensionSelectorComponent("test", ["\u200b"], v => events.push(v), assert.fail,
		{ tui: { terminal } as never, details: "test" });
	empty.render(40);
	empty.handleInput("\r");
	assert.deepEqual(events, ["cancel"]);
	empty.dispose();
});

test("question decisions require a fully visible, unchanged choice and settle once", () => {
	const terminal = new FakeTerminal(30, 6);
	const events: unknown[] = [];
	const panel = new InteractionPanel("Question?", ["x".repeat(200)+"END", "short"], terminal, result => events.push(result));
	for (const width of [3, 30]) {
		panel.render(width);
		panel.handleInput("\r");
	}
	panel.handleInput("\x1b[B");
	panel.render(30);
	panel.handleInput("\x1b[5~");
	panel.render(30);
	panel.handleInput("\x1b[6~");
	panel.handleInput("\r");
	assert.deepEqual(events, []);
	panel.render(30);
	panel.handleInput("\r");
	panel.handleInput("\r");
	assert.deepEqual(events, [1]);
});

test("custom input cannot submit without its question or immediately after paste", () => {
	const terminal = new FakeTerminal(40, 2);
	const events: unknown[] = [];
	const panel = InteractionPanel.forQuestion({ title: "draft", index: 0, count: 2, selected: 0, options: [], text: "a" },
		terminal, result => events.push(result));
	panel.render(40); panel.handleInput("\r");
	terminal.rows = 8;
	assert.match(panel.render(40).map(strip).join(""), /取消/);
	panel.acceptPaste("b"); panel.handleInput("\r");
	assert.deepEqual(events, []);
	panel.render(40); panel.handleInput("\r"); panel.handleInput("\r");
	assert.deepEqual(events, [{ back: false, selected: 0, text: "ab" }]);
});

test("question cache never arms choices outside the resized terminal", () => {
	const terminal = new FakeTerminal(40, 8);
	const events: unknown[] = [];
	const panel = new InteractionPanel("Question", ["only option"], terminal, result => events.push(result));
	panel.render(40);
	terminal.columns = 3;
	panel.render(40);
	panel.handleInput("\r");
	assert.deepEqual(events, []);
	terminal.columns = 40;
	panel.render(40);
	panel.handleInput("\r");
	assert.deepEqual(events, [0]);
});

test("blank graphemes cannot authorize choices even with spaces and invisible modifiers", () => {
	const terminal = new FakeTerminal(40, 10);
	for (const label of [" \u200b", "\u0301 ", " \u{E0001}", " \ufe0f", "\u2800", "\u2800 \u200b", "\ud800", "\uffff"]) {
		const panel = new ExtensionSelectorComponent("request", [label], () => assert.fail(label), () => {},
			{ tui: { terminal } as never, details: "operation" });
		const question = new InteractionPanel("request", [label], terminal, () => assert.fail(label));
		for (const owner of [panel, question]) {
			owner.render(40);
			owner.handleInput("\r");
			owner.dispose();
		}
	}
});

test("protected choices stay visible as a compact trust window grows", () => {
	const terminal = new FakeTerminal(40, 8);
	const label = "a".repeat(85);
	for (let rows = 8; rows <= 16; rows++) {
		terminal.rows = rows;
		let chosen: string | undefined;
		const panel = new ExtensionSelectorComponent("request", [label, "b", "c", "d", "e"], v => { chosen = v; }, () => {},
			{ tui: { terminal } as never, details: "operation\nscope" });
		const frame = panel.render(40);
		assert.ok(frame.length <= rows);
		panel.handleInput("\r");
		assert.equal(chosen, label, String(rows));
	}
});

test("custom text needs a visible question even on a page with preset choices", () => {
	const terminal = new FakeTerminal(40, 3);
	const answers: unknown[] = [];
	const panel = InteractionPanel.forQuestion({ title: "pick", options: ["first"], index: 0, count: 1,
		selected: 0, text: "answer" }, terminal, result => answers.push(result));
	panel.render(40);
	panel.handleInput("\x1b[B");
	panel.render(40);
	panel.handleInput("\r");
	assert.deepEqual(answers, []);
	terminal.rows = 12;
	assert.match(panel.render(40).map(strip).join(""), /pick/);
	panel.handleInput("\r");
	assert.deepEqual(answers, [{ back: false, selected: 1, text: "answer" }]);
});

test("an esc-only binding can cancel the first question", () => {
	const previous = getKeybindings();
	try {
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.cancel": ["esc"] }));
		const answers: unknown[] = [];
		const panel = InteractionPanel.forQuestion({ title: "first", options: [], selected: 0, text: "", index: 0, count: 2 },
			new FakeTerminal(60, 10), value => answers.push(value));
		assert.match(strip(panel.render(60).join("")), /取消/);
		panel.handleInput("\x1b");
		assert.deepEqual(answers, [undefined]);
	} finally { setKeybindings(previous); }
});

test("a long option list keeps a question visible beside the custom answer", () => {
	const answers: unknown[] = [];
	const options = Array.from({ length: 12 }, (_, i) => "option " + i);
	const panel = InteractionPanel.forQuestion({ title: "Review", options, selected: 11, text: "ready", index: 0, count: 1 },
		new FakeTerminal(40, 8), value => answers.push(value));
	panel.render(40);
	panel.handleInput("\x1b[B");
	const frame = panel.render(40).map(strip);
	assert.ok(frame.length <= 8);
	assert.match(frame.join("\n"), /Review[\s\S]*自定义回答/);
	panel.handleInput("\r");
	assert.deepEqual(answers, [{ back: false, selected: 12, text: "ready" }]);
});

test("custom answers pin the first readable question line, never blank padding or a page number", () => {
	const options = Array.from({ length: 12 }, (_, i) => "item " + i);
	for (const title of ["\n\n Review this?", "\u2800\n Review this?", "\n\u200b"]) {
		const answers: unknown[] = [];
		const panel = InteractionPanel.forQuestion({ title, options, selected: 11, text: "ok", index: 0, count: 2 },
			new FakeTerminal(40, 8), value => answers.push(value));
		panel.render(40);
		panel.handleInput("\x1b[B");
		const frame = panel.render(40);
		if (title.includes("Review")) assert.match(strip(frame[0]!), /Review this/);
		panel.handleInput("\r");
		assert.equal(answers.length, title.includes("Review") ? 1 : 0);
		panel.dispose();
	}
});

test("menu details use the same 96-column content limit as their parent menu", () => {
	const terminal = new FakeTerminal(160, 20);
	const panel = new InteractionPanel("text ".repeat(45), ["done"], terminal, () => {}, true);
	const rows = panel.render(160);
	assert.ok(rows.slice(1).every(row => visibleWidth(row) <= 96));
	assert.ok(rows.slice(1).some(row => visibleWidth(row) > 85));
	panel.dispose();
});
