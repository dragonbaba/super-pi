// Drive the installed time-only footer with 30-second ticks. Keep the last
// submitted frame, then verify every tick separately from allocation sampling.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createOwnedTaskFixture } from "../../tests/helpers/owned-task-fixture.ts";
import { measureSteps } from "./tui-baseline-metrics.ts";
import { registerStatusline } from "../../packages/statusline/dist/statusline.js";

const sample = process.argv.includes("--sample");
const fixture = createOwnedTaskFixture("statusline-idle-");
const root = fixture.root;
const previous = process.env.SP_CODING_AGENT_DIR;
const originalNow = Date.now, install = globalThis.setInterval, clear = globalThis.clearInterval;
let now = 1000, tick, footer, paints = 0, width = 180, output;
const hooks = new Map(), statuses = new Map();
const ui = {
	setStatus() {}, notify() {},
	setFooter(factory) {
		footer?.dispose();
		footer = factory?.({ requestRender: paint }, {}, {
			onBranchChange: () => () => {}, getExtensionStatuses: () => statuses, getExtensionStatusRevision: () => 1,
		});
	},
};
const ctx = { mode: "tui", cwd: root, sessionManager: {}, isProjectTrusted: () => false, ui };
function paint() { paints++; output = footer.render(width); }
function step() { now += 30_000; tick(); }
function active() { now += 40; paint(); }
function release() {
	const refs = [new WeakRef(tick), new WeakRef(footer)];
	hooks.get("session_shutdown")({}, ctx);
	assert.equal(tick, undefined);
	assert.equal(footer, undefined);
	return refs;
}
try {
	process.env.SP_CODING_AGENT_DIR = root;
	mkdirSync(join(root, "config"), { recursive: true });
	writeFileSync(join(root, "config", "pi-statusline.json"), JSON.stringify({ segments: ["time"] }));
	Date.now = () => now;
	globalThis.setInterval = (cb, delay) => {
		assert.equal(delay, 30_000);
		assert.equal(tick, undefined);
		tick = cb;
		return cb;
	};
	globalThis.clearInterval = cb => { assert.equal(cb, tick); tick = undefined; };
	registerStatusline({ on(name, cb) { hooks.set(name, cb); }, getThinkingLevel: () => "off" });
	hooks.get("session_start")({}, ctx);
	// Measure active rendering first so missed idle frames cannot change its warmup.
	for (const [name, columns, op] of [["active", 180, active], ["clock", 180, step], ["hidden", 1, step]]) {
		width = columns;
		now = 1000;
		paint();
		for (let i = 0; i < 1000; i++) active();
		paints = 0;
		const m = await measureSteps(2000, op, sample);
		const renders = paints;
		const hash = createHash("sha256");
		now = 1000;
		paint();
		for (let i = 0; i < 2000; i++) {
			op();
			const actual = JSON.stringify(output);
			assert.equal(actual, JSON.stringify(footer.render(width)));
			hash.update(actual);
		}
		console.log(JSON.stringify({
			name, renders, hash: hash.digest("hex"), first: m.firstMs, p50: m.p50Ms, p95: m.p95Ms,
			cpu: m.cpuMs, gc: m.gcCount, peak: m.observedPeakHeapBytes, live: m.liveHeapDeltaBytes,
			bytesPerStep: m.allocation && m.allocation.sampledBytes / m.count, top: m.allocation?.top[0]?.functionName,
		}));
	}
	const refs = release();
	await nextTurn();
	globalThis.gc();
	assert.ok(refs.every(ref => ref.deref() === undefined));
} finally {
	footer?.dispose();
	globalThis.setInterval = install;
	globalThis.clearInterval = clear;
	Date.now = originalNow;
	if (previous === undefined) Reflect.deleteProperty(process.env, "SP_CODING_AGENT_DIR");
	else process.env.SP_CODING_AGENT_DIR = previous;
	fixture.cleanup();
}
