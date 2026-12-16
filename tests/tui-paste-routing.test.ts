import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { CURSOR_MARKER, DialogPages, detailWindowBoundary, Input, MAX_PASTE_UNITS, PasteBuffer, ProcessTerminal, StdinBuffer, TuiAltScreen, type Component } from "@super-pi/tui";
import { ExtensionSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/extension-selector.ts";
import { ExtensionInputComponent } from "../packages/coding-agent/src/modes/interactive/components/extension-input.ts";
import { MenuPanel } from "../packages/coding-agent/src/modes/interactive/components/menu-panel.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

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
		input.write("\x1b[6~");
		assert.deepEqual(keys, ["\x1b[9u", "\x1b[9u", "\x1b[6~"]);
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
		buffer.process("c");
		assert.equal(input.getValue(), "[200~zabc");
	} finally { buffer.destroy(); }
});
