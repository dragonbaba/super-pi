// Runs inside a fresh scoring copy. Exercise extension callbacks through the existing public arguments.
import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import { Text } from "../packages/tui/src/components/text.ts";
import { ToolExecutionComponent } from "../packages/coding-agent/src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import * as lifecycle from "../packages/coding-agent/src/core/tools/tool-render-lifecycle.ts";
import { optIn } from "../scripts/bench/opt-in.mjs";

initTheme("dark");
const borrowed = process.argv.includes("--custom");
const snapshots = [], refs = [];
const results = new WeakSet(), optionsSeen = new WeakSet();
let entered = false, calls = 0, nesting = 0, stable = false, fresh = 0, error;
function renderResult(result, options, _theme, context) {
	const value = result.details.value;
	calls++;
	if (value === "outer" && !entered) {
		entered = true;
		nesting++;
		context.refreshResult();
		nesting--;
		if (result.details?.value !== value || options.isPartial !== true) error = "lost outer input";
	}
	if (value === "fault") throw Error("controlled renderer exception");
	if (!borrowed && value === "one") snapshots.push({ result, options });
	if (!nesting) {
		if (stable && (!results.has(result) || !optionsSeen.has(options))) fresh++;
		results.add(result);
		optionsSeen.add(options);
	}
	return new Text(value, 0, 0);
}
const definition = { renderResult };
if (borrowed) assert.equal(optIn(definition, lifecycle), true);
const tool = new ToolExecutionComponent("read", "probe", {}, { rendererOverride: true }, definition,
	{ requestRender() {} }, process.cwd());
function update(value, partial = false) {
	const message = { content: [{ type: "text", text: "fallback" }], details: { value } };
	if (value === "fault" || value === "outer") refs.push(new WeakRef(message.details), new WeakRef(message.content));
	tool.updateResult(message, partial);
	return message;
}
update("outer", true);
assert.equal(calls, 2);
assert.equal(error, undefined);
assert.match(tool.render(100).join(" "), /outer/);
update("fault");
assert.match(tool.render(100).join(" "), /fallback/);
let first = update("one", true);
update("one");
update("recovered");
assert.match(tool.render(100).join(" "), /recovered/);
function checkSnapshots(first) {
	assert.equal(snapshots.length, 2);
	const [a, b] = snapshots;
	assert.notEqual(a.result, b.result);
	assert.notEqual(a.options, b.options);
	assert.equal(a.result.details.value, "one");
	assert.equal(a.options.isPartial, true);
	a.result.content = [];
	a.options.expanded = true;
	assert.equal(first.content[0].text, "fallback");
	assert.equal(b.options.expanded, false);
}
if (borrowed) {
	for (let i = 0; i < 100; i++) update("warm", true);
	stable = true;
	const before = calls;
	for (let i = 0; i < 2000; i++) update("stable-" + i, true);
	stable = false;
	assert.equal(calls - before, 2000);
	assert.match(tool.render(100).join(" "), /stable-1999/);
	// Replacing an opted-in callback with a legacy callback must restore snapshot semantics.
	definition.renderResult = (result, options) => {
		snapshots.push({ result, options });
		return new Text(result.details.value, 0, 0);
	};
	first = update("one", true);
	update("two");
}
checkSnapshots(first);
for (let i = 0; i < 3; i++) { await turn(); globalThis.gc(); }
const retained = refs.filter(ref => ref.deref() !== undefined).length;
assert.match(tool.render(100).join(" "), borrowed ? /two/ : /recovered/);
console.log(JSON.stringify({ retained, fresh: borrowed ? fresh : undefined, calls }));
