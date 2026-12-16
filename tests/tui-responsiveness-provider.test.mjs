import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import register from "./fixtures/tui-responsiveness-provider.mjs";

test("startup preload aggregates timing groups without emitting paths or changing unrelated diagnostics", () => {
	const cwd = mkdtempSync(join(tmpdir(), "startup-timing-"));
	try {
		const preload = new URL("./fixtures/tui-startup-timing.mjs", import.meta.url).href;
		const child = spawnSync(process.execPath, ["--import", preload, "--input-type=module", "-e", `
			import { statSync } from "node:fs";
			try { statSync("missing-file"); } catch {}
			console.error("--- Startup Timings: main ---");
			console.error("  createAgentSessionRuntime: 12ms");
			console.error("  TOTAL: 20ms");
			console.error("--------------");
			console.error("--- Startup Timings: extensions ---");
			console.error("  example-path module import: 3ms");
			console.error("  example-path factory: 1ms");
			console.error("  TOTAL: 4ms");
			console.error("--------------");
			console.error("other diagnostic");
			performance.mark("fixture-model-start");
			performance.mark("fixture-model-selected");
		`], { cwd, encoding: "utf8", env: { ...process.env, SP_BENCH_START_NS: String(process.hrtime.bigint()), SP_BENCH_FS: "1" } });
		assert.equal(child.status, 0, child.stderr);
		assert.equal(child.stderr.trim(), "other diagnostic");
		const raw = readFileSync(join(cwd, "startup.json"), "utf8");
		assert.doesNotMatch(raw, /example-path|missing-file/);
		const stages = JSON.parse(raw);
		assert.equal(stages.createAgentSessionRuntime, 12);
		assert.equal(stages.mainMs, 20);
		assert.equal(stages.extensionsMs, 4);
		assert.equal(stages.imports, 1);
		assert.equal(stages.factories, 1);
		assert.ok(stages.missing >= 1 && stages.operations >= stages.missing && stages.maxFsMs <= stages.fsMs);
		assert.ok(stages.preloadMs >= 0 && stages.modelStartMs >= stages.beforeInteractiveMs && stages.modelSelectionMs >= 0);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("responsiveness fixture stops its producer on cancel and completes the next request", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
	let streamSimple;
	const original = process.env.SP_BENCH_LINES;
	try {
		process.env.SP_BENCH_LINES = "60";
		register({
			registerProvider(_name, provider) { streamSimple = provider.streamSimple; },
			on() {}, registerCommand() {},
		});
	} finally {
		if (original === undefined) delete process.env.SP_BENCH_LINES;
		else process.env.SP_BENCH_LINES = original;
	}
	const model = { api: "openai-responses", id: "fixture" };
	const initial = process.stdout.listenerCount("drain");
	const corks = process.stdout.writableCorked;
	const first = new AbortController();
	const previousGate = process.env.SP_BENCH_GATE;
	let active;
	try {
		process.env.SP_BENCH_GATE = "1";
		active = streamSimple(model, {}, first);
		t.mock.timers.tick(250);
		assert.equal(process.stdout.writableCorked, corks + 1);
	} finally {
		first.abort();
		if (previousGate === undefined) delete process.env.SP_BENCH_GATE;
		else process.env.SP_BENCH_GATE = previousGate;
	}
	const cancelled = await active.result();
	assert.equal(cancelled.stopReason, "aborted");
	assert.match(cancelled.content[0].text, /B00060/);
	const lastText = cancelled.content[0].text;
	assert.equal(process.stdout.writableCorked, corks);
	assert.equal(getEventListeners(first.signal, "abort").length, 0);
	assert.equal(process.stdout.listenerCount("drain"), initial);

	const second = new AbortController();
	const next = streamSimple(model, {}, second);
	t.mock.timers.tick(1000);
	const completed = await next.result();
	assert.equal(completed.stopReason, "stop");
	assert.match(completed.content[0].text, /F00080/);
	assert.equal(completed.content[0].text.trim().split("\n").length, 80);
	assert.equal(cancelled.content[0].text, lastText);
	assert.equal(process.stdout.writableCorked, corks);
	assert.equal(getEventListeners(second.signal, "abort").length, 0);
	assert.equal(process.stdout.listenerCount("drain"), initial);
});
