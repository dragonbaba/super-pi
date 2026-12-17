import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { getCapabilities, Markdown, RetainedContainer, setCapabilities } from "@super-pi/tui";
import { InteractiveMode } from "../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme("dark");

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "md-links-"));
	const original = getCapabilities();
	setCapabilities({ images: null, hyperlinks: true, trueColor: false });
	const chat = new RetainedContainer();
	const mode = Object.create(InteractiveMode.prototype);
	const manager = { getCwd: () => root };
	mode.runtimeHost = { session: { sessionManager: manager } };
	mode.chatContainer = chat;
	const ui = { frames: 0, requestRender() { this.frames++; } };
	mode.ui = ui;
	const theme = getMarkdownTheme();
	mode.transcriptMarkdownTheme = theme;
	mode.bindMarkdownLinks();
	t.after(() => {
		mode.markdownLinks.retire();
		chat.clear();
		setCapabilities(original);
		rmSync(root, { recursive: true, force: true });
	});
	return { root, chat, theme, ui, mode, manager };
}

function delayStat(t: TestContext) {
	const calls: string[] = [];
	const completions: Array<(error: NodeJS.ErrnoException | null) => void> = [];
	const mock = t.mock.method(fs, "lstat", (path: string, done: (error: NodeJS.ErrnoException | null, stats: unknown) => void) => {
		calls.push(path);
		completions.push(error => done(error, { isSymbolicLink: () => false }));
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	return { calls, completions };
}

test("session paths become file URLs after layout, with suffixes removed and exact spelling retained", async t => {
	const { root, chat, theme, ui, mode } = fixture(t);
	const file = join(root, "@100% 　#one.md");
	writeFileSync(file, "");
	const url = pathToFileURL(file).href;
	const plain = new Markdown("[file](<@100% 　#one.md:12:4>) [same](<@100% 　#one.md#L3-L5>) [abs](<" +
		file.replaceAll("\\", "/") + ">) [bad](missing.md) [ref](#part) [web](https://pi.dev/)", 0, 0, theme);
	chat.addRetainedChild(plain, { id: "history", version: 1, completed: true });
	assert.match(stripVTControlCharacters(chat.render(500).join("")), /file \(@100% 　#one.md:12:4\)/);
	assert.equal(ui.frames, 0);
	await t.waitFor(() => assert.equal(ui.frames, 1));
	const rendered = chat.render(500).join("");
	assert.equal(rendered.split("\x1b]8;;" + url + "\x1b\\").length - 1, 3);
	assert.match(stripVTControlCharacters(rendered), /file \(@100% 　#one.md:12:4\) same \(@100% 　#one.md#L3-L5\) abs .* bad \(missing.md\) ref \(#part\) web/);
	assert.equal(mode.markdownLinks.owners.size, 0);
	assert.equal(mode.markdownLinks.queue.length, 0);
	assert.equal(chat.getRenderingChild(), undefined);
});

test("local links stay under cwd, skip directory aliases and recover from malformed URLs and sync errors", async t => {
	const { root, chat, theme, ui } = fixture(t);
	const file = join(root, "a b.md"), url = pathToFileURL(file).href;
	writeFileSync(file, "");
	fs.symlinkSync(root, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
	const calls: string[] = [], original = fs.lstat;
	const mock = t.mock.method(fs, "lstat", (path: string, done: any) => {
		calls.push(path);
		if (path === join(root, "throws")) throw Error("test");
		original(path, done);
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	chat.addChild(new Markdown("[out](../a.md) [remote](file://server/share/x) [bad](file:///x%zz) " +
		"[outside](" + pathToFileURL(join(root, "..", "other.md")).href + ") [alias](alias/a.md) [err](throws) " +
		"[doc](a%20b.md#heading) [explicit](" + url + ")", 0, 0, theme));
	const before = stripVTControlCharacters(chat.render(500).join(""));
	await t.waitFor(() => assert.equal(ui.frames, 1));
	const after = chat.render(500).join("");
	assert.equal(stripVTControlCharacters(after), before);
	assert.equal(after.split("\x1b]8;;" + url + "\x1b\\").length - 1, 2);
	assert.deepEqual(calls, ["alias", "throws", "a%20b.md#heading", "a b.md", "a b.md"].map(name => join(root, name)));
});

test("a saturated batch keeps overflow plain and can retire before any access", async t => {
	const { chat, mode, ui } = fixture(t);
	const { calls } = delayStat(t);
	const links = mode.markdownLinks;
	for (let index = 0; index < 600; index++) {
		chat.addChild({
			invalidate() {},
			render() {
				assert.equal(links.resolve("a".repeat(4097)), undefined);
				assert.equal(links.resolve(index + ".md"), undefined);
				return [];
			},
		});
	}
	chat.render(120);
	assert.equal(links.owners.size, 512);
	assert.equal(links.results.size, 512);
	assert.equal(links.queue.length, 512);
	links.refresh();
	chat.render(120);
	assert.equal(links.queue.length, 512);
	links.retire();
	await nextTick();
	assert.equal(links.owners.size + links.results.size + links.queue.length + calls.length + ui.frames, 0);
});

test("deduplicates plain and retained owners and ignores removed children and network paths", async t => {
	const { chat, theme, ui, mode, root } = fixture(t);
	const { calls, completions } = delayStat(t);
	const a = new Markdown("[a](f.ts:1) [b](f.ts:1)", 0, 0, theme);
	const b = new Markdown("[b](f.ts:1)", 0, 0, theme);
	const removed = new Markdown("[c](f.ts:1)", 0, 0, theme);
	const untouched = new Markdown("[d](file://server/share/f.ts) [x](//server/share/x) [z](other://x)", 0, 0, theme);
	chat.addChild(a);
	chat.addRetainedChild(b, { id: "active", version: 1, completed: false });
	chat.addChild(removed);
	chat.addChild(untouched);
	const skipped = t.mock.method(untouched, "invalidate");
	const gone = t.mock.method(removed, "invalidate");
	chat.render(200);
	assert.equal(calls.length, 0);
	chat.removeChild(removed);
	await nextTick();
	assert.deepEqual(calls, [join(root, "f.ts")]);
	completions[0]!(null);
	assert.equal(ui.frames, 1);
	assert.equal(gone.mock.callCount(), 0);
	assert.equal(skipped.mock.callCount(), 0);
	assert.equal(mode.markdownLinks.owners.size, 0);
	assert.equal(chat.render(200).join("").split(pathToFileURL(join(root, "f.ts")).href).length - 1, 3);
	await nextTick();
	assert.equal(calls.length, 1);
});

test("a late result cannot repaint a replacement session or retain detached owners", async t => {
	const { chat, theme, ui, mode, root, manager } = fixture(t);
	const { calls, completions } = delayStat(t);
	const retired = mode.markdownLinks;
	chat.addChild(new Markdown("[old](a.ts)", 0, 0, theme));
	chat.render(100);
	await nextTick();
	chat.clear();
	manager.getCwd = () => join(root, "next");
	mode.bindMarkdownLinks();
	chat.addChild(new Markdown("[new](a.ts)", 0, 0, theme));
	chat.render(100);
	await nextTick();
	assert.deepEqual(calls, [join(root, "a.ts"), join(root, "next", "a.ts")]);
	completions[0]!(null);
	assert.equal(ui.frames, 0);
	assert.equal(retired.results.size + retired.owners.size + retired.queue.length, 0);
	assert.equal(retired.chat, undefined);
	assert.equal(retired.ui, undefined);
	completions[1]!(null);
	assert.equal(ui.frames, 1);
	assert.ok(chat.render(100).join("").includes(pathToFileURL(calls[1]!).href));
});

test("refresh drops misses, rejects stale successes and leaves render ownership scoped on exceptions", async t => {
	const { chat, theme, mode, ui } = fixture(t);
	const { calls, completions } = delayStat(t);
	chat.addChild(new Markdown("[file](notes.md)", 0, 0, theme));
	chat.render(90);
	await nextTick();
	mode.markdownLinks.refresh();
	completions[0]!(null);
	completions[1]!(Object.assign(new Error(), { code: "ENOENT" }));
	assert.equal(ui.frames, 0);
	chat.invalidate();
	chat.render(90);
	await nextTick();
	assert.equal(calls.length, 2);
	mode.markdownLinks.refresh();
	chat.invalidate();
	chat.render(90);
	await nextTick();
	completions[2]!(null);
	assert.equal(ui.frames, 1);
	chat.addChild({ render() { throw new Error("layout"); }, invalidate() {} });
	assert.throws(() => chat.render(90), /layout/);
	assert.equal(chat.getRenderingChild(), undefined);
});
