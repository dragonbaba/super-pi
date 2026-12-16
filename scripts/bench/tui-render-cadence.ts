import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { TuiBase } from "../../packages/tui/src/tui.ts";
import { FakeTerminal } from "../../tests/helpers/runtime-instrumentation.ts";

// Paced source independent of render count. Catch up all missed deliveries after a stall.
const deliveries = 400;
const periodMs = 5;
const workMs = process.argv.includes("--cheap") ? 1 : 24;

class CadenceTui extends TuiBase {
	readonly mode = "regular" as const;
	received = 0;
	nextDue = 0;
	maxGapMs = 0;
	peakHeap = 0;
	protected doRender(): void {
		const now = performance.now();
		this.maxGapMs = Math.max(this.maxGapMs, now - this.nextDue);
		this.nextDue = now;
		while (performance.now() - now < workMs) { /* synthetic synchronous rendering */ }
		this.writeTerminalFrame(String(this.received), 1);
		this.peakHeap = Math.max(this.peakHeap, process.memoryUsage().heapUsed);
	}
}

globalThis.gc?.();
const baseline = process.memoryUsage().heapUsed;
const terminal = new FakeTerminal();
const tui = new CadenceTui(terminal);
const cpu = process.cpuUsage();
const start = performance.now();
tui.nextDue = start;
while (tui.received < deliveries) {
	const due = Math.min(deliveries, Math.floor((performance.now() - start) / periodMs) + 1);
	while (tui.received < due) {
		tui.received++;
		tui.requestRender();
	}
	if (due < deliveries) await wait(Math.max(1, start + due * periodMs - performance.now()));
}
await tui.flushTerminalFrames();
const elapsedMs = performance.now() - start;
const cost = process.cpuUsage(cpu);
const frames = terminal.writes.length;
assert.equal(terminal.writes.at(-1), String(deliveries));
assert.ok(frames > 1);
for (let i = 1; i < frames; i++) assert.ok(Number(terminal.writes[i]) > Number(terminal.writes[i - 1]));
await tui.dispose();
const queue = tui.getTerminalFrameQueueSnapshot();
assert.equal(queue.pendingRenderIntents + queue.pendingFrames + queue.activeWrites, 0);
terminal.writes.length = 0;
globalThis.gc?.();
console.log(JSON.stringify({
	deliveries, workMs, frames, elapsedMs, cpuMs: (cost.user + cost.system) / 1000,
	maxGapMs: tui.maxGapMs, peakHeapDelta: tui.peakHeap - baseline, liveHeapDelta: process.memoryUsage().heapUsed - baseline,
}));
