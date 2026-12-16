import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters as strip } from "node:util";
import { setKeybindings, visibleWidth } from "@super-pi/tui";
import { KeybindingsManager } from "../packages/coding-agent/src/core/keybindings.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { SessionSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/session-selector.ts";
import { TreeSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/tree-selector.ts";
import { UserMessageSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/user-message-selector.ts";

initTheme("dark", false);
const keybindings = new KeybindingsManager();
setKeybindings(keybindings);
function frame(view: any, width: number, rows: number) {
	view.terminal = { rows };
	const lines: string[] = view.render(width);
	assert.ok(lines.length <= rows - 3);
	assert.ok(lines.every(row => visibleWidth(row) <= width));
	return strip(lines.join("\n"));
}

test("fork bounds multiline previews, escapes terminal input and preserves the selected ID", () => {
	const data = Array.from({ length: 10000 }, (_, i) => ({ id: "" + i, text: "对话 " + i }));
	data[9999]!.text = "末尾\n\x1b[31m" + "x".repeat(1 << 20);
	let id;
	const picker = new UserMessageSelectorComponent(data, value => id = value, assert.fail);
	const list = picker.getMessageList();
	for (const [width, rows] of [[40, 8], [60, 16], [80, 24], [120, 40], [200, 40]]) {
		assert.match(frame(picker, width, rows), /› 末尾 \\u001b.*#10000/);
		list.handleInput("\x1b[B");
		assert.match(frame(picker, width, rows), /› 对话 0 .*#1/);
		list.handleInput("\x1b[A");
	}
	list.handleInput("\r");
	assert.equal(id, "9999");
});

test("tree selection, label editing and search remain visible through resize", () => {
	const nodes = Array.from({ length: 100 }, (_, i) => ({ entry: { type: "message", id: String(i), parentId: null,
		timestamp: new Date(0).toISOString(), message: { role: "user", content: "branch " + i } }, children: [] }));
	const picker = new TreeSelectorComponent(nodes as any, "99", 8, () => {}, assert.fail, undefined, "99");
	for (const [width, rows] of [[40, 8], [80, 24], [60, 16], [40, 8]]) {
		assert.match(frame(picker, width, rows), /› .*branch 99/);
	}
	(picker as any).showLabelInput("99", "edit");
	assert.match(frame(picker, 40, 8), /edit/);
	picker.handleInput("\x1b");
	for (const key of "branch 38") picker.handleInput(key);
	assert.match(frame(picker, 40, 8), /› .*branch 38/);
});

test("resume keeps confirmation visible, drops stale deletion on refresh and restores focus after rename", async () => {
	const items = Array.from({ length: 50 }, (_, i) => ({ path: "fixture-" + i + ".jsonl", id: "" + i, cwd: "",
		created: new Date(100 - i), modified: new Date(100 - i), messageCount: 1, firstMessage: "session-" + i }));
	const load = async () => items;
	const picker = new SessionSelectorComponent(load, load, () => {}, assert.fail, assert.fail, () => {},
		{ keybindings, renameSession: async () => {} });
	try {
		await setImmediate();
		assert.match(frame(picker, 40, 8), /› .*session-0/);
		picker.handleInput("\x1b[B");
		assert.match(frame(picker, 40, 8), /› .*session-1/);
		picker.handleInput("\x12");
		assert.match(frame(picker, 40, 8), /重命名/);
		picker.handleInput("\x1b");
		assert.match(frame(picker, 60, 16), /› .*session-1/);
		picker.handleInput("\x04");
		const prompt = frame(picker, 40, 8);
		assert.match(prompt, /删除此会话/);
		assert.match(prompt, /› .*session-1/);
		const list = picker.getSessionList() as any;
		list.setSessions(items.slice(3), false);
		assert.equal(list.confirmingDeletePath, null);
		assert.doesNotMatch(frame(picker, 40, 8), /删除此会话/);
	} finally { picker.dispose(); }
});

test("session search reuses only flat rows and leaves source sessions untouched", async () => {
	// Clearing search restores activity order. Keep ties stable even across a clock tick.
	const items = Array.from({length: 50}, (_, i) => ({ path: "session-" + i, id: "" + i, cwd: "",
		name: "pick-" + i, firstMessage: "", created: new Date(0), modified: new Date(0), messageCount: 1 }));
	const load = async () => items;
	const picker = new SessionSelectorComponent(load, load, () => {}, assert.fail, assert.fail, () => {}, { keybindings });
	try {
		await setImmediate();
		const list = picker.getSessionList() as any;
		list.handleInput("p");
		const node = list.filteredSessions[0];
		list.handleInput("i");
		assert.equal(list.filteredSessions[0], node);
		list.handleInput("9");
		assert.match(frame(picker, 80, 24), /pick-9/);
		assert.equal(items[0]!.name, "pick-0");
		for (let i = 0; i < 3; i++) list.handleInput("\x7f");
		assert.match(frame(picker, 80, 24), /pick-0/);
	} finally { picker.dispose(); }
});
