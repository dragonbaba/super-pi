import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters as strip } from "node:util";
import { CURSOR_MARKER, setKeybindings, SettingsList, visibleWidth } from "@super-pi/tui";
import { KeybindingsManager } from "../packages/coding-agent/src/core/keybindings.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { ModelSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/model-selector.ts";
import { OAuthSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/oauth-selector.ts";
import { ScopedModelsSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/scoped-models-selector.ts";
import { SearchPicker, settingsTheme } from "../packages/coding-agent/src/modes/interactive/components/picker-panel.ts";
import { SelectSubmenu, SteppedSubmenu } from "../packages/coding-agent/src/modes/interactive/components/settings-submenu.ts";
import { ThinkingSelectorComponent } from "../packages/coding-agent/src/modes/interactive/components/thinking-selector.ts";
import { THINKING_DESCRIPTIONS } from "../packages/coding-agent/src/modes/interactive/components/thinking-descriptions.ts";

initTheme("dark", false);
setKeybindings(new KeybindingsManager());

const down = "\x1b[B";
const first = { id: "astra", name: "Astra", provider: "a" } as any;
const second = { ...first, provider: "c" };
const third = { ...first, provider: "b" };

test("compact name and version searches agree in the standard and Swarm model pickers", () => {
	const sonnet = { provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" };
	const opus = { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" };
	const models = [sonnet, opus] as any[];
	const runtime = { getAvailableSnapshot: () => models, refresh: async () => ({ errors: new Map() }), getError() {} };
	const standard = new ModelSelectorComponent({ terminal: { rows: 16 }, requestRender() {} } as any,
		undefined, runtime as any, [], () => assert.fail(), assert.fail);
	const swarm = new ScopedModelsSelectorComponent({ allModels: models, enabledModelIds: null, swarm: true },
		{ onChange() {}, onPersist() {}, onCancel: assert.fail });
	try {
		for (const key of "Opus55") {
			standard.handleInput(key);
			swarm.handleInput(key);
		}
		assert.equal(standard["filteredModels"][0]?.model, opus);
		assert.equal(swarm["filteredItems"][0]?.model, opus);
		assert.equal(standard["filteredModels"].length, 2);
	} finally {
		standard.dispose();
	}
});

test("qualified model searches still rank the direct provider before a proxy", () => {
	const direct = { provider: "openai", id: "gpt-5", name: "GPT-5" };
	const proxy = { ...direct, provider: "openrouter", id: "openai/gpt-5" };
	const runtime = { getAvailableSnapshot: () => [proxy, direct], refresh: async () => ({ errors: new Map() }), getError() {} };
	const picker = new ModelSelectorComponent({ terminal: { rows: 16 }, requestRender() {} } as any,
		undefined, runtime as any, [], () => assert.fail(), assert.fail, "openai/gpt-5");
	assert.equal(picker["filteredModels"][0]?.model, direct);
	picker.dispose();
});

test("a refreshed catalog keeps the focused provider, not just the model id", async () => {
	let models = [first, second];
	const runtime = { getAvailableSnapshot: () => models, refresh: async () => ({ errors: new Map() }), getError() {} };
	let selected;
	const selector = new ModelSelectorComponent({ terminal: { rows: 16 }, requestRender() {} } as any,
		first, runtime as any, [], () => assert.fail(), assert.fail, undefined, item => selected = item, second);
	selector.handleInput("a");
	selector.handleInput(down);
	selector.handleInput("\x1b[D");
	assert.match(strip(selector.render(60).join("\n")), /› 默认 astra +c/);
	models = [first, third, second];
	await setImmediate();
	const lines = strip(selector.render(60).join("\n"));
	assert.match(lines, /✓ astra +a/);
	assert.match(lines, /› 默认 astra +c/);
	assert.match(lines, /已刷新/);
	selector.handleInput("\x13");
	assert.equal(selected, second);
});

test("login keeps method identity, scrolls into view and drops a stale frame on resize or filter", () => {
	const providers = Array.from({ length: 10000 }, (_, i) => ({
		id: String(i), name: "服务 e\u0301 " + i, authType: i ? "api_key" as const : "oauth" as const,
	}));
	let result;
	const menu = new OAuthSelectorComponent("login", providers, (id, type) => result = [id, type], assert.fail);
	menu.terminal = { rows: 24 };
	const frame = menu.render(80);
	assert.equal(menu.render(80), frame);
	menu.handleInput(down);
	const moved = menu.render(80);
	assert.equal(moved.filter((row, i) => frame[i] !== row).length, 2);
	menu.terminal = { rows: 8 };
	for (let i = 0; i < 9; i++) menu.handleInput(down);
	const small = menu.render(40);
	assert.equal(small.length, 5);
	assert.ok(small.every(row => visibleWidth(row) <= 40));
	assert.match(strip(small.join("\n")), /› \[API key\] 服务 é 10 /);
	menu.handleInput("9");
	menu.handleInput("9");
	assert.doesNotMatch(strip(menu.render(40).join("\n")), /服务 é 10 /);
	menu.handleInput("\r");
	assert.equal(result![1], "api_key");
});

test("model scope reflects unsaved session changes and status updates after a refresh", () => {
	let changed;
	const picker = new ScopedModelsSelectorComponent({ allModels: [first, second], enabledModelIds: null },
		{ onChange: ids => { changed = ids; }, onPersist() {}, onCancel: assert.fail });
	picker.handleInput(down);
	picker.updateModels([first, third, second]);
	assert.match(strip(picker.render(96).join("\n")), /› ✓ astra +c/);
	picker.handleInput("\r");
	assert.deepEqual(changed, ["c/astra"]);
	picker.setRefreshStatus("refreshed", "success");
	assert.match(strip(picker.render(96).join("\n")), /未保存[\s\S]*refreshed/);
	picker.handleInput("\x13");
	assert.doesNotMatch(strip(picker.render(96).join("\n")), /未保存/);
});

test("thinking retains current and default indicators and searchable descriptions", () => {
	for (const description of Object.values(THINKING_DESCRIPTIONS)) assert.doesNotMatch(description, /tokens/i);
	let level;
	const picker = new ThinkingSelectorComponent("high", ["high", "ultra", "persistent"], assert.fail, assert.fail,
		item => level = item, "ultra");
	picker.terminal = { rows: 8 };
	picker.handleInput(down);
	const rows = picker.render(40);
	assert.ok(rows.length <= 5);
	assert.match(strip(rows.join("\n")), /› ultra · 默认/);
	for (const key of "renewable") picker.handleInput(key);
	picker.handleInput("\x13");
	assert.equal(level, "persistent");
});

test("narrow settings keep values visible and preview cancellation returns to the same row", () => {
	let preview = "dark";
	const list = new SettingsList([{ id: "theme", label: "主题".repeat(15), currentValue: "dark",
		submenu: (value, done) => new SelectSubmenu("Theme", "Choose theme",
			["dark", "light"].map(name => ({ label: name, value: name })), value, done,
			() => { preview = value; done(); }, name => preview = name),
	}], 10, settingsTheme(), assert.fail, assert.fail, { enableSearch: true });
	assert.match(strip(list.render(40, 3).join("\n")), /› .*dark/);
	list.handleInput("\r");
	list.handleInput(down);
	assert.equal(preview, "light");
	assert.match(strip(list.render(40, 5).join("\n")), /› light/);
	list.handleInput("\x1b");
	assert.equal(preview, "dark");
	assert.match(strip(list.render(40, 3).join("\n")), /› .*dark/);
});

test("settings search preserves selection, propagates IME focus and bounds plain layouts", () => {
	const items = ["aa", "ab", "ac"].map(id => ({ id, label: id, currentValue: "yes" }));
	const list = new SettingsList(items, 10, { ...settingsTheme(), panelHint: undefined }, assert.fail, assert.fail, {enableSearch:true});
	list.focused = true;
	list.handleInput("a"); list.handleInput(down); list.handleInput("\x1b[D");
	for (const height of [2,3,4,5]) {
		const lines = list.render(40, height);
		assert.ok(lines.length <= height);
		assert.ok(lines.join("").includes(CURSOR_MARKER));
		assert.match(strip(lines.join("")), /› ab/);
	}
	const options = [{label:"a", value:"a"}];
	const steps = new SteppedSubmenu([{ key:"1", title:"first", description:"", options:()=>options, searchable:true },
		{key:"2",title:"second",description:"",options:()=>options,searchable:true}],() => assert.fail(),assert.fail);
	steps.focused = true;
	assert.ok(steps.renderWithin(40,5).join("").includes(CURSOR_MARKER));
	steps.handleInput("\r");
	assert.ok(steps.renderWithin(40,5).join("").includes(CURSOR_MARKER));
	steps.focused = false;
	assert.ok(!steps.renderWithin(40,5).join("").includes(CURSOR_MARKER));
});

test("picker footer survives detail rows appearing and disappearing within the same viewport", () => {
	class Picker extends SearchPicker {
		select(index: number) { this.selectedIndex = index; }
		protected title() { return "Pick"; }
		protected count() { return 3; }
		protected row(index: number) { return "row " + index; }
		protected detail() { return this.selectedIndex === 1 ? "DETAIL-OF-B" : ""; }
		protected hint() { return "FOOTER"; }
	}
	const picker = new Picker();
	for (const index of [0, 1, 2, 1, 0]) {
		picker.select(index);
		const lines = picker.render(40);
		assert.equal(lines.at(-1), "FOOTER");
		assert.equal(lines.some(line => line.includes("DETAIL-OF-B")), index === 1);
	}
});
