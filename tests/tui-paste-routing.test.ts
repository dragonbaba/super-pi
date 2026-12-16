import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import {
	Container, CURSOR_MARKER, DialogPages, detailWindowBoundary, getCellDimensions, getKeybindings, Input, KeybindingsManager,
	MAX_PASTE_UNITS, PasteBuffer, ProcessTerminal, setCellDimensions, setKeybindings, StdinBuffer, TUI_KEYBINDINGS, TuiAltScreen, type Component,
} from "@super-pi/tui";
import { ExtensionSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/extension-selector.ts";
import { ExtensionInputComponent } from "../packages/coding-agent/src/modes/interactive/components/extension-input.ts";
import { MenuPanel } from "../packages/coding-agent/src/modes/interactive/components/menu-panel.ts";
import { BoundedMemorySelector } from "../packages/coding-agent/src/modes/interactive/components/bounded-selector.ts";
import { InteractionPanel } from "../packages/coding-agent/src/modes/interactive/components/interaction-panel.ts";
import { initTheme, theme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme("dark", false);
const start = "\x1b[200~", end = "\x1b[201~";
const ignore = () => {};

test("paste bounds include all split markers, abort discards tails and explicit recovery works", () => {
	const buffer = new StdinBuffer();
	const events: string[] = [];
	buffer.on("paste", text => events.push("paste " + text.length));
	buffer.on("data", text => events.push(text));
	buffer.on("pasteIssue", reason => events.push(reason));
	for (const ch of start) buffer.process(ch);
	buffer.process("a".repeat(MAX_PASTE_UNITS));
	for (const ch of end) buffer.process(ch);
	buffer.process(start + "x".repeat(MAX_PASTE_UNITS));
	buffer.process("x");
	buffer.process("y\r" + end);
	buffer.process(start + "abort");
	buffer.process("\x03");
	buffer.process("y\r");
	buffer.process("\x03");
	buffer.process("z");
	buffer.process(start + "ok" + end);
	assert.deepEqual(events, ["paste " + MAX_PASTE_UNITS, "overflow", "cancel", "cancel", "z", "paste 2"]);
	buffer.destroy();
});

test("late start marker after an Escape timeout cannot send decisions to a new focus", async () => {
	const buffer = new StdinBuffer({ escapeTimeout: 1 });
	const events: string[] = [];
	buffer.on("data", key => events.push(key));
	buffer.on("paste", text => events.push(text));
	buffer.process("\x1b");
	await new Promise(resolve => setTimeout(resolve, 20));
	buffer.process("[20");
	buffer.process("0~yes\r" + end);
	buffer.process("z");
	assert.deepEqual(events, ["\x1b", "z"]);
	buffer.destroy();
});

test("legacy inputs preserve CSI fragments and never submit trailing paste controls", () => {
	const input = new Input();
	input.onSubmit = () => assert.fail();
	for (const chunk of ["a\x1b", "[200~foo\x1b", "[201~bar\x1b[200~baz", end + "\r"]) input.handleInput(chunk);
	assert.equal(input.getValue(), "afoobarbaz");
	input.handleInput("\x1b[");
	input.handleInput("D");
	input.handleInput("x");
	assert.equal(input.getValue(), "afoobarbaxz");
	const panel = new ExtensionInputComponent("prompt", "", () => assert.fail(), ignore);
	for (const chunk of [start + "line1", "\n", "line2" + end + "\r"]) panel.handleInput(chunk);
	assert.match(panel.render(40).join(""), /line1line2/);
	panel.dispose();
});

test("legacy searchable and action menus ignore pasted decisions, including split start and end", () => {
	for (const searchable of [true, false]) {
		const choices: string[] = [];
		const panel = new MenuPanel("actions", ["one", "two"], { searchable }, { columns: 50, rows: 12 } as never,
			value => { if (value) choices.push(value); });
		panel.render(50);
		for (const chunk of ["a\x1b", "[200~", "\x1b[B", "\r", "\x1b", "[201~"]) panel.handleInput(chunk);
		assert.deepEqual(choices, []);
		panel.dispose();
	}
});

test("ProcessTerminal and default Alt screen deliver pages once and pin paste to the original focus", async () => {
	const input = new PassThrough();
	const sink = Object.assign(new Writable({ write(_d, _e, done) { done(); } }), { rows: 12, columns: 60 });
	const terminal = new ProcessTerminal(sink as never, { input, resizeSource: sink } as never);
	const ui = new TuiAltScreen(terminal);
	const decisions: string[] = [];
	const panel = new ExtensionSelectorComponent("title", ["yes", "no"], value => decisions.push(value), ignore,
		{ details: "first\n" + "next\n".repeat(48), tui: ui });
	const field = new Input();
	ui.start();
	try {
		const overlay = ui.showOverlay(panel, { anchor: "bottom-left", width: "100%" });
		ui.renderNow();
		assert.match(panel.render(60).join(""), /first/);
		input.write("\x1b[6~");
		assert.doesNotMatch(panel.render(60).join(""), /first/);
		input.write("\x1b[5~");
		assert.match(panel.render(60).join(""), /first/);
		input.write("foo\rbar");
		input.write(start + "a" + end + "\r" + end);
		assert.deepEqual(decisions, []);
		input.write(start + "stale");
		overlay.hide();
		ui.setFocus(field);
		input.write(end);
		assert.equal(field.getValue(), "");
		input.write(start + "fresh" + end);
		assert.equal(field.getValue(), "fresh");
		const intercepted: string[] = [];
		const remove = ui.addInputListener(data => {
			intercepted.push(data);
			if (data.includes("blocked")) return { consume: true };
			if (data.includes("redirect")) ui.setFocus(new Input());
			return { data: data.replace("original", "transformed") };
		});
		input.write(start + "blocked" + end);
		input.write(start + "orig");
		input.write("inal" + end);
		input.write(start + "redirect" + end);
		remove();
		assert.deepEqual(intercepted, [start + "blocked" + end, start + "original" + end, start + "redirect" + end]);
		assert.equal(field.getValue(), "freshtransformed");
		const legacy: string[] = [];
		ui.setFocus({ render: () => [], invalidate: ignore, handleInput: key => legacy.push(key) } as Component);
		input.write(start + "legacy" + end);
		assert.deepEqual(legacy, [start + "legacy" + end]);
	} finally {
		await ui.stop({ preserveScreen: true });
		terminal.dispose();
	}
	assert.equal(input.listenerCount("data"), 0);
});

test("legacy and terminal pastes quarantine decisions until the terminator or a second cancel press", () => {
	for (const key of ["\x03", "\x1b[99;5u", "\x1b[99;5:1u", "\x1b[27;5;99~"]) {
		const paste = new PasteBuffer();
		const received: string[] = [];
		const target = { acceptPaste(text: string) { received.push(text); } };
		for (const chunk of [start + "text", ...key, "y", "\r", end, start + "next" + end]) {
			assert.equal(paste.key(chunk, target), "");
		}
		assert.deepEqual(received, ["next"]);
		for (const chunk of [start, key, "\x1b[99;5:2u", "\x1b[99;5:3u", "y", "\r", ...key]) {
			assert.equal(paste.key(chunk, target), "");
		}
		assert.equal(paste.key("z", target), "z");

		const buffer = new StdinBuffer();
		const events: string[] = [];
		buffer.on("data", text => events.push(text));
		buffer.on("pasteIssue", reason => events.push(reason));
		buffer.process(start + "x".repeat(MAX_PASTE_UNITS + 1));
		for (const ch of key) buffer.process(ch);
		buffer.process("z");
		assert.deepEqual(events, ["overflow", "cancel", "z"]);
		buffer.destroy();
	}
});

test("a coalesced Kitty cancel press recovers even with repeat and release events but never with decision text", () => {
	const down = "\x1b[99;5:1u", held = "\x1b[99;5:2u", up = "\x1b[99;5:3u";
	for (const press of [down + up, up + down, down + held + up]) {
		const buffer = new StdinBuffer();
		const events: string[] = [];
		buffer.on("data", key => events.push(key));
		buffer.on("pasteIssue", reason => events.push(reason));
		buffer.process(start + "x".repeat(MAX_PASTE_UNITS + 1));
		buffer.process(press + "y");
		buffer.process("\r");
		buffer.process(held + up);
		buffer.process("y");
		buffer.process(press);
		buffer.process("z");
		assert.deepEqual(events, ["overflow", "cancel", "cancel", "z"]);
		buffer.destroy();
	}
});

test("recovery keeps partial key reports and paste markers across every read boundary", () => {
	const down = "\x1b[99;5:1u", up = "\x1b[99;5:3u";
	for (const marker of [up, start, end]) {
		for (let split = 1; split < marker.length; split++) {
			const buffer = new StdinBuffer();
			const legacy = new PasteBuffer();
			const events: string[] = [];
			const target = { acceptPaste: () => assert.fail() };
			buffer.on("data", key => events.push(key));
			buffer.on("paste", () => assert.fail());
			buffer.on("pasteIssue", reason => events.push(reason));
			const chunks = [start + "text", "\x03", down + marker.slice(0, split), ...marker.slice(split)];
			if (marker === start) chunks.push("y", "\r", end);
			for (const chunk of chunks) {
				buffer.process(chunk);
				assert.equal(legacy.key(chunk, target), "");
			}
			buffer.process("z");
			assert.equal(legacy.key("z", target), "z");
			assert.deepEqual(events, ["cancel", "cancel", "z"]);
			buffer.destroy();
		}
	}
});

test("title paging survives invalidation and a small placeholder preserves IME focus", () => {
	const answers: string[] = [];
	const field = new ExtensionInputComponent("first\n" + "line\n".repeat(50), "example", value => answers.push(value), ignore);
	field.focused = true;
	field.render(40); field.handleInput("\x1b[6~");
	const next = field.render(40);
	assert.ok(!next.join("").includes("first"));
	field.invalidate(); assert.deepEqual(field.render(40), next);
	for (const width of [1,2,3,4,5,8]) assert.ok(field.render(width).join("").includes(CURSOR_MARKER));
	field.handleInput("\r"); field.handleInput("\r");
	assert.deepEqual(answers, [""]);
});

test("page boundaries preserve clusters and repeated moves cannot skip the last frame", () => {
	for (const cluster of ["e\u0301","👨‍👩‍👧","👍🏽"]) {
		for (let j = 1; j < cluster.length; j++) {
			const prefix = "a".repeat(4095 - j);
			assert.equal(detailWindowBoundary(prefix + cluster + "END", 1), prefix.length);
		}
	}
	const pages = new DialogPages();
	pages.reset("first\nsecond\n" + "x".repeat(4081) + "Z" + "after");
	pages.layout(4096, 2);
	pages.move(true); pages.move(true);
	pages.layout(4096,2);
	assert.equal(pages.lines.at(-1)?.at(-1), "Z");
});

test("page cuts retain flag pairing across long odd and even regional-indicator prefixes", () => {
	const segmenter = new Intl.Segmenter();
	for (const prefix of ["", "a", "ab", "abc"]) {
		const text = prefix + "🇦".repeat(9500);
		const segments = segmenter.segment(text);
		for (let page = 1; page <= 4; page++) {
			assert.equal(detailWindowBoundary(text, page), segments.containing(4095 * page)?.index);
		}
	}
});

test("a delivered Escape cannot steal later text or synthesize a cursor key", async () => {
	const buffer = new StdinBuffer({ escapeTimeout: 1, timeout: 40 });
	const input = new Input();
	buffer.on("data", key => input.handleInput(key));
	try {
		for (const value of ["[foo]", "[A", "[200~"]) {
			buffer.process("\x1b");
			await new Promise(resolve => setTimeout(resolve, value === "[200~" ? 80 : 20));
			for (const char of value) buffer.process(char);
		}
		buffer.process("z");
		assert.equal(input.getValue(), "[foo][A[200~z");
	} finally { buffer.destroy(); }
});

test("legacy Escape is a complete key and never the start of a second event", () => {
	const input = new Input();
	for (const key of ["\x1b", "[foo]", "\x1b", "[", "A"]) input.handleInput(key);
	assert.equal(input.getValue(), "[foo][A");
});

test("guarded terminal input accepts one Kitty press with releases and isolates compound decisions", async () => {
	const input = new PassThrough();
	const sink = Object.assign(new Writable({ write(_d, _e, done) { done(); } }), { rows: 12, columns: 60 });
	const terminal = new ProcessTerminal(sink as never, { input, resizeSource: sink } as never);
	const ui = new TuiAltScreen(terminal);
	ui.start();
	try {
		for (const press of ["\x1b[13u", "\x1b[13;1:1u", "\r"]) {
			const choices: string[] = [];
			const panel = new ExtensionSelectorComponent("title", ["allow", "deny"], value => choices.push(value),
				ignore, { details: "scope", tui: ui });
			const overlay = ui.showOverlay(panel, { anchor: "bottom-left", width: "100%" });
			await new Promise(resolve => setImmediate(resolve));
			ui.renderNow();
			for (const key of ["foo\x1b[57414u", "foo\x1b[13:1u", "foo\r", "\r\r", "\x1b[13;1:2u\x1b[13;1:3u"]) input.write(key);
			for (const key of ["\x1b[13:1u", "\x1b[57414u", "\x1b[13u"]) {
				for (let split = 1; split < key.length; split++) {
					input.write("foo" + key.slice(0, split));
					for (const char of key.slice(split)) input.write(char);
				}
			}
			assert.deepEqual(choices, []);
			input.write(press + "\x1b[13;1:3u");
			assert.deepEqual(choices, ["allow"], JSON.stringify(press));
			overlay.hide();
		}
		const keys: string[] = [], text: string[] = [];
		const overlay = ui.showOverlay({ guardPasteKeys: true, render: () => ["test"], invalidate: ignore,
			handleInput: key => keys.push(key), acceptPaste: value => text.push(value) });
		ui.renderNow();
		input.write("hello y");
		input.write("\x1b[97u\x1b[97;1:3u\x1b[98u\x1b[98;1:3u");
		input.write("\x1b[9u\x1b[9;1:");
		input.write("3u\x1b[9u\x1b[9;1:3u");
		input.write("\x1b[9u\x1b[9;1:");
		input.write("3u\x1b[9");
		input.write("u");
		input.write("\x1b[6~");
		assert.deepEqual(keys, ["\x1b[9u", "\x1b[9u", "\x1b[9u", "\x1b[9u", "\x1b[6~"]);
		assert.equal(text.join(""), "hello yab");
		overlay.hide();
	} finally {
		await ui.stop({ preserveScreen: true });
		terminal.dispose();
	}
});

test("fast bracket literals are released after the grace window and clear cancels pending text", async () => {
	const buffer = new StdinBuffer({ escapeTimeout: 1, timeout: 40 });
	const input = new Input();
	buffer.on("data", key => input.handleInput(key));
	try {
		buffer.process("\x1b");
		await new Promise(resolve => setTimeout(resolve, 15));
		buffer.process("[200~z");
		await new Promise(resolve => setTimeout(resolve, 65));
		buffer.process("a");
		assert.equal(input.getValue(), "[200~za");
		buffer.process("\x1b");
		await new Promise(resolve => setTimeout(resolve, 15));
		buffer.process("[20");
		buffer.clear();
		buffer.process("b");
		await new Promise(resolve => setTimeout(resolve, 65));
		assert.equal(input.getValue(), "[200~zab");
		input.onSubmit = () => assert.fail("ambiguous enter");
		buffer.process("\x1b");
		await new Promise(resolve => setTimeout(resolve, 15));
		buffer.process("[200~\r");
		await new Promise(resolve => setTimeout(resolve, 65));
		// Unlike "[200~z", the control-bearing candidate is quarantined
		// through its terminator, even after the grace deadline.
		buffer.process("discard\r");
		assert.equal(input.getValue(), "[200~zab");
		buffer.process(end);
		buffer.process("c");
		assert.equal(input.getValue(), "[200~zabc");
	} finally { buffer.destroy(); }
});

async function withTerminal(run: (input: PassThrough, ui: TuiAltScreen) => void | Promise<void>) {
	const input = new PassThrough();
	const sink = Object.assign(new Writable({ write(_d, _e, done) { done(); } }), { rows: 14, columns: 60 });
	const terminal = new ProcessTerminal(sink as never, { input, resizeSource: sink } as never);
	const ui = new TuiAltScreen(terminal);
	ui.start();
	try {
		await run(input, ui);
	} finally {
		await ui.stop({ preserveScreen: true });
		terminal.dispose();
	}
	assert.equal(input.listenerCount("data"), 0);
}

test("a release finishing a mixed read cannot authorize the next press in the same chunk", () => withTerminal(async (input, ui) => {
	const choices: string[] = [];
	const panel = new ExtensionSelectorComponent("title", ["allow", "deny"], value => choices.push(value),
		ignore, { details: "scope", tui: ui });
	ui.showOverlay(panel, { anchor: "bottom-left", width: "100%" });
	await new Promise(resolve => setImmediate(resolve));
	ui.renderNow();
	const release = "\x1b[13;1:3u";
	for (let split = 1; split < release.length; split++) {
		input.write("foo" + release.slice(0, split));
		input.write(release.slice(split) + "\r");
		assert.deepEqual(choices, [], "split " + split);
	}
	input.write(release + "x\x1b[13;1:");
	input.write("3u\r");
	input.write("x\x1b[13;1:");
	input.write("3u" + release + "\x1b[13u");
	assert.deepEqual(choices, []);
	input.write("\r");
	assert.deepEqual(choices, ["allow"]);
}));

test("coalesced backspace and delete remain edits in a guarded field", () => withTerminal((input, ui) => {
	const values: string[] = [];
	const panel = new ExtensionInputComponent("title", "", value => values.push(value), ignore);
	ui.showOverlay(panel);
	ui.renderNow();
	input.write("abcdef");
	input.write("\x7f\x7f");
	input.write("\x1b[D\x1b[D");
	input.write("\x1b[3~\x1b[3~");
	input.write("\r");
	assert.deepEqual(values, ["ab"]);
}));

test("a suppressed Windows echo must not consume the following text batch", () => withTerminal((input, ui) => {
	const values: string[] = [];
	const panel = new ExtensionInputComponent("title", "", value => values.push(value), ignore);
	ui.showOverlay(panel);
	ui.renderNow();
	input.write("\x1b[97u");
	input.write("abc");
	input.write("\r");
	assert.deepEqual(values, ["abc"]);
}));

test("coalesced SS3, Kitty repeat and page navigation reach guarded menus", () => withTerminal((input, ui) => {
	const choices = Array.from({ length: 80 }, (_, i) => "row " + i);
	const menu = new MenuPanel("title", choices, {}, ui.terminal, () => assert.fail());
	ui.showOverlay(menu, { width: "100%" });
	ui.renderNow();
	const frame = () => menu.render(60).join("");
	input.write("\x1bOB\x1bOB");
	assert.match(frame(), /› row 2\b/);
	input.write("\x1b[1;1:2B\x1b[1;1:2B");
	assert.match(frame(), /› row 4\b/);
	input.write("\x1b[6~\x1b[6~");
	const paged = frame();
	input.write("\x1b[5~");
	assert.notEqual(frame(), paged);
	assert.doesNotMatch(frame(), /› row 4\b/);
	input.write("\x1b[5~");
	assert.match(frame(), /› row 4\b/);
}));

test("memory selection distinguishes repeated motion from a real paste and a mixed decision", () => withTerminal((input, ui) => {
	const items = ["one", "two", "three"].map(label => ({ label, value: label }));
	const panel = new BoundedMemorySelector("memory", items, theme, getKeybindings(), () => assert.fail(), () => 13);
	ui.showOverlay(panel, { width: "100%" });
	ui.renderNow();
	input.write("jj");
	assert.match(panel.render(60).join(""), /› three/);
	input.write(start + "kk" + end);
	assert.match(panel.render(60).join(""), /› one/);
	input.write("jj\r");
	assert.match(panel.render(60).join(""), /› one/);
	input.write("\x1b[106u\x1b[106u");
	assert.match(panel.render(60).join(""), /› three/);
}));

test("an Escape lookahead mismatch preserves the earlier literal and the next edit or submit", () => withTerminal(async (input, ui) => {
	const values: unknown[] = [];
	const panel = InteractionPanel.forQuestion({ title: "first", options: [], selected: 0, text: "a", index: 0, count: 2 },
		ui.terminal, value => values.push(value));
	ui.showOverlay(panel);
	ui.renderNow();
	const delivered: string[] = [];
	ui.addInputListener(key => { delivered.push(key); return undefined; });
	for (const next of ["\x7f", "\r"]) {
		input.write("\x1b");
		await new Promise(resolve => setTimeout(resolve, 22));
		input.write("[");
		input.write(next);
		ui.renderNow();
	}
	assert.deepEqual(delivered, ["\x1b", "[", "\x7f", "\x1b", "[", "\r"]);
	// Enter reached the panel, but the held literal just changed the answer.
	// Only a subsequent Enter after paint may commit it.
	assert.deepEqual(values, []);
	input.write("\r");
	assert.deepEqual(values, [{ back: false, text: "a[", selected: 0 }]);
}));

test("a late paste with control bytes stays quarantined through slow chunks", () => withTerminal(async (input, ui) => {
	const answers: unknown[] = [];
	const panel = InteractionPanel.forQuestion({ title: "first", options: [], selected: 0, text: "a", index: 0, count: 2 },
		ui.terminal, value => answers.push(value));
	ui.showOverlay(panel);
	ui.renderNow();
	input.write("\x1b");
	await new Promise(resolve => setTimeout(resolve, 22));
	input.write("[200~hello\r");
	await new Promise(resolve => setTimeout(resolve, 80));
	input.write("\r");
	input.write(end);
	assert.deepEqual(answers, []);
	ui.renderNow();
	input.write("\r");
	assert.deepEqual(answers, [{ back: false, text: "a", selected: 0 }]);
}));

test("a focused descendant of a visible overlay owns its page keys", () => withTerminal((input, ui) => {
	const keys: string[] = [];
	const child = { render: () => ["child"], invalidate: ignore, handleInput: (key: string) => keys.push(key) };
	const root = new Container();
	root.addChild(child);
	const handle = ui.showOverlay(root);
	ui.setFocus(child);
	ui.renderNow();
	assert.ok(handle.isFocused());
	input.write("\x1b[6~");
	assert.deepEqual(keys, ["\x1b[6~"]);
	handle.hide();
	assert.notEqual(ui.getFocusedComponent(), child);
	input.write("\x1b[6~");
	assert.deepEqual(keys, ["\x1b[6~"]);
}));

test("a real Delete batch cannot submit checked memory items", () => withTerminal(async (input, ui) => {
	const results: unknown[] = [];
	const panel = new BoundedMemorySelector("memory", [{ label: "one", value: "id", checked: true }],
		theme, getKeybindings(), undefined, () => 13);
	panel.enableMultiSelect(values => results.push(values), () => true);
	ui.showOverlay(panel, { width: "100%" });
	await new Promise(resolve => setTimeout(resolve, 270));
	ui.renderNow();
	input.write("\x1b[3~\x1b[3~");
	assert.deepEqual(results, []);
	input.write("\x1b[3~");
	assert.deepEqual(results, [["id"]]);
}));

test("a batch cannot act as a remapped or listener-rewritten confirmation", () => withTerminal((input, ui) => {
	const original = getKeybindings();
	const choices: string[] = [];
	try {
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": ["backspace", "enter"] }));
		const field = new ExtensionInputComponent("title", "", value => choices.push(value), ignore);
		ui.showOverlay(field);
		ui.renderNow();
		input.write("\x7f\x7f");
		const remove = ui.addInputListener(() => ({ data: "\r" }));
		input.write("\x1b[B\x1b[B");
		remove();
		assert.deepEqual(choices, []);
		input.write("\x7f");
		assert.deepEqual(choices, [""]);
	} finally {
		setKeybindings(original);
	}
}));

test("printable j/k batches remain searchable and repeated edits restore the menu", () => withTerminal((input, ui) => {
	const menu = new MenuPanel("title", ["other", "jj"], { searchable: true }, ui.terminal, () => assert.fail());
	ui.showOverlay(menu, { width: "100%" });
	ui.renderNow();
	input.write("jj");
	assert.match(menu.render(60).join(""), /› jj/);
	input.write("\x7f\x7f");
	assert.match(menu.render(60).join(""), /› other/);
}));

test("a fragmented Kitty letter stays editable without replaying mixed decision bytes", () => withTerminal((input, ui) => {
	const values: string[] = [];
	const panel = new ExtensionInputComponent("title", "", value => values.push(value), ignore);
	ui.showOverlay(panel);
	ui.renderNow();
	const letter = "\x1b[99u";
	for (let split = 1; split < letter.length; split++) {
		input.write("\x1b[97u\x1b[98u" + letter.slice(0, split));
		for (const ch of letter.slice(split)) input.write(ch);
	}
	input.write("\x1b[100u\x1b[13;");
	input.write("1:3u\x1b[13");
	input.write("u");
	assert.deepEqual(values, []);
	input.write("\r");
	assert.deepEqual(values, ["abc".repeat(letter.length - 1) + "d"]);
}));

test("split navigation and edits stay usable while fragmented decisions stay guarded", () => withTerminal((input, ui) => {
	const choices: string[] = [];
	const menu = new MenuPanel("title", ["one", "two", "three"], { searchable: true }, ui.terminal,
		value => { if (value) choices.push(value); });
	ui.showOverlay(menu, { width: "100%" });
	ui.renderNow();
	input.write("on\x1b[");
	input.write("3~");
	input.write("\x7f\x1b[");
	input.write("127u");
	ui.renderNow();
	input.write("\x1b[B\x1b[");
	input.write("B");
	assert.match(menu.render(60).join(""), /› three/);
	input.write("\x1b[A\x1b[");
	assert.match(menu.render(60).join(""), /› two/);
	input.write("13u");
	assert.deepEqual(choices, []);
	assert.match(menu.render(60).join(""), /› two/);
	input.write("\r");
	assert.deepEqual(choices, ["two"]);
}));

test("guarded panels consume terminal reports even beside a fragmented decision", () => withTerminal(async (input, ui) => {
	const choices: string[] = [];
	const panel = new ExtensionSelectorComponent("title", ["allow", "deny"], value => choices.push(value),
		ignore, { details: "scope", tui: ui });
	ui.showOverlay(panel, { width: "100%" });
	ui.renderNow();
	const former = { ...getCellDimensions() };
	const schemes: string[] = [];
	const remove = ui.onTerminalColorSchemeChange(value => schemes.push(value));
	try {
		const pending = ui.queryTerminalBackgroundColor({ timeoutMs: 500 });
		input.write("\x1b]11;rgb:11/22/33\x07\x1b[6;20;10t");
		assert.deepEqual(await pending, { r: 17, g: 34, b: 51 });
		assert.deepEqual(getCellDimensions(), { widthPx: 10, heightPx: 20 });
		ui.renderNow();
		input.write("foo\x1b[13;1:");
		input.write("3u\x1b[?997;2n\x1b[6;24;12t\r");
		assert.deepEqual(schemes, ["light"]);
		assert.deepEqual(getCellDimensions(), { widthPx: 12, heightPx: 24 });
		assert.deepEqual(choices, []);
		ui.renderNow();
		panel.render(60);
		input.write("\r");
		assert.deepEqual(choices, ["allow"]);
	} finally {
		remove();
		setCellDimensions(former);
	}
}));

test("terminal reports interleaved with search text or navigation preserve both", () => withTerminal((input, ui) => {
	const answers: string[] = [];
	const panel = new ExtensionInputComponent("title", "", value => answers.push(value), ignore);
	ui.showOverlay(panel);
	ui.renderNow();
	const schemes: string[] = [];
	const remove = ui.onTerminalColorSchemeChange(value => schemes.push(value));
	try {
		input.write("\x1b[?997;1nab");
		input.write("c\x1b[?997;2nd");
		input.write("\x1b[D\x1b[?997;1n\x1b[D");
		input.write("!");
		input.write("\r");
		assert.deepEqual(answers, ["ab!cd"]);
		assert.deepEqual(schemes, ["dark", "light", "dark"]);
	} finally { remove(); }
}));

test("guarded fields preserve the order of text runs and edits but reject batches with decisions", () => withTerminal((input, ui) => {
	for (const [keys, expected] of [
		["ab\x7f", "a"],
		["ab\x1b[D", "a!b"],
		["ab\x1b[Dcd\x1b[3~e", "acde"],
		["\x1b[97u\x1b[98u\x7f\x1b[99u", "ac"],
		["\x1b[97ua\x1b[98ub\x1b[D\x1b[99uc", "acb"],
		["a\x7f\x1b[?997;1n中文", "中文"],
		["abc\x7f\r", ""],
		["a\x1b[D\x1b[57414u", ""],
		["a\x1b[D\x1b[9u", ""],
	] as const) {
		const answers: string[] = [];
		const panel = new ExtensionInputComponent("title", "", value => answers.push(value), () => assert.fail());
		const overlay = ui.showOverlay(panel);
		panel.render(60);
		input.write(keys);
		if (expected === "a!b") input.write("!");
		assert.deepEqual(answers, []);
		input.write("\r");
		assert.deepEqual(answers, [expected], JSON.stringify(keys));
		overlay.hide();
	}
}));

test("ordinary extension menus forward coalesced vi movement without interpreting a paste as keys", () => withTerminal((input, ui) => {
	const choices: string[] = [];
	const panel = new ExtensionSelectorComponent("method", ["one", "two", "three"], value => choices.push(value),
		ignore, { tui: ui });
	ui.showOverlay(panel, { width: "100%" });
	panel.render(60);
	input.write("jj");
	assert.match(panel.render(60).join(""), /› three/);
	input.write(start + "kk" + end);
	input.write("kk\r");
	assert.deepEqual(choices, []);
	assert.match(panel.render(60).join(""), /› three/);
	input.write("kk");
	assert.match(panel.render(60).join(""), /› one/);
	input.write("\x1b[106u\x1b[106u");
	assert.match(panel.render(60).join(""), /› three/);
	input.write("\x1b[107u\x1b[107u");
	assert.match(panel.render(60).join(""), /› one/);
	input.write("\r");
	assert.deepEqual(choices, ["one"]);
}));

test("mixed navigation keeps each key's role in ordinary and memory selectors", () => withTerminal((input, ui) => {
	for (const memory of [false, true]) {
		const items = ["one", "two", "three", "four"];
		const choices: unknown[] = [];
		const panel = memory
			? new BoundedMemorySelector("list", items.map(value => ({ value, label: value })),
				theme, getKeybindings(), value => choices.push(value), () => 13)
			: new ExtensionSelectorComponent("list", items, value => choices.push(value), ignore, { tui: ui });
		const overlay = ui.showOverlay(panel, { width: "100%" });
		panel.render(60);
		for (const [keys, label] of [
			["x\x1b[B", "two"], ["j\x1b[B", "four"], ["\x1b[Ax", "three"],
			["\x1b[107u\x1b[A", "one"], ["x\x1b[B\x1b[3~", "two"],
			["\x1b[3~\x1b[B", "three"], ["x\x1b[B\r", "three"],
			[start + "j\x1b[B" + end, memory ? "one" : "three"],
		] as const) {
			input.write(keys);
			assert.ok(panel.render(60).join("").includes("› " + label), JSON.stringify({ memory, keys, label }));
			assert.deepEqual(choices, []);
		}
		overlay.hide();
	}
}));
