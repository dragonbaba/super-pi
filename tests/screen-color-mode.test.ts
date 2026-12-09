import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { getCapabilities, resetCapabilitiesCache } from "@super-pi/tui";
import { loadThemeFromPath } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { detectCapabilities } from "../packages/tui/src/terminal-image.ts";

const darkTheme = fileURLToPath(new URL("../packages/coding-agent/src/modes/interactive/theme/dark.json", import.meta.url));

test("screen uses the palette advertised to the child application", t => {
	for (const name of ["TERM", "COLORTERM", "TMUX"]) {
		const original = process.env[name];
		t.after(() => {
			if (original === undefined) delete process.env[name];
			else process.env[name] = original;
		});
	}
	t.after(resetCapabilitiesCache);
	delete process.env.TMUX;
	process.env.COLORTERM = "truecolor";
	for (const [term, rgb] of [["screen-256color", false], ["screen", false], ["screen-direct", true]] as const) {
		process.env.TERM = term;
		assert.deepEqual(detectCapabilities(), { images: null, trueColor: rgb, hyperlinks: false });
		resetCapabilitiesCache();
		assert.equal(getCapabilities().trueColor, rgb);
		assert.ok(loadThemeFromPath(darkTheme).fg("text", "sample").includes(rgb ? "\x1b[38;2;" : "\x1b[38;5;"));
	}
	process.env.TERM = "screen-256color";
	process.env.TMUX = "/tmp/tmux-fixture";
	assert.deepEqual(detectCapabilities(() => true), { images: null, trueColor: true, hyperlinks: true });
});
