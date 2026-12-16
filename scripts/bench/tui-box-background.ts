import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { initTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { Box } from "../../packages/tui/src/components/box.ts";
import { releaseComponentRenderCaches } from "../../packages/tui/src/tui.ts";
import { measureSteps } from "./tui-baseline-metrics.ts";

initTheme("dark");
const sampling = process.argv.includes("--sample");
const boxes: Box[] = [];
let samples = 0, backgrounds = 0, rows = 0, width = 90;
function paint(text: string): string {
	if (text === "test") samples++;
	else backgrounds++;
	return theme.bg("toolPendingBg", text);
}
for (let i = 0; i < 500; i++) {
	const box = new Box(1, 1, paint, "invalidate");
	const lines = ["中文，【】" + i, "\x1b[31mHello\x1b[0m " + i];
	box.addChild({ render() { return lines; }, invalidate() {} });
	boxes.push(box);
}
function frame(): void {
	for (let i = 0; i < boxes.length; i++) rows += boxes[i]!.render(width).length;
}
function flip(i: number): void {
	width = 90 + i % 2;
	frame();
}
function digest(): string {
	const hash = createHash("sha256");
	for (const box of boxes) hash.update(JSON.stringify(box.render(width)));
	return hash.digest("hex");
}

for (let i = 0; i < 25; i++) frame();
const original = digest();
for (const [name, count, operation] of [["hit", 500, frame], ["flip", 80, flip]] as const) {
	samples = backgrounds = rows = 0;
	const m = await measureSteps(count, operation, sampling);
	assert.equal(rows, count * boxes.length * 4);
	assert.equal(backgrounds, name === "hit" ? 0 : (count - 1) * boxes.length * 4);
	console.log(JSON.stringify({
		name, count, samples, backgrounds, rows, original, digest: digest(),
		first: m.firstMs, p50: m.p50Ms, p95: m.p95Ms, cpu: m.cpuMs, gc: m.gcCount,
		peak: m.observedPeakHeapBytes, live: m.liveHeapDeltaBytes,
		bytesPerFrame: m.allocation && m.allocation.sampledBytes / count, top: m.allocation?.top[0]?.functionName,
	}));
}
const refs = boxes.map(box => new WeakRef((box as unknown as { cache: object }).cache));
for (const box of boxes) releaseComponentRenderCaches(box);
await nextTurn();
globalThis.gc!();
assert.equal(refs.filter(ref => ref.deref()).length, 0);
