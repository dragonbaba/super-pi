import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { releaseComponentRenderCaches, Spacer, type TUI } from "@super-pi/tui";
import { ToolExecutionComponent } from "../../packages/coding-agent/src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { measureSteps } from "./tui-baseline-metrics.ts";

initTheme("dark");
const sampling = process.argv.includes("--sample");
const flips = process.argv.includes("--long") ? 1000 : 80;
const ui = { requestRender() {} } as TUI;
const owners: (ToolExecutionComponent | Spacer)[] = [];
const outputs: string[][] = [];
let replaced = 0, rows = 0;
for (let i = 0; i < 200; i++) {
	const tool = i % 2 === 0
		? new ToolExecutionComponent("edit", String(i), {
			path: "example.ts", edits: [{ oldText: "one", newText: "two" }],
		}, {}, undefined, ui, process.cwd())
		: new ToolExecutionComponent("ask_user", String(i), { question: "中文，选择" + i }, {}, undefined, ui, process.cwd());
	owners.push(tool, new Spacer(1));
}
function paint(width: number): void {
	for (let i = 0; i < owners.length; i++) {
		const lines = owners[i]!.render(width);
		if (outputs[i] !== lines) replaced++;
		rows += lines.length;
		outputs[i] = lines;
	}
}
function hit(): void { paint(80); }
function flip(i: number): void { paint(80 + i % 2); }
function digest(): string { return createHash("sha256").update(JSON.stringify(outputs)).digest("hex"); }
for (let i = 0; i < 25; i++) hit();
const original = digest();
for (const [name, count, operation] of [["hit", 500, hit], ["flip", flips, flip]] as const) {
	replaced = rows = 0;
	const m = await measureSteps(count, operation, sampling);
	assert.equal(rows, count * 600);
	console.log(JSON.stringify({
		name, count, replaced, rows, original, digest: digest(),
		first: m.firstMs, p50: m.p50Ms, p95: m.p95Ms, cpu: m.cpuMs, gc: m.gcCount,
		peak: m.observedPeakHeapBytes, live: m.liveHeapDeltaBytes,
		bytesPerFrame: m.allocation && m.allocation.sampledBytes / count, top: m.allocation?.top[0]?.functionName,
	}));
}
const refs = outputs.map(lines => new WeakRef(lines));
outputs.length = 0;
for (const owner of owners) releaseComponentRenderCaches(owner);
await nextTurn();
globalThis.gc!();
assert.equal(refs.filter(ref => ref.deref()).length, 0);
assert.equal(owners.length, 400);
