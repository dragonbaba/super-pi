import assert from "node:assert/strict";
import test from "node:test";
import {
	Container, getCapabilities, releaseComponentRenderCaches, setCapabilities, Spacer, type TUI,
} from "@super-pi/tui";
import {
	ToolExecutionComponent, UNDISPATCHED_TOOL_CALL,
} from "../packages/coding-agent/src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme("dark");
const ui = { requestRender() {} } as TUI;

test("Spacer preserves loop counts, replaces changed output and releases cached rows", () => {
	const spacer = new Spacer();
	const first = spacer.render(20);
	assert.equal(spacer.render(60), first);
	for (const count of [0, -1, NaN, 1.5, 2, 4]) {
		spacer.setLines(count);
		const rows = spacer.render(20);
		assert.deepEqual(rows, Array(count > 0 ? Math.ceil(count) : 0).fill(""));
		assert.equal(spacer.render(20), rows);
	}
	assert.deepEqual(first, [""]);
	const before = spacer.render(20);
	releaseComponentRenderCaches(spacer);
	assert.notEqual(spacer.render(20), before);
	spacer.setLines(10_000);
	assert.notEqual(spacer.render(20), spacer.render(20));
});

function selfTool(child: Container) {
	return new ToolExecutionComponent("custom", "test", {}, {}, {
		renderShell: "self",
		renderCall() { return child; },
		renderResult(result, options) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			return { render() { return [text, options.isPartial ? "pending" : "done"]; }, invalidate() {} };
		},
	}, ui, process.cwd());
}

test("self rows compare mutable nested output, preserve past frames and handle failure, empty and oversize", () => {
	const child = new Container();
	const nested = new Container();
	child.addChild(nested);
	let calls = 0, fail = false;
	const lines = ["a", "b"];
	nested.addChild({ render() {
		calls++;
		if (fail) throw new Error("child failed");
		return lines;
	}, invalidate() {} });
	const tool = selfTool(child);
	const first = tool.render(80);
	assert.deepEqual(first, ["", "a", "b"]);
	assert.equal(tool.render(80), first);
	assert.equal(calls, 2);
	assert.notEqual(tool.render(81), first);
	assert.deepEqual(tool.render(80), first);
	lines[1] = "changed";
	assert.deepEqual(tool.render(80), ["", "a", "changed"]);
	lines.push("tail");
	assert.deepEqual(tool.render(80), ["", "a", "changed", "tail"]);
	assert.deepEqual(first, ["", "a", "b"]);
	lines.length = 1;
	const short = tool.render(80);
	assert.deepEqual(short, ["", "a"]);
	fail = true;
	assert.throws(() => tool.render(80), /child failed/);
	fail = false;
	assert.notEqual(tool.render(80), short);
	lines.length = 0;
	assert.deepEqual(tool.render(80), []);
	lines.push("z".repeat(600_000));
	assert.notEqual(tool.render(80), tool.render(80));
	lines.length = 160_000;
	lines.fill("z");
	assert.equal(tool.render(80).length, 160_001);
	assert.notEqual(tool.render(80), tool.render(80));
});

test("self rows reflect width, progress, invalidation, release and undispatched replacement", () => {
	class Custom extends Container {
		override render(width: number) { return [String(width)]; }
	}
	const tool = selfTool(new Custom());
	tool.updateResult({ content: [{ type: "text", text: "one" }] }, true);
	const first = tool.render(20);
	assert.deepEqual(first, ["", "20", "one", "pending"]);
	assert.equal(tool.render(20), first);
	tool.updateResult({ content: [{ type: "text", text: "two" }] });
	const final = tool.render(40);
	assert.deepEqual(final, ["", "40", "two", "done"]);
	tool.invalidate();
	const fresh = tool.render(40);
	assert.notEqual(fresh, final);
	releaseComponentRenderCaches(tool);
	assert.notEqual(tool.render(40), fresh);
	tool.updateResult(UNDISPATCHED_TOOL_CALL);
	assert.match(tool.render(40).join(""), /not executed/);
	tool.updateResult({ content: [{ type: "text", text: "again" }] });
	assert.deepEqual(tool.render(40), ["", "40", "again", "done"]);
});

test("image rows always render, including when self content is empty", () => {
	const previous = getCapabilities();
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	try {
		const empty = new Container();
		const tool = new ToolExecutionComponent("custom", "image", {}, {}, {
			renderShell: "self", renderCall() { return empty; }, renderResult() { return empty; },
		}, ui, process.cwd());
		tool.updateResult({ content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] });
		const image = tool.children.at(-1)!;
		let renders = 0;
		image.render = () => [String(++renders)];
		assert.deepEqual(tool.render(80), ["", "1"]);
		assert.deepEqual(tool.render(80), ["", "2"]);
		empty.addChild({ render() { return ["content"]; }, invalidate() {} });
		assert.deepEqual(tool.render(80), ["", "content", "content", "", "3"]);
		empty.clear();
		tool.setShowImages(false);
		assert.deepEqual(tool.render(80), []);
	} finally { setCapabilities(previous); }
});
