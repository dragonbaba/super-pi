import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters as strip } from "node:util";
import { createJiti } from "jiti";
import { CURSOR_MARKER, RELEASE_COMPONENT_RENDER_CACHE, visibleWidth } from "@super-pi/tui";
import { menuOptions } from "./helpers/menu-allocation-fixture.ts";
import { initTheme, theme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

const { createMenuScreenComponent } = await createJiti(import.meta.url).import<any>("../packages/tui-kit/src/components/index.ts");
const skillsModule = "../packages/memory/dist/handlers/skills-command.js";
const { SkillsManagerModal, buildSkillRows } = await import(skillsModule);
initTheme("light", false);

test("Goal and Plan navigation keeps first and last IDs visible with context, description and wide names", async () => {
	const items = Array.from({ length: 1000 }, (_, i) => ({ label: "目标 " + i, id: "" + i, currentValue: "on",
		values: ["on", "off"], description: "description", selected: false, action: "next" }));
	for (const kind of ["actions", "settings", "multiSelect", "choice"]) {
		const events: any[] = [];
		const options = menuOptions({ kind, title: "测试", lines: ["说明".repeat(100)], items, enableSearch: true }, 8, events);
		options.theme = theme;
		const menu = createMenuScreenComponent(options);
		for (const [width, height] of [[40, 8], [60, 16], [80, 24], [120, 40], [220, 40]]) {
			options.tui.terminal.rows = height;
			const frame: string[] = menu.render(width);
			assert.ok(frame.length < height && frame.every(row => visibleWidth(row) <= width), kind);
			assert.match(strip(frame.join("\n")), /› .*目标 0/, kind);
			menu.handleInput("up");
			assert.match(strip(menu.render(width).join("\n")), /› .*目标 999/, kind);
			menu.handleInput("down");
		}
		menu.handleInput("escape");
		await menu.waitForPending();
		menu.dispose();
		assert.deepEqual(events, [{ kind: "back" }]);
	}
});

test("long detail pages wrap by source window and clear on disposal", () => {
	const options = menuOptions({ kind: "detail", title: "Goal", lines: ["x".repeat(5000) + "末尾"] }, 8);
	options.theme = theme;
	const menu = createMenuScreenComponent(options);
	let frame = strip(menu.render(40).join("\n"));
	assert.match(frame, /Alt\+↑↓/);
	for (let i = 0; i < 48 && !frame.includes("末尾"); i++) {
		menu.handleInput("\x1b[1;3B");
		frame = strip(menu.render(40).join("\n"));
	}
	assert.match(frame, /末尾/);
	menu.dispose();
	assert.doesNotMatch(strip(menu.render(40).join("\n")), /末尾/);
});

function skillFixture() {
	const terminal = { columns: 40, rows: 8 };
	const managedSkills = Array.from({ length: 1000 }, (_, i) => ({ name: "skill" + String(i).padStart(4, "0"),
		scope: "global", skillId: String(i), path: "fixture/" + i + "/SKILL.md", description: "A".repeat(500) }));
	const deleted: string[][] = [];
	const picker = new SkillsManagerModal({ terminal, requestRender() {} }, theme, buildSkillRows(managedSkills),
		{ close() {}, projectName: null, deleteSelected: async (ids: string[]) => {
			deleted.push(ids);
			return { skills: [], summaryLines: ["complete"], retainSelectedSkillIds: [] };
		} }, { managedSkills });
	picker.focused = true;
	return { terminal, picker, deleted };
}

test("skill browsing reuses metadata until query, filter or sort changes and respects small terminals", () => {
	const { picker } = skillFixture();
	const before = picker.filteredRows;
	for (let i = 0; i < 20; i++) {
		const rows: string[] = picker.render(40);
		assert.ok(rows.length <= 7 && rows.every(row => visibleWidth(row) <= 40));
		assert.match(strip(rows.join("\n")), new RegExp("› .*skill" + String(i).padStart(4, "0")));
		picker.handleInput("\x1b[B");
	}
	assert.equal(before, picker.filteredRows);
	picker.handleInput(" ");
	picker.handleInput("s");
	assert.notEqual(before, picker.filteredRows);
	assert.match(strip(picker.render(40).join("\n")), /已选 1/);
	picker.handleInput("f");
	assert.match(strip(picker.render(40).join("\n")), /› .*全局/);
	picker.handleInput(" ");
	picker.handleInput("\r");
	assert.equal(picker.filteredRows.length, 0);
	picker.handleInput("n");
	assert.equal(picker.selectedCount, 0);
	picker.dispose();
	assert.equal(picker.filteredRows.length, 0);
	assert.deepEqual(picker.render(40), []);
});

test("skill deletion requires a visible current confirmation and excludes stale or tiny rectangles", () => {
	const { terminal, picker, deleted } = skillFixture();
	picker.handleInput(" ");
	picker.handleInput("d");
	picker.handleInput("y");
	assert.deepEqual(deleted, []);
	assert.match(strip(picker.render(40).join("\n")), /删除 1 项技能.*[\s\S]*Y 删除/);
	terminal.columns = 80;
	picker.handleInput("y");
	assert.deepEqual(deleted, []);
	picker.render(80);
	for (const key of ["\x1b[200~", "y", "\x1b[201~", "\x1b[121;1:2u", "\x1b[121;1:3u"]) picker.handleInput(key);
	assert.deepEqual(deleted, []);
	picker.handleInput("\x1b[121u");
	assert.deepEqual(deleted, [["0"]]);
	picker.dispose();
});

test("plain hosts keep the input even at two rows and offer alternative paging on Alt aliases", () => {
	const options = menuOptions({kind:"input", title:"test", placeholder:"type", value:"text"}, 2);
	const input = createMenuScreenComponent(options);
	input.focused = true;
	const frame = input.render(40);
	assert.equal(frame.length, 1);
	assert.ok(frame[0].includes(CURSOR_MARKER));
	input.dispose();
	for (const alias of ["Alt+Up", "alt+n", "alt+p"]) {
		const detail = menuOptions({kind:"detail",title:"detail",lines:["x".repeat(1000)+"END"]}, 8);
		detail.keybindings.getKeys = () => [alias];
		const view = createMenuScreenComponent(detail);
		const first = view.render(40);
		assert.ok(first.length <= 7);
		assert.match(strip(first.join("")),/Alt\+PgUp/);
		view.handleInput("\x1b[6;3~");
		assert.notDeepEqual(view.render(40), first);
		view.dispose();
	}
});

test("configured confirmation beats fallback detail paging", async () => {
	const events: unknown[] = [];
	const options = menuOptions({kind: "choice", title: "Pick", lines: ["x".repeat(1000)],
		items: [{id: "a", label: "one", action: "next"}]}, 8, events);
	options.keybindings.getKeys = (binding: string) => binding === "tui.select.down" ? ["Alt+Down"]
		: binding === "tui.select.confirm" ? ["alt+pageDown"] : [];
	options.keybindings.matches = (data: string, binding: string) => binding === "tui.select.confirm" && data === "\x1b[6;3~";
	const view = createMenuScreenComponent(options);
	const before = view.render(60);
	assert.match(strip(before.join("")), /Ctrl\+PgUp/);
	view.handleInput("\x1b[6;5~");
	assert.notDeepEqual(view.render(60), before);
	view.handleInput("\x1b[6;3~");
	await view.waitForPending();
	assert.equal(events.length, 1);
	view.dispose();
});

test("skill viewport reuse respects checks, width, invalidation and final release", () => {
	const {picker, terminal} = skillFixture();
	assert.equal(picker.filteredRows, picker.rows);
	terminal.rows = 24;
	picker.render(40);
	for (const key of [" ", "\x1b[B", "a", "\x1b[B", "n", "\x1b[6~", "\x1b[5~"]) {
		picker.handleInput(key);
		const cached = picker.render(40);
		picker.invalidate();
		assert.deepEqual(picker.render(40), cached);
	}
	terminal.columns = 80;
	const large = picker.render(80);
	picker[RELEASE_COMPONENT_RENDER_CACHE]();
	assert.equal(picker.lastFrame, undefined);
	assert.deepEqual(picker.render(80), large);
	picker.dispose();
	assert.equal(picker.lastFrame, undefined);
	assert.equal(picker.rows.length, 0);
});

test("multi-select fits the content column budget, and empty search reports once", () => {
	const options = menuOptions({ kind: "multiSelect", title: "pick", items: [
		{ id: "a", label: "a" + "中文".repeat(50), selected: false },
		{ id: "b", label: "短", selected: false },
	], enableSearch: true }, 16);
	options.theme = theme;
	const panel = createMenuScreenComponent(options);
	for (const width of [120, 40]) {
		const frame: string[] = panel.render(width);
		const row = frame.find(line => strip(line).startsWith("›"))!;
		assert.equal(visibleWidth(row), Math.min(width, 96));
		assert.ok(frame.every(line => strip(line).startsWith("─") || visibleWidth(line) <= Math.min(width, 96)));
		assert.ok(strip(row).trimEnd().endsWith("…"));
	}
	panel.handleInput("z");
	const empty = strip(panel.render(40).join("\n"));
	assert.equal(empty.match(/无匹配/g)?.length, 1);
	assert.doesNotMatch(empty, /勾选/);
	panel.dispose();
});

test("settings cursor motion preserves the current search result", () => {
	const options = menuOptions({ kind: "settings", title: "settings", items: ["m0", "m1"].map(label =>
		({ label, id: label, values: ["yes", "no"], currentValue: "yes" })), enableSearch: true }, 16);
	options.theme = theme;
	const menu = createMenuScreenComponent(options);
	menu.handleInput("m");
	menu.handleInput("down");
	for (const key of ["\x1b[D", "\x1b[C"]) {
		menu.handleInput(key);
		assert.match(strip(menu.render(40).join("\n")), /› .*m1/);
	}
	menu.dispose();
});
