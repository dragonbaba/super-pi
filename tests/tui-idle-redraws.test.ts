import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { TUI } from "@super-pi/tui";
import { WorkingStatusIndicator } from "../packages/coding-agent/src/modes/interactive/components/status-indicator.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

test("working indicator animates only while active and stops on replacement or disposal", t => {
	initTheme("dark");
	t.mock.timers.enable({ apis: ["setInterval"] });
	let requests = 0;
	const ui = { requestRender() { requests++; } } as TUI;
	const indicator = new WorkingStatusIndicator(ui, "working");
	t.after(() => indicator.dispose());
	const before = requests;
	for (let i = 0; i < 25; i++) t.mock.timers.tick(80);
	assert.equal(requests - before, 25);
	indicator.setIndicator({ frames: ["fixed"] });
	const fixed = requests;
	t.mock.timers.tick(2000);
	assert.equal(requests, fixed);
	indicator.setIndicator();
	t.mock.timers.tick(80);
	assert.equal(requests, fixed + 2);
	indicator.dispose();
	t.mock.timers.tick(2000);
	assert.equal(requests, fixed + 2);
});

test("statusline polls git without unchanged redraws and ticks only a fitted, changed minute", async t => {
	const { registerStatusline } = await import(new URL("../packages/statusline/dist/statusline.js", import.meta.url).href);
	const { settingsFilePath } = await import(new URL("../packages/statusline/dist/settings.js", import.meta.url).href);
	const fixture = createOwnedTaskFixture("statusline-clock-");
	const root = fixture.root;
	const previous = process.env.SP_CODING_AGENT_DIR;
	process.env.SP_CODING_AGENT_DIR = root;
	const hooks = new Map();
	let requests = 0, polls = 0, branch = "main", stdout = "## main";
	let notify: (() => void) | undefined;
	let footer: { render(width: number): string[]; dispose(): void } | undefined;
	t.after(() => {
		footer?.dispose();
		if (previous === undefined) delete process.env.SP_CODING_AGENT_DIR;
		else process.env.SP_CODING_AGENT_DIR = previous;
		fixture.cleanup();
	});
	t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1000 });
	const intervals = t.mock.method(globalThis, "setInterval");
	const statuses = new Map();
	const ctx = { mode: "tui", cwd: root, sessionManager: {}, isProjectTrusted: () => false,
		ui: { setStatus() {}, notify() {}, setFooter(factory?: Function) {
			footer?.dispose();
			footer = factory?.({ requestRender() { requests++; } }, {}, {
				getGitBranch: () => branch, getExtensionStatuses: () => statuses,
				onBranchChange(callback: () => void) { notify = callback; return () => { notify = undefined; }; },
			});
		} } };
	registerStatusline({ on: (name: string, cb: Function) => hooks.set(name, cb),
		async exec() { polls++; return { code: 0, stdout }; }, getThinkingLevel: () => "off" });
	mkdirSync(join(root, "config"), { recursive: true });
	async function install(segments: string[]) {
		writeFileSync(settingsFilePath(root), JSON.stringify({ segments }));
		hooks.get("session_start")({}, ctx);
		await settle();
		requests = 0;
	}
	async function tick() { t.mock.timers.tick(30_000); await settle(); }
	await install(["branch", "line_break", "time"]);
	const first = footer!.render(120);
	hooks.get("tool_execution_end")({ toolName: "edit" }, ctx);
	hooks.get("tool_execution_end")({ toolName: "codemode" }, ctx);
	assert.equal(requests, 0, "tool completion alone cannot repaint the branch");
	t.mock.timers.tick(250);
	await settle();
	assert.equal(polls, 2, "the two completions share one Git check");
	assert.equal(requests, 0, "a post-tool Git poll with unchanged state stays quiet");
	t.mock.timers.tick(30_000 - 250);
	await settle();
	assert.equal(polls, 3);
	assert.equal(requests, 0, "same minute and clean branch");
	await tick();
	assert.equal(requests, 1);
	assert.notDeepEqual(footer!.render(120), first);
	footer!.render(1);
	await tick(); await tick();
	assert.equal(requests, 1, "clock is hidden by width");
	footer!.render(120);
	await tick();
	assert.equal(requests, 1);
	t.mock.timers.tick(29_999);
	footer!.render(120);
	t.mock.timers.tick(1);
	await settle();
	assert.equal(requests, 1, "an input frame already refreshed this minute");
	await install(["branch", "time"]);
	assert.match(footer!.render(15).join(""), /main/);
	await tick(); await tick();
	assert.equal(requests, 0, "a retained branch alone does not keep a removed time segment active");
	const stale = notify!;
	await install(["branch"]);
	stale();
	assert.equal(requests, 0, "retired branch callback must not invalidate the replacement");
	footer!.render(120);
	await tick();
	assert.equal(requests, 0);
	stdout += "\n?? new-file";
	await tick();
	assert.equal(requests, 1, "changed status triggers exactly one request");
	branch = "next";
	notify!();
	assert.match(footer!.render(120).join(""), /next/);
	await settle();
	assert.ok(requests >= 2);
	const clocks = intervals.mock.callCount();
	await install(["cwd"]);
	assert.equal(intervals.mock.callCount(), clocks, "static footer has no clock");
	const stopped = polls;
	await tick();
	assert.equal(requests, 0);
	assert.equal(polls, stopped);
	await install(["time"]);
	footer!.render(120);
	await tick();
	if (requests) footer!.render(120);
	await tick();
	assert.equal(requests, 1);
	hooks.get("session_shutdown")({}, ctx);
	await tick(); await tick();
	assert.equal(requests, 1);
	assert.equal(polls, stopped);
});
