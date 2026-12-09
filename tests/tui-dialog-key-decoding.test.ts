import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { getKeybindings, Input, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@super-pi/tui";
import { TreeSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/tree-selector.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

const kittyA = "\x1b[97:65;2u";
const xtermQuote = "\x1b[27;2;34~";
const shiftedBackspace = "\x1b[127;2u";
const shiftedDelete = "\x1b[3;2~";

test("dialog input accepts protocol text and both shifted deletion directions", () => {
	const input = new Input();
	input.setValue("ab", 1);
	input.handleInput(kittyA);
	input.handleInput(xtermQuote);
	assert.equal(input.getValue(), 'aA"b');
	input.handleInput(shiftedDelete);
	input.handleInput(shiftedBackspace);
	assert.equal(input.getValue(), "aA");
	input.handleInput("\x1b[27;2;127~");
	assert.equal(input.getValue(), "a");
});

test("reassigned deletion keys leave protocol controls out of the search field", t => {
	const previous = getKeybindings();
	const manager = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.editor.deleteCharBackward": "ctrl+h", "tui.editor.deleteCharForward": [] });
	setKeybindings(manager);
	t.after(() => setKeybindings(previous));
	const input = new Input();
	input.setValue("ab", 1);
	for (const key of [shiftedBackspace, shiftedDelete, "\x1b[27;2;127~", "\x1b[159u", "\x1b[57441u", "\x1b[27;5;65~"]) input.handleInput(key);
	assert.equal(input.getValue(), "ab");
	input.handleInput("\x1b[104;5u");
	assert.equal(input.getValue(), "b");
	manager.setUserBindings({});
	input.handleInput(shiftedDelete);
	assert.equal(input.getValue(), "");
});

test("tree search renders xterm and Kitty text and removes a complete final grapheme", () => {
	initTheme("dark", false);
	const tree = new TreeSelectorComponent([{ entry: { type: "message", id: "a", parentId: null,
		timestamp: new Date(0).toISOString(), message: { role: "user", content: "fixture", timestamp: 0 } }, children: [] }], "a", 40, () => {}, () => {});
	const query = () => stripVTControlCharacters(tree.render(80).find(line => line.includes("Type to search:"))!).trim();
	for (const key of [kittyA, xtermQuote, "🙂"]) tree.handleInput(key);
	assert.equal(query(), 'Type to search: A"🙂');
	tree.handleInput(shiftedBackspace);
	assert.equal(query(), 'Type to search: A"');
	tree.handleInput("\x1b[27;5;65~");
	assert.equal(query(), 'Type to search: A"');
});
