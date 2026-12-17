import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { getCapabilities, Markdown as RuntimeMarkdown, setCapabilities } from "@super-pi/tui";
import { Markdown, type MarkdownTheme } from "../packages/tui/src/components/markdown.ts";
import * as terminal from "../packages/tui/src/terminal-image.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import { SettingsSelectorComponent, type SettingsConfig, type SettingsCallbacks } from "../packages/coding-agent/src/modes/interactive/components/settings-selector.ts";
import { InteractiveMode } from "../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme("dark");

function links(t: TestContext, enabled = true) {
	const original = terminal.getCapabilities();
	terminal.setCapabilities({ images: null, trueColor: false, hyperlinks: enabled });
	t.after(() => terminal.setCapabilities(original));
	return { ...getMarkdownTheme(), link: (text: string) => "<" + text + ">", linkUrl: (text: string) => text, underline: (text: string) => text };
}

function render(text: string, theme: MarkdownTheme): string {
	return new Markdown(text, 0, 0, theme).render(170).join("\n").trimEnd();
}

test("unresolved Markdown targets are visible plain text even with OSC 8", t => {
	const theme = links(t);
	const result = render("[doc](missing.md) [anchor](#section) [app](vscode://file/x) […](…) [empty]()", theme);
	assert.equal(result, "doc (missing.md) anchor (#section) app (vscode://file/x) … empty");
	assert.doesNotMatch(result, /\x1b\]8;;/);
});

test("OSC 8 uses resolved destinations, optionally showing the original Markdown target", t => {
	const theme = links(t);
	const markdown = new Markdown("[notes](notes.md:12)", 0, 0, { ...theme,
		resolveLink: href => href === "notes.md:12" ? "file:///repo/notes.md" : undefined, showLinkUrls: true,
	});
	const result = markdown.render(90).join("").trimEnd();
	assert.ok(result.includes("\x1b]8;;file:///repo/notes.md\x1b\\"));
	assert.equal(stripVTControlCharacters(result), "<notes> (notes.md:12)");
	assert.equal(render("[plain](https://example.org)", { ...theme, resolveLink: () => undefined }), "plain (https://example.org)");
	assert.equal(render("[plain](doc)", { ...theme, resolveLink: () => "file:///bad\x07suffix" }), "plain (doc)");
});

test("web and mail avoid repeated autolinks while files require local resolution", t => {
	const theme = links(t);
	const raw = "[Pi](https://pi.dev/) https://example.org <a@b.com> [local](file:///tmp/a%20b)";
	const result = render(raw, theme);
	assert.equal(stripVTControlCharacters(result), "<Pi> <https://example.org> <a@b.com> local (file:///tmp/a%20b)");
	assert.equal(stripVTControlCharacters(render(raw, { ...theme, showLinkUrls: true })),
		"<Pi> (https://pi.dev/) <https://example.org> <a@b.com> local (file:///tmp/a%20b)");
});

test("terminals without OSC 8 show the distinct target once", t => {
	const theme = links(t, false);
	assert.equal(render("[Pi](https://pi.dev/) <a@b.com> [doc](missing.md)", theme),
		"<Pi> (https://pi.dev/) <a@b.com> doc (missing.md)");
});

test("changing link display updates existing chat components without replacing the transcript", t => {
	const previous = getCapabilities();
	setCapabilities({ images: null, trueColor: false, hyperlinks: true });
	t.after(() => setCapabilities(previous));
	const mode = Object.create(InteractiveMode.prototype);
	const settingsManager = SettingsManager.inMemory({});
	mode.runtimeHost = { session: { settingsManager } };
	mode.transcriptRenderContext = { settingsVersion: 0 };
	const theme = mode.getMarkdownThemeWithSettings();
	const md = new RuntimeMarkdown("[Pi](https://pi.dev/)", 0, 0, theme);
	let frames = 0;
	mode.chatContainer = { invalidate() { md.invalidate(); } };
	mode.ui = { requestRender() { frames++; } };
	const shown = () => stripVTControlCharacters(md.render(80).join("")).trimEnd();
	assert.equal(shown(), "Pi");
	const selector = new SettingsSelectorComponent(
		{ availableDefaultModels: [], showLinkUrls: false } as unknown as SettingsConfig,
		{ onShowLinkUrlsChange: (enabled: boolean) => mode.applyShowLinkUrls(enabled) } as SettingsCallbacks,
	);
	const list = selector.getSettingsList();
	for (const key of "linkurls") list.handleInput(key);
	list.handleInput("\r");
	assert.equal(shown(), "Pi (https://pi.dev/)");
	list.handleInput("\r");
	assert.equal(shown(), "Pi");
	assert.equal(frames, 2);
	assert.equal(mode.transcriptRenderContext.settingsVersion, 2);

	mode.runtimeHost.session.settingsManager = SettingsManager.fromStorage({
		withLock(scope, callback) {
			callback(scope === "project" ? '{"markdown":{"showLinkUrls":false}}' : "{}");
		},
	});
	list.handleInput("\r");
	assert.match(stripVTControlCharacters(list.render(90, 12).join("\n")), /Show link URLs.*false/);
	assert.equal(frames, 2);
});
