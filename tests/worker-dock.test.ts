import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import subagent from "../packages/extensions/subagent/index.ts";
import { alphaSession } from "./helpers/alpha-session.ts";
import { visibleWidth, type TUI } from "@super-pi/tui";
import { BOARD_RECORDS } from "../packages/coding-agent/src/core/swarm/protocol.ts";
import { WorkerActivity } from "../packages/coding-agent/src/core/tasks/worker-activity.ts";
import { WorkerDock } from "../packages/coding-agent/src/modes/interactive/components/worker-dock.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme("dark");

function fixture(team = true) {
	const ui = { terminal: { rows: 24 }, overlay: false, renders: 0,
		requestRender() { this.renders++; }, hasOverlay() { return this.overlay; } };
	const dock = new WorkerDock(ui as unknown as TUI);
	const activity = new WorkerActivity(4);
	dock.bind(activity, team);
	return { dock, activity, ui };
}

test("slow model output identifies the member, distinguishes pauses and clears on recovery", t => {
	const { dock, activity: a } = fixture();
	t.after(() => dock.dispose());
	a.update("reader", "reader", "queued");
	a.update("reader", "", "working", true, undefined, undefined, undefined, "model\x1b[2J-a");
	const first = stripVTControlCharacters(dock.render(120)[0]);
	assert.match(first, /! .*reader 等待首个输出 · model-a/);
	a.update("reader", "", "working", true, undefined, undefined, undefined, "model-a", true);
	assert.match(dock.render(120)[0], /reader 输出暂停 · model-a/);
	a.update("reader", "", "working");
	assert.doesNotMatch(dock.render(120)[0], /! |输出|model-a/);
	assert.equal(a.running, 1);
	assert.equal(a.slow, 0);
});

test("team dock explains dependency, tool and route waits without changing execution counts", t => {
	const { dock, activity: a } = fixture();
	t.after(() => dock.dispose());
	for (const id of ["melon", "service", "rosa", "audit"]) {
		a.update(id, id, "queued");
		if (id !== "audit") a.update(id, id, "working");
	}
	a.update("audit", "", "queued", false, 0, undefined, "dependency");
	assert.match(dock.render(120)[0], /3\/4 工作中.*排队 1 · audit 等待前置任务/);
	const now = performance.now();
	t.mock.method(performance, "now", () => now);
	a.setToolWait("file", 2, now - 12000, "edit", "rosa");
	const held = dock.render(120);
	assert.match(held[0], /3\/4 已启动.*工具排队 2.*等待文件操作.*排队 1/);
	assert.match(held[1], /rosa edit 已等 00:12/);
	assert.equal(dock.render(120), held);
	a.setToolWait("command", 5, now - 12000, "read", "rosa", "melon", "bash");
	const command = dock.render(120);
	assert.match(command[0], /工具排队 5.*melon.*bash/);
	assert.match(command[1], /rosa read 已等 00:12/);
	assert.equal(dock.render(120), command);
	a.setToolWait("command", 5, now - 12000, "read", "rosa", "service", "powershell");
	assert.match(dock.render(120)[0], /service.*powershell/);
	a.setToolWait("read", 1, now, "find", "service");
	assert.equal(a.commandOwner, undefined);
	assert.equal(a.commandTool, undefined);
	assert.match(dock.render(120)[0], /等待读取结束/);
	assert.match(dock.render(120)[1], /service find 已等 00:00/);
	a.setToolWait();
	a.update("audit", "", "queued", false, 0, undefined, "route");
	assert.match(dock.render(120)[0], /audit 模型并发已满/);
	a.update("audit", "", "review");
	assert.doesNotMatch(dock.render(120)[0], /等待|并发已满/);
});

test("dock shares a single clock, reuses stream frames and idles under overlays and at rest", t => {
	let now = 0;
	const clock = t.mock.method(performance, "now", () => now);
	t.mock.timers.enable({ apis: ["setInterval"] });
	const { dock, activity: a, ui } = fixture();
	t.after(() => dock.dispose());
	for (const name of ["A", "B", "C", "D"]) a.update(name, name, "queued");
	a.update("A", "A", "working");
	a.update("B", "B", "review");
	a.update("C", "C", "repair");
	const first = dock.render(120);
	assert.match(first[0], /3\/4 工作中.*排队 1/);
	assert.match(first[1], /A 工作.*B 审查.*\+1/);
	assert.ok(dock.timed);
	ui.renders = 0;
	const reads = clock.mock.callCount();
	for (let i = 0; i < 5000; i++) assert.equal(dock.render(120), first);
	assert.equal(clock.mock.callCount(), reads);
	now = 4999; t.mock.timers.tick(4999);
	assert.equal(ui.renders, 0);
	now++; t.mock.timers.tick(1);
	assert.equal(ui.renders, 1);
	assert.match(dock.render(120)[1], /00:05/);
	now += 5000;
	assert.match(dock.render(110)[0], /00:10/);
	t.mock.timers.tick(5000);
	assert.equal(ui.renders, 1);
	now += 5000; t.mock.timers.tick(5000);
	assert.equal(ui.renders, 2);
	now = 300000; dock.render(120);
	now += 14999; t.mock.timers.tick(14999);
	assert.equal(ui.renders, 2);
	now++; t.mock.timers.tick(1);
	assert.equal(ui.renders, 3);
	ui.overlay = true; dock.render(120);
	assert.equal(dock.timed, false);
	ui.overlay = false; dock.render(120);
	assert.equal(dock.timed, true);
	dock.suspend();
	assert.equal(dock.timed, false);
	dock.resume(); dock.render(120);
	assert.equal(dock.timed, true);
	ui.terminal.rows = 6;
	assert.deepEqual(dock.render(120), [""]);
	assert.equal(dock.timed, false);
	ui.terminal.rows = 24;
	for (let w = 1; w < 120; w++) for (const line of dock.render(w)) assert.ok(visibleWidth(line) <= w, String(w));
	for (const name of ["A", "B", "C", "D"]) a.update(name, name, "waiting");
	assert.equal(dock.timed, false);
	assert.deepEqual(dock.render(120), []);
	a.pause();
	assert.match(dock.render(120)[0], /自动汇报暂停/);
	a.close();
	assert.deepEqual(dock.render(120), [""]);
	assert.equal(a.changed, undefined);
});

test("finished workers collapse the dock and a new assignment brings it back", t => {
	const { dock, activity: a } = fixture();
	t.after(() => dock.dispose());
	for (const id of ["a", "b", "c", "d"]) {
		a.update(id, id, "queued");
		a.update(id, "", "working");
	}
	a.setResident(4);
	assert.match(dock.render(120)[0], /4\/4 工作中.*驻留 4/);
	for (const id of ["a", "b", "c"]) {
		a.setResident(a.resident - 1);
		a.update(id, "", "done");
	}
	assert.match(dock.render(120)[0], /1\/1 工作中.*驻留 1.*完成 3/);
	a.setResident(0);
	a.update("d", "", "done");
	const idle = dock.render(120);
	assert.deepEqual(idle, []);
	assert.equal(dock.timed, false);
	assert.equal(dock.render(120), idle);
	assert.equal(dock.render(16), idle);
	a.setCoverage(2, 2, 0, 1);
	const facts = dock.render(120);
	assert.match(facts[0], /上次覆盖 2\/2.*待补审 1.*验收待确认/);
	assert.equal(a.setCoverage(2, 2, 0, 1), false);
	assert.equal(dock.render(120), facts);
	assert.equal(dock.timed, false);
	a.setResident(1);
	a.setCoverage(BOARD_RECORDS, BOARD_RECORDS, 1);
	assert.ok(dock.render(22)[0].includes(`上次覆盖 ${BOARD_RECORDS}/${BOARD_RECORDS}`));
	assert.match(dock.render(120)[0], /验收待确认.*驻留 1/);
	a.setResident(0);
	a.begin();
	assert.equal(a.coverage, undefined);
	assert.match(dock.render(120)[0], /团队 · 已开启/);
});

test("the Swarm dock counts currently sleeping members separately from task completions", t => {
	const { dock, activity: a } = fixture();
	t.after(() => dock.dispose());
	for (const id of ["live", "sleep", "old"]) a.update(id, id, "queued");
	a.update("live", "", "working");
	a.update("sleep", "", "sleeping");
	a.update("old", "", "done");
	assert.match(dock.render(120)[0], /当前休眠 1.*累计完成 1/);
	a.update("sleep", "", "queued");
	assert.doesNotMatch(dock.render(120)[0], /休眠/);
	a.update("sleep", "", "working");
	a.update("sleep", "", "done");
	assert.match(dock.render(120)[0], /累计完成 2/);
	a.begin();
	assert.match(dock.render(120)[0], /1\/1 工作中/);
	assert.doesNotMatch(dock.render(120)[0], /休眠|完成/);
});

test("queued dependencies and checks stay neutral while concurrent blockers show safe reasons", t => {
	const { dock, activity: a } = fixture();
	t.after(() => dock.dispose());
	for (const id of ["review", "audit", "worker", "author"]) a.update(id, id, "queued");
	a.update("worker", "", "working");
	a.update("author", "", "working");
	a.update("review", "", "blocked", false, 1000, "verification");
	a.check(1, false);
	a.update("audit", "", "queued", false, 1000, undefined, "dependency");
	assert.match(dock.render(160)[0], /● 团队 2\/3 工作中 · 待验证 1.*排队 1 · audit 等待前置任务/);
	a.update("author", "", "blocked", false, 1000, "worker", undefined, "配置\x1b[2J超出范围\n\u202e");
	const mixed = dock.render(160)[0];
	assert.match(mixed, /! 团队 .*阻塞 1 · author 配置超出范围 · 待验证 1/);
	assert.doesNotMatch(mixed, /\x1b\[2J|\u202e|\n/);
	a.update("author", "", "waiting");
	assert.doesNotMatch(dock.render(160)[0], /!|阻塞|超出/);
	a.update("worker", "", "failed");
	assert.match(dock.render(160)[0], /! 团队 .*失败 1.*待验证 1/);
});

test("dock distinguishes failed attempts, accepted replacements and completed recovery", t => {
	const { dock, activity: a } = fixture();
	t.after(() => dock.dispose());
	for (const id of ["first", "second"]) a.update(id, id, "queued");
	a.update("first", "", "failed", false, 0, undefined, undefined, "HTTP 502");
	a.update("second", "", "working");
	assert.match(dock.render(120)[0], /! 团队 1\/1 工作中 · 失败 1 · first HTTP 502/);
	a.update("first", "", "reassigned");
	assert.match(dock.render(120)[0], /● 团队 1\/1 工作中 · 已接管 1/);
	a.update("second", "", "waiting");
	assert.match(dock.render(120)[0], /○ 团队 · 已接管 1/);
	a.update("first", "", "recovered");
	assert.deepEqual(dock.render(120), []);
	a.update("second", "", "working");
	assert.match(dock.render(120)[0], /● 团队 1\/1 工作中.*已恢复 1/);
	a.update("second", "", "failed");
	assert.match(dock.render(120)[0], /! 团队 · 失败 1/);
	a.begin();
	assert.equal(a.rows.size, 0);
});

test("idle dock only shows outstanding decisions with a safe member label and the cause", t => {
	const { dock, activity: a } = fixture();
	t.after(() => dock.dispose());
	for (const id of ["old", "finished", "asleep", "reader"]) a.update(id, id + "\u001b[32m\n\u202e", "queued");
	a.update("old", "", "done");
	a.update("finished", "", "done");
	a.update("asleep", "", "sleeping");
	a.update("reader", "", "blocked", false, 1000, "context_limit");
	const alert = dock.render(90);
	assert.match(alert[0], /! 团队 · 阻塞 1 · reader 上下文已满/);
	assert.doesNotMatch(alert[0], /完成|驻留|休眠|\n|\u202e/);
	assert.equal(dock.render(90), alert);
	assert.equal(dock.timed, false);
	a.update("reader", "", "blocked", false, 1000, "approval");
	assert.match(dock.render(90)[0], /reader 等待审批/);
	a.update("reader", "", "sleeping");
	assert.deepEqual(dock.render(90), []);
	a.update("reader", "", "queued");
	a.update("reader", "", "working");
	assert.match(dock.render(90)[0], /1\/1 工作中/);
	a.update("reader", "", "failed");
	assert.match(dock.render(90)[0], /失败 1/);
});

test("the real session mounts one shared dock above the editor and releases it on stop", async t => {
	const f = await alphaSession({ mediaReader: true, permissionMode: "host-write", extensions: [subagent] });
	t.after(() => f.release());
	await f.mode.init();
	const ui = f.internal;
	const activity = f.session.resourceLoader.getExtensions().runtime.nativeTasks!.subagentActivity()!;
	assert.ok(activity?.changed, "bundled subagent and native tasks share an observer");
	const screen = async () => {
		ui.renderer.renderNow();
		await ui.renderer.flushTerminalFrames();
		return stripVTControlCharacters(ui.renderer.previousScreen.join("\n"));
	};
	ui.editor.setText("input-marker");
	activity.update("job", "research", "queued");
	activity.update("job", "research", "working");
	assert.match(await screen(), /子代理 1\/1 工作中.*research 工作.*input-marker/s);
	assert.equal(ui.workerDock.timed, true);
	activity.update("job", "research", "done");
	assert.doesNotMatch(await screen(), /子代理 1\/1/);
	assert.equal(ui.workerDock.timed, false);
	const open = ui.defaultEditor.onSubmit("/swarm");
	await tick();
	assert.match(ui.extensionSelector.render(100).join("\n"), /开启团队/);
	ui.extensionSelector.handleInput("\r");
	await open;
	assert.equal(activity.changed, undefined);
	const team = f.session.interactiveSwarm!;
	team.activity.update("job", "author", "queued");
	team.activity.update("job", "author", "working");
	assert.match(await screen(), /团队 1\/1 工作中.*author 工作/s);
	let confirmations = 0;
	t.mock.method(ui, "showExtensionConfirm", async (_title: string, text: string) => {
		assert.match(text, /团队.*不会自动续跑/);
		confirmations++;
		return false;
	});
	t.mock.method(process, "exit", () => { throw Error("cancelled quit must stay in the TUI"); });
	await ui.shutdown();
	assert.equal(confirmations, 1);
	assert.equal(f.session.interactiveSwarm, team);
	await ui.defaultEditor.onSubmit("/swarm stop");
	assert.equal(ui.workerDock.timed, false);
	assert.ok(activity.changed);
	assert.equal(team.activity.changed, undefined);
	assert.doesNotMatch(await screen(), /author 工作/);
});

test("subagent bursts release old rows and listeners on unbind", async () => {
	const { dock, activity: a } = fixture(false);
	a.update("1", "Alice\n\x1b[31m", "queued");
	a.update("1", "", "working");
	const weak = new WeakRef(a.rows.get("1")!);
	assert.doesNotMatch(dock.render(120)[1], /\n|\x1b\[31m/);
	a.update("1", "", "done");
	assert.deepEqual(dock.render(120), [""]);
	assert.equal(dock.timed, false);
	for (let i = 2; i < 1000; i++) {
		a.update(String(i), "worker", "queued");
		a.update(String(i), "", "done");
		assert.ok(a.rows.size <= 4);
	}
	a.begin();
	assert.equal(a.rows.size, 0);
	dock.dispose();
	assert.equal(a.changed, undefined);
	if (global.gc) {
		for (let i = 0; i < 3; i++) { await tick(); global.gc(); }
		assert.equal(weak.deref(), undefined);
	}
});
