import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { CombinedAutocompleteProvider, type AutocompleteProvider } from "../packages/tui/src/autocomplete.ts";
import { Editor } from "../packages/tui/src/components/editor.ts";
import { TuiAltScreen } from "../packages/tui/src/tui-alt-screen.ts";
import { FakeTerminal } from "./helpers/runtime-instrumentation.ts";

function identity(text: string) { return text; }
function fixture(t: TestContext, provider: AutocompleteProvider) {
	const tui = new TuiAltScreen(new FakeTerminal(80, 12), false, undefined, { mouse: false });
	const editor = new Editor(tui, { borderColor: identity, selectList: {
		selectedPrefix: identity, selectedText: identity, description: identity, scrollInfo: identity, noMatch: identity,
	} });
	editor.setAutocompleteProvider(provider);
	tui.addChild(editor);
	tui.start();
	t.after(async () => { await tui.dispose({ preserveScreen: true }); });
	return editor;
}
async function settle(editor: Editor) {
	const state = editor as any;
	if (state.autocompleteDebounceTimer) await delay(35);
	await state.autocompleteRequestTask;
}

test("built-in @ search inserts a path, protects command-like names and keeps a real @", async t => {
	const spawn = childProcess.spawn;
	let file = "";
	const mock = t.mock.method(childProcess, "spawn", (_executable: string, _args: string[], options: Parameters<typeof spawn>[2]) =>
		spawn(process.execPath, ["-e", "process.stdout.write(" + JSON.stringify(file + "\n") + ")"], options));
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	const editor = fixture(t, new CombinedAutocompleteProvider([], process.cwd(), "fixture-fd"));
	const changes: string[] = [];
	editor.onChange = text => changes.push(text);
	for (const [prefix, output, expected] of [
		["@sr", "src/main.ts", "src/main.ts "],
		["@a", "a b", '"a b" '],
		["@!d", "!date", "./!date "],
		["@/exp", "export", '"/export" '],
		["@@t", "@types/index.ts", "@types/index.ts "],
	]) {
		file = output;
		editor.setText(prefix);
		editor.handleInput("\t");
		await settle(editor);
		assert.equal(editor.getText(), expected);
		assert.equal(changes.at(-1), expected);
		assert.equal(editor.getCursor().col, expected.length);
		editor.handleInput("\x1f");
		assert.equal(editor.getText(), prefix);
	}
	file = "my src/";
	editor.setText("@my");
	editor.handleInput("\t");
	await settle(editor);
	assert.equal(editor.getText(), '"my src/"');
	assert.equal(editor.getCursor().col, 8);
	file = "my src/main.ts";
	editor.handleInput("m");
	await settle(editor);
	editor.handleInput("\r");
	assert.equal(editor.getText(), '"my src/main.ts" ');
});

function providerFor(requests: string[]) {
	const provider = new CombinedAutocompleteProvider([], process.cwd());
	provider.getSuggestions = async (lines, row, col) => {
		const before = lines[row].slice(0, col);
		requests.push(before);
		const prefix = before.slice(before.indexOf("@"));
		if (prefix === "@sr") return { prefix, items: [{ value: "@src/", label: "src/", trigger: "@" }] };
		if (prefix === "@src/=ma") return { prefix: "ma", items: [{ value: "main.ts", label: "main.ts" }] };
		if (!prefix.startsWith("@src/")) return null;
		return { prefix, items: [{ value: "@src/main.ts", label: "main.ts", trigger: "@" }] };
	};
	return provider;
}

test("a stale file or slash menu cannot replace a different token of equal length", async t => {
	for (const [prefix, keys, expected] of [["@ab", "\x7f\x7f\x7ffoo", "foo"], ["@ab", "\x7f ", "@a "],
		["/he", "\x7f\x7f\x7fxyz", "xyz"], ["/he", "\x7f ", "/h "]] as const) {
		const provider = new CombinedAutocompleteProvider([], process.cwd());
		const value = prefix[0] === "/" ? "help" : "@about.ts";
		provider.getSuggestions = async () => ({ prefix, items: [{ value, label: value }] });
		const editor = fixture(t, provider);
		const sent: string[] = [];
		editor.onSubmit = text => { sent.push(text); };
		for (const key of prefix) editor.handleInput(key);
		await settle(editor);
		assert.ok(editor.isShowingAutocomplete());
		for (const key of keys) editor.handleInput(key);
		editor.handleInput("\r");
		assert.deepEqual(sent, []);
		assert.equal(editor.getText(), expected);
	}
});

test("a pending continuation cannot regain its hidden trigger by returning to the same column", async t => {
	const provider = providerFor([]);
	const editor = fixture(t, provider);
	editor.setText("see @sr");
	editor.handleInput("\t");
	await settle(editor);
	let start!: () => void, finish!: () => void;
	const started = new Promise<void>(resolve => { start = resolve; });
	const reply = new Promise<void>(resolve => { finish = resolve; });
	provider.getSuggestions = async () => {
		start();
		await reply;
		return { prefix: "@src/a", items: [{ value: "@src/app.ts", label: "app.ts", trigger: "@" }] };
	};
	editor.handleInput("a");
	await started;
	for (const key of ["\x1b[D", "\x1b[D", "\x1b[C", "\x1b[C"]) editor.handleInput(key);
	finish();
	await settle(editor);
	assert.equal(editor.isShowingAutocomplete(), false);
	assert.equal(editor.getText(), "see src/a");
});

test("continued file search survives a stale list but never submits on a stale Enter", async t => {
	const requests: string[] = [], sent: string[] = [];
	const editor = fixture(t, providerFor(requests));
	editor.onSubmit = text => { sent.push(text); };
	for (const move of [false, true]) {
		editor.setText("see @sr");
		editor.handleInput("\t");
		await settle(editor);
		assert.equal(editor.getText(), "see src/");
		editor.handleInput("m");
		await settle(editor);
		assert.equal(requests.at(-1), "see @src/m");
		assert.ok(editor.isShowingAutocomplete());
		editor.handleInput(move ? "\x01" : "a");
		editor.handleInput("\r");
		assert.equal(editor.getText(), move ? "see src/m" : "see src/main.ts ");
		assert.deepEqual(sent, []);
		if (!move) {
			editor.handleInput("\x7f");
			await settle(editor);
			assert.equal(requests.at(-1), "see @src/main.ts");
		}
	}
});

test("a provider completing only a suffix cannot leak the directory trigger", async t => {
	const editor = fixture(t, providerFor([]));
	editor.setText("see @sr");
	editor.handleInput("\t");
	await settle(editor);
	for (const key of "=ma") editor.handleInput(key);
	await settle(editor);
	editor.handleInput("\r");
	assert.equal(editor.getText(), "see src/=main.ts");
});

test("continued absolute paths reach explicit Tab, then the provider view expires at unmount", async t => {
	const seen: string[] = [];
	const provider = new CombinedAutocompleteProvider([], process.cwd());
	provider.shouldTriggerFileCompletion = (lines, row, col) => {
		seen.push(lines[row].slice(0, col));
		return true;
	};
	provider.getSuggestions = async (lines, row, col) => {
		const prefix = lines[row].slice(0, col);
		if (prefix === "@/tm") return { prefix, items: [{ value: "@/tmp/", label: "tmp/", trigger: "@" }] };
		seen.push(prefix);
		return null;
	};
	const editor = fixture(t, provider);
	editor.setText("@/tm");
	editor.handleInput("\t");
	await settle(editor);
	editor.handleInput("\t");
	await settle(editor);
	editor.handleInput("@");
	await settle(editor);
	assert.deepEqual(seen, ["@/tm", "@/tmp/", "@/tmp/", "@/tmp/@"]);
	assert.equal(editor.getText(), "/tmp/@");
	await (editor as any).tui.dispose({ preserveScreen: true });
	assert.equal((editor as any).removedTrigger, "");
});

for (const action of ["submit", "setText", "undo", "history", "provider", "move"]) {
	test("the removed trigger expires on " + action, async t => {
		const requests: string[] = [];
		const editor = fixture(t, providerFor(requests));
		editor.setText("@sr");
		editor.handleInput("\t");
		await settle(editor);
		assert.equal(editor.getText(), "src/");
		if (action === "submit") {
			editor.handleInput("\r");
			for (const key of "src/") editor.handleInput(key);
		} else if (action === "setText") editor.setText("src/");
		else if (action === "undo") { editor.handleInput("x"); editor.handleInput("\x1f"); }
		else if (action === "history") {
			editor.addToHistory("src/");
			editor.handleInput("\x1b[A");
			editor.handleInput("\x05");
		} else if (action === "provider") editor.setAutocompleteProvider(providerFor(requests));
		else { editor.handleInput("\x01"); editor.handleInput("I"); editor.handleInput("\x05"); }
		editor.handleInput("a");
		await settle(editor);
		assert.equal(requests.at(-1), "@sr");
		assert.equal(editor.getText(), action === "move" ? "Isrc/a" : "src/a");
	});
}
