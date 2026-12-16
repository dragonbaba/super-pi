import assert from "node:assert/strict";
import test from "node:test";
import { Editor, type EditorTheme } from "../packages/tui/src/components/editor.ts";
import { Input } from "../packages/tui/src/components/input.ts";
import { UndoStack } from "../packages/tui/src/undo-stack.ts";
import type { TUI } from "../packages/tui/src/tui.ts";

function editor(): Editor {
	return new Editor({} as TUI, { borderColor: (value: string) => value } as EditorTheme);
}

function stackOf(owner: Editor | Input): UndoStack<unknown> {
	return (owner as unknown as { undoStack: UndoStack<unknown> }).undoStack;
}

test("Editor and Input keep the newest thousand word boundaries, then accept more edits", () => {
	for (const owner of [editor(), new Input()]) {
		for (let i = 0; i < 1100; i++) owner.handleInput(" ");
		assert.equal(stackOf(owner).length, 1000);
		for (let i = 0; i < 1001; i++) owner.handleInput("\x1f");
		const text = " ".repeat(100);
		assert.equal(owner instanceof Input ? owner.getValue() : owner.getText(), text);
		owner.handleInput("a");
		owner.handleInput("b");
		owner.handleInput("\x1f");
		assert.equal(owner instanceof Input ? owner.getValue() : owner.getText(), text);
	}
});

test("weighted eviction survives wraparound and pop, preserves one oversized edit and releases on clear", () => {
	const history = new UndoStack<number>();
	const mib = 1024 * 1024;
	for (let i = 0; i < 1100; i++) history.push(i, 1);
	assert.equal(history.pop(), 1099);
	history.push(1100, 9 * mib);
	history.push(1101, 9 * mib);
	assert.equal(history.length, 1);
	assert.equal(history.pop(), 1101);
	assert.equal(history.pop(), undefined);
	history.push(2000, 32 * mib);
	assert.equal(history.pop(), 2000);
	history.push(2001, 32 * mib);
	history.push(2002, 1);
	assert.equal(history.length, 1);
	assert.equal(history.pop(), 2002);
	history.push(2003, 12 * mib);
	history.clear();
	history.push(2004, 6 * mib);
	history.push(2005, 6 * mib);
	assert.equal(history.length, 2);
	assert.equal(history.pop(), 2005);
	assert.equal(history.pop(), 2004);
});

test("a failed clone leaves the old detached history intact even when the new weight would evict it", () => {
	const stack = new UndoStack<unknown>();
	const state = { lines: ["before"], pastes: new Map([[1, "paste"]]) };
	stack.push(state, 1024);
	state.lines[0] = "changed";
	state.pastes.clear();
	assert.throws(() => stack.push(() => {}, 32 * 1024 * 1024));
	assert.deepEqual(stack.pop(), { lines: ["before"], pastes: new Map([[1, "paste"]]) });
});

test("long input, multiline state and hidden paste text all count toward the undo budget", () => {
	const body = "中".repeat(128 * 1024);
	for (const route of ["input", "editor", "paste"]) {
		const owner = route === "input" ? new Input() : editor();
		if (owner instanceof Input) owner.setValue(body);
		else if (route === "paste") owner.acceptPaste(body);
		else owner.setText(body + "\nend");
		const before = owner instanceof Input ? owner.getValue() : owner.getExpandedText();
		for (let i = 0; i < 70; i++) owner.handleInput(" ");
		const steps = stackOf(owner).length;
		assert.ok(steps > 1 && steps < 64, String(steps));
		owner.handleInput("\x1f");
		assert.equal(owner instanceof Input ? owner.getValue() : owner.getExpandedText(), before + " ".repeat(69));
		if (owner instanceof Input) {
			owner.clear();
			owner.handleInput("\x1f");
			assert.equal(owner.getValue(), before + " ".repeat(69));
			owner.setValue("new");
		} else owner.handleInput("\r");
		assert.equal(stackOf(owner).length, 0);
	}
});
