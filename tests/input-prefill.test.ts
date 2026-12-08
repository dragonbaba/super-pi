import assert from "node:assert/strict";
import test from "node:test";
import { Input } from "../packages/tui/src/components/input.ts";
import { handleSearchInput } from "../packages/tui-kit/src/components/rendering.ts";

test("typing and undo after a prefill use the new value and cursor", () => {
	const input = new Input();
	input.handleInput("old");
	input.setValue("son");
	input.handleInput("net");
	assert.equal(input.getValue(), "sonnet");
	input.handleInput("\x1f");
	assert.equal(input.getValue(), "son");
	input.handleInput("\x1f");
	assert.equal(input.getValue(), "son");
	input.setValue("abcd", 2);
	input.handleInput("X");
	assert.equal(input.getValue(), "abXcd");
});

test("clearing the current search can undo the clear independently of subsequent typing", () => {
	const input = new Input();
	input.setValue("old filter");
	input.clear();
	input.handleInput("new");
	input.handleInput("\x1f");
	assert.equal(input.getValue(), "");
	input.handleInput("\x1f");
	assert.equal(input.getValue(), "old filter");
});

test("a new field releases kill, undo and unfinished paste state", () => {
	const input = new Input();
	input.handleInput("previous");
	input.handleInput("\x15");
	input.handleInput("\x1b[200~stale");
	input.setValue("");
	input.handleInput("\x19");
	assert.equal(input.getValue(), "");
	input.handleInput("fresh");
	assert.equal(input.getValue(), "fresh");
	input.handleInput("\x1f");
	assert.equal(input.getValue(), "");
});

test("search paste sanitization preserves the insertion point and undo unit", () => {
	const input = new Input();
	input.setValue("abcd", 2);
	handleSearchInput(input, "\x1b[200~x\0y\x1b[201~");
	assert.equal(input.getValue(), "abx ycd");
	handleSearchInput(input, "!");
	assert.equal(input.getValue(), "abx y!cd");
	handleSearchInput(input, "\x1f");
	assert.equal(input.getValue(), "abx ycd");
	handleSearchInput(input, "\x1f");
	assert.equal(input.getValue(), "abcd");
});
