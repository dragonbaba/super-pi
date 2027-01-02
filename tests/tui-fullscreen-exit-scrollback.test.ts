import assert from "node:assert/strict";
import test from "node:test";
import { RetainedContainer } from "../packages/tui/src/components/retained-item.ts";
import { ScrollView } from "../packages/tui/src/components/scroll-view.ts";
import { ViewportContainer } from "../packages/tui/src/components/viewport-container.ts";
import { HeadlessCaptureTerminal } from "./helpers/headless-capture-terminal.ts";
import type { Component } from "../packages/tui/src/tui.ts";
import { TuiAltScreen } from "../packages/tui/src/tui-alt-screen.ts";
import { stripTerminalSequences } from "../packages/tui/src/utils.ts";

class Item implements Component {
	private readonly id: string;
	constructor(id: string) { this.id = id; }
	render(width: number): string[] { return [`${this.id}:${width}`]; }
	invalidate(): void {}
}

function fullReference(transcript: RetainedContainer, width: number): string[] {
	const result: string[] = [];
	for (const child of transcript.children) {
		for (const line of child.render(width)) result.push(stripTerminalSequences(line).trimEnd());
	}
	return result;
}

test("text scrolling shifts surviving terminal rows and repaints exposed rows in either direction", async () => {
	const lines = Array.from({ length: 40 }, (_, row) => `行 ${row} · wide 👋`);
	const scroll = new ScrollView({ render: () => lines, invalidate() {} }, { primary: true });
	const terminal = new HeadlessCaptureTerminal(64, 12);
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	tui.setLayoutRoot(scroll);
	try {
		tui.start();
		tui.renderNow();
		for (const top of [1, 4, 2, 0]) {
			scroll.scrollTo(top);
			tui.renderNow();
			await terminal.flush();
			assert.deepEqual(terminal.logicalLines().map(line => line.trimEnd()), lines.slice(top, top + terminal.rows));
			assert.match(terminal.lastFrame, /\x1b\[\d+;\d+r/);
			assert.ok((terminal.lastFrame.match(/\x1b\[2K/g) ?? []).length <= 3);
		}
	} finally {
		tui.stop();
		await terminal.flush();
		terminal.dispose();
	}
});

test("fullscreen exit writes the complete retained transcript back to main scrollback", async () => {
	const transcript = new RetainedContainer();
	for (let index = 0; index < 250; index++) {
		transcript.addRetainedChild(new Item(`full-${index}`), { id: `full-${index}`, version: 1, completed: true });
	}
	const document = new ViewportContainer();
	document.addChild(transcript);
	const terminal = new HeadlessCaptureTerminal(80, 20);
	const alt = new TuiAltScreen(terminal, false, undefined, { mouse: false });
	alt.setLayoutRoot(new ScrollView(document, { follow: "end", primary: true }));
	try {
		alt.start();
		alt.renderNow();
		await terminal.flush();
		alt.stop();
		await terminal.flush();
		assert.deepEqual(terminal.logicalLines(), fullReference(transcript, 80));
	} finally {
		terminal.dispose();
	}
});
