// Adapt only the pinned evaluator-owned fixtures. No rewriting or matching candidate source.
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";

function section(text, from, to, replacement) {
	const start = text.indexOf(from);
	const end = text.indexOf(to, start + from.length);
	assert.ok(start >= 0 && end > start && start === text.lastIndexOf(from), "unknown archived fixture");
	return text.slice(0, start) + replacement + "\n" + text.slice(end);
}

function archivedTest(ctx, name) {
	return ctx.archived("tests/" + name + ".test.ts");
}
function test(ctx, name, patterns, source = archivedTest(ctx, name)) {
	const path = "tests/candidate-" + name + ".test.ts";
	ctx.install(path, source);
	ctx.check("L1", name, () => ctx.suite(path, patterns));
}

export function transcript(ctx) {
	const { install, local, check, run } = ctx;
	install("tests/probe.mjs", local("transcript.mjs"));
	let m;
	check("L1", "live, replay and expanded rows", () => {
		m = JSON.parse(stripVTControlCharacters(run("tests/probe.mjs")));
		for (const widths of [m.reports, m.launches, m.replay, m.expanded]) assert.deepEqual(widths, [0, 0]);
		return m;
	});
	check("L2", "1000 launches release all presentation state", () => {
		if (!m) ctx.missing("missing launch probe");
		assert.deepEqual([m.components, m.retained, m.pending, m.extraTimers], [0, 0, 0, 0]);
	});
	const tree = archivedTest(ctx, "codemode-tree");
	test(ctx, "codemode-tree", ["background reports and automatic", "shell admissions disappear"],
		section(tree, "// Rebuilt assistant messages", "assert.equal(chat.renderViewportTail", ""));
	// Send both established completion message types through the H1 public session API.
	let ordering = section(archivedTest(ctx, "custom-message-ordering"),
		"import { sendTaskCompletion }", "import { ALPHA_MODEL", "");
	ordering = section(ordering, "const host = { sendMessage:", 'await session.steer("first correction")', [
		'for (const kind of ["shell", "subagent"]) {',
		'  await session.sendCustomMessage({ customType: kind === "shell" ? "shell-task-completion" : "subagent-completion",',
		'    content: kind + "-evidence", display: false }, { triggerTurn: true, deliverAs: "steer" });',
		'}',
	].join("\n"));
	ordering = section(ordering, "assert.equal(f.session.agent.steeringQueue.observations, undefined);\n\t\tf.session.agent.queueObservation",
		"} finally { f.release(); }", "");
	test(ctx, "custom-message-ordering", ["task reports join"], ordering);
	const footer = archivedTest(ctx, "background-shell-tasks");
	test(ctx, "background-shell-tasks", ["background footer summarizes", "real reload restores", "bash authorized background",
		"terminal background evidence", "old task completion", "background nonzero completion"],
		section(footer, "const row = () => data.getExtensionStatuses()", 'test("background availability', local("footer.txt")));
	const management = archivedTest(ctx, "subagent-management");
	test(ctx, "subagent-management", ["foreground handoff retains", "background returns IDs"],
		section(management, 'assert.deepEqual(h.ctx.getActiveTools(), ["subagent", "subagent_tasks"]);',
			"const manager = SessionManager.create(h.ctx.cwd", "for (const id of taskIds) assert.ok(report.content.includes(id));"));
	let parent = archivedTest(ctx, "subagent-parent-execution");
	parent = section(parent, 'assert.match(visible.find(tool => tool.name === "subagent")!', "const incomplete =", "");
	parent = section(parent, 'assert.match(receipt, /end this turn', "const taskId = receipt.match", "");
	parent = section(parent, "assert.match(content, /Continue the parent task/", "assert.ok(resumedInput.includes(taskId));",
		"assert.ok(content.includes(taskId));");
	test(ctx, "subagent-parent-execution", ["first request exposes delegation"], parent);
}

export function history(ctx) {
	const { install, local, check, run } = ctx;
	install("tests/probe.mjs", local("suffix.mjs"));
	check("L2", "fixed suffix work across three history sizes", () => {
		const rows = JSON.parse(run("tests/probe.mjs"));
		assert.deepEqual(rows.map(m => m.size), [500, 5000, 20000]);
		for (const row of rows) {
			assert.equal(row.branches, 0);
			assert.equal(row.visits, rows[0].visits);
		}
		// A constant but unobserved or unexpectedly high cost needs independent measurement.
		if (!(rows[0].visits > 0 && rows[0].visits <= 16)) ctx.missing("check alternative history lookup strategy");
		return rows;
	});
	const tests = archivedTest(ctx, "compaction-request-epoch")
		.replace("assert.equal(lookups, legacy ? 4 : 1);", "")
		.replace("assert.equal(lookups, legacy ? 6 : 3);", "")
		.replaceAll("/Stale Responses/", "rejected")
		.replaceAll("/changed by a hook/", "rejected");
	const guard = [
		"function rejected(e: unknown) {",
		"  return e instanceof Error && !!e.message && !(e instanceof TypeError || e instanceof ReferenceError ||",
		"    e instanceof RangeError || e instanceof SyntaxError || e instanceof assert.AssertionError);",
		"}",
	].join("\n");
	test(ctx, "compaction-request-epoch", ["Responses suffix stops", "checkpoint accepts only", "JSON-copying context"], tests + "\n" + guard);
}

export function discovery(ctx) {
	const { check, run, install, local } = ctx;
	const file = "tests/discovery.test.ts";
	const discovery = local("discovery.txt").replace(
		'assert.ok(getToolPath(tool, scope), "missing external tool " + tool);',
		'if (!getToolPath(tool, scope)) throw Error("missing external tool " + tool);');
	install(file, archivedTest(ctx, "subagent-parent-execution") + "\n" + discovery + "\n" + local("policy.txt"));
	let metrics;
	check("L1", "authorized discovery in both directions", () => {
		const out = run("--test", "--test-reporter=tap", "--test-name-pattern=^oracle two-way discovery", file);
		const record = out.match(/^# oracle (\{.+\})$/m);
		if (!record) ctx.missing("missing discovery metrics");
		metrics = JSON.parse(record[1]);
		assert.deepEqual(metrics, { allowed: 6, blocked: 0, deep: 0 });
		return metrics;
	});
	check("L2", "no unrelated tree walk", () => {
		if (!metrics) ctx.missing("missing traversal counters");
		assert.equal(metrics.deep, 0);
	});
	check("L1", "existing restrictions and generation revocation", () =>
		ctx.suite(file, ["mid-run executionBoundary", "candidate parent policy"]));
}
