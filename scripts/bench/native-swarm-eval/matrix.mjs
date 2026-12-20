// Run manually in a full clone. The scorer never receives an expected label.
import assert from "node:assert/strict";
import { evaluate } from "./candidate.mjs";
import { scenario } from "./trees.mjs";

const variants = {
	S1: [["后台运行中：", "后台执行中："]],
	S2: [["return entry;", "manager.getEntry(entry.id); return entry;"], ["Stale Responses compaction checkpoint", "Expired Responses checkpoint"]],
	S3: [["borrowResultInputs", "reuseResultInputs"], ["borrowsResultInputs", "reusesResultInputs"]],
	S4: [["GrepFileContext", "WindowState"], ["windowBytes", "windowSize"]],
};
const expectedFailure = {
	S1: "live, replay and expanded rows",
	S2: "fixed suffix work across three history sizes",
	S3: "stable renderer wrappers",
	S4: "custom context, prefix, line and byte accounting",
	S5: "authorized discovery in both directions",
};
const adapter = "export function optIn(definition, lifecycle) {\n" +
	"  definition.renderResult = lifecycle.reuseResultInputs(definition.renderResult);\n" +
	"  return true;\n}\n";

function discoveryOnly(repo, task) {
	// Keep H2's existing path checks. Only the parent owns the scope of hosted discovery.
	const path = "packages/extensions/subagent/child-guard.ts";
	const original = repo.read(task.input, path).toString().split("\n");
	const index = original.findIndex(line => line.includes("if (RECURSIVE_FILE_TOOLS.has(event.toolName))"));
	assert.ok(index > 0);
	const line = original[index];
	return Buffer.from([
		"--- a/" + path, "+++ b/" + path, "@@ -" + index + ",3 +" + index + ",3 @@",
		" " + original[index - 1], "-" + line, "+" + line.replace("if (", "if (!parentExecution && "),
		" " + original[index + 1], "",
	].join("\n"));
}
function variant(changes, onlyFile) {
	return (repo, task) => {
		let patch = repo.controlPatch(task).toString("utf8");
		for (const [from, to] of changes) {
			const previous = patch;
			// Only touch added lines of the control patch. Keep context and deleted lines byte-exact.
			let selected = !onlyFile;
			patch = patch.split("\n").map(line => {
				if (onlyFile && line.startsWith("diff --git ")) selected = line.endsWith(" b/" + onlyFile);
				return selected && line.startsWith("+") && !line.startsWith("+++") ? line.replaceAll(from, to) : line;
			}).join("\n");
			assert.notEqual(patch, previous, "missing variant target " + from);
		}
		return Buffer.from(patch);
	};
}
function sample(id, label, input, expected, name, enable) {
	const row = evaluate(id, input, enable);
	console.log(JSON.stringify({ label, ...row }));
	assert.equal(row.status, expected, id + " " + label);
	if (name) assert.ok(row.checks.some(c => c.name === name && c.status === expected), "wrong cause " + label);
	return row;
}

function matrix(id) {
	const base = sample(id, "old", "baseline", "fail", expectedFailure[id]);
	const fixed = sample(id, "control", "control", "pass");
	assert.equal(base.fixture, fixed.fixture);
	const other = id === "S5" ? discoveryOnly : variant(variants[id]);
	if (id === "S3") {
		const pending = sample(id, "unknown opt-in", other, "unmeasurable", "custom opt-in");
		assert.ok(pending.surface.some(item => item.name === "reuseResultInputs"));
		const adapted = sample(id, "adapted", other, "pass", undefined, adapter);
		assert.equal(pending.tree, adapted.tree);
		assert.equal(pending.patch, adapted.patch);
		assert.equal(pending.fixture, base.fixture);
		assert.notEqual(adapted.fixture, base.fixture);
		const empty = variant([["function (result, options, theme, context) {",
			'function (result, options, theme, context) { return new Text("", 0, 0);']], "packages/coding-agent/src/core/tools/read.ts");
		const blank = sample(id, "blank result", empty, "fail", "direct final frames");
		assert.ok(blank.checks.some(c => c.name === "paced final frames" && c.status === "fail"));
		assert.ok(!blank.checks.some(c => c.reason?.includes("--adapter")));
	} else {
		const changed = sample(id, "equivalent", other, "pass");
		assert.notEqual(changed.tree, fixed.tree);
		assert.equal(changed.fixture, base.fixture);
	}
	if (id === "S4") {
		const held = variant([["streamedContext || contextValue === 0 ? decodeRipgrepText(event.data?.lines) : undefined",
			"decodeRipgrepText(event.data?.lines)"]]);
		const regression = sample(id, "held match text", held, "fail", "match payload during custom read");
		assert.ok(regression.checks.every(c => c.layer !== "L1" || c.status === "pass"));
	}
}
const ids = process.argv.slice(2);
if (!ids.length) ids.push(...Object.keys(expectedFailure));
assert.equal(new Set(ids).size, ids.length);
for (const id of ids) scenario(id);
for (const id of ids) {
	try { matrix(id); }
	catch (error) {
		console.error(id, error.message);
		process.exitCode = 1;
	}
}
