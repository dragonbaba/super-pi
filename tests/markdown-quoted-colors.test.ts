import assert from "node:assert/strict";
import test from "node:test";
import { getMarkdownTheme, initTheme, theme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { Markdown } from "../packages/tui/src/components/markdown.ts";

function foregroundAt(lines: string[], marker: string): string {
	for (const line of lines) {
		const index = line.indexOf(marker);
		if (index < 0) continue;
		let foreground = "";
		for (const match of line.slice(0, index).matchAll(/\x1b\[([\d;]*)m/g)) {
			const codes = match[1];
			if (codes === "" || codes === "0" || codes === "39") foreground = "";
			else if (codes.startsWith("38;")) foreground = codes;
		}
		return foreground;
	}
	throw new Error(`Missing marker ${marker}`);
}

test("quoted block children retain the quote foreground after styled markers", () => {
	initTheme("dark", false);
	const style = getMarkdownTheme();
	const base = { color: (s: string) => theme.fg("text", s) };
	const quote = foregroundAt([style.quote("MARK")], "MARK");
	const normal = foregroundAt([base.color("MARK")], "MARK");
	const bullet = foregroundAt([style.listBullet("MARK")], "MARK");
	assert.ok(quote && normal && quote !== normal);
	const source = "> - LIST words to wrap\n>   - NESTED\n>\n> <div>HTML</div>\n>\n> $$\n> x=1\n> $$\n\nOUTSIDE";
	const view = new Markdown("", 0, 0, style, base, { incrementalRenderCache: true });
	view.setText(source);
	for (const width of [50, 17, 50]) {
		const rows = view.render(width);
		assert.deepEqual(rows, new Markdown(source, 0, 0, style, base).render(width));
		for (const marker of ["LIST", "NESTED", "HTML", "x = 1"]) {
			assert.equal(foregroundAt(rows, marker), quote, marker);
		}
		assert.equal(foregroundAt(rows, "- "), bullet);
		assert.equal(foregroundAt(rows, "OUTSIDE"), normal);
		assert.equal(view.render(width), rows);
	}
	view.setText("<div>REPLACED</div>");
	assert.equal(foregroundAt(view.render(50), "REPLACED"), normal);
	view.invalidate();
});
