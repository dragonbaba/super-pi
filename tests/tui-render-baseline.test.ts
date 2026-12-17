import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { distribution } from "../scripts/bench/tui-baseline-metrics.ts";

function benchmark(script: string, ...args: string[]) {
	const child = spawnSync(process.execPath, ["--expose-gc", "scripts/bench/" + script, ...args], { encoding: "utf8" });
	assert.equal(child.status, 0, child.error?.message ?? child.stderr);
	return JSON.parse(child.stdout);
}

test("frame statistics preserve first-frame order and count misses above 16 ms", () => {
	const times = [17, 1, 16, 28, 2];
	assert.deepEqual(distribution(times), { firstMs: 17, p50Ms: 16, p95Ms: 28, p99Ms: 28, maxMs: 28, over16Ms: 2 });
	assert.equal(times[0], 17);
});

test("TUI baseline checks visible output and distinguishes expanded editing from bracketed paste", () => {
	const { results } = benchmark("tui-render-baseline.ts", "--smoke");
	const byName = Object.fromEntries(results.map((row: { name: string }) => [row.name, row]));
	assert.equal(Object.keys(byName).length, results.length);
	for (const row of results) assert.match(row.hash, /^[a-f0-9]{64}$/);
	assert.equal(byName["unicode-ten"].batchSize, 32);
	assert.equal(byName["unicode-complex"].wrap.allocation, null);
	assert.equal(byName["thinking-6"].units, byName["text-6"].units);
	assert.equal(byName["code-js"].metrics.count, 6);
	assert.equal(byName["code-ts"].metrics.count, 6);
	for (const lang of ["ts", "js", "python", "rust", "bash", "json", "c", "unknown"]) {
		const result = byName["code-" + lang];
		assert.match(result.completion.hash, /^[a-f0-9]{64}$/);
		assert.equal(result.highlight.calls, lang === "unknown" ? 6 : 0);
		assert.ok(result.completion.totalMs >= result.completion.firstMs);
	}
	assert.equal(byName["editor-history-20"].units, byName["editor-setText-20"].displayedUnits);
	assert.ok(byName["editor-paste-20"].displayedUnits < byName["editor-paste-20"].units);
	assert.equal(byName["resize-markdown-10"].resize.count, 2);
	assert.equal(byName["drag-markdown-10"].resize.count, 3);
	assert.equal(byName["drag-markdown-10"].highlight.calls, 0);
	assert.equal(byName["resize-markdown-10"].highlight.calls, 0);
	assert.match(byName["resize-text-80"].scrollHash, /^[a-f0-9]{64}$/);
});

test("paced dense text and tables deliver all updates including the partial final timing window", () => {
	for (const shape of ["dense", "table"]) {
		const { fixtures } = benchmark("tui-paced-real-leaf.ts", "--shape", shape, "--timing-only",
			"--deliveries", "26", "--warmup-deliveries", "1", "--history-items", "5");
		assert.equal(fixtures.length, 1);
		const { metrics, name, rawUpdates } = fixtures[0];
		assert.equal(name, "growing-" + shape);
		assert.equal(rawUpdates, 520);
		assert.equal(metrics.deliveries, 26);
		assert.equal(metrics.updateContentCalls, 26);
		assert.equal(metrics.finalSentinelCorrect, 1);
		assert.equal(metrics.renderWindows.length, 2);
		assert.equal(metrics.renderWindows[1].firstFrame, 26);
		assert.equal(metrics.render.p95Ms, metrics.renderToSynchronousSinkP95Ms);
		assert.equal(metrics.sampledAllocationBytes, null);
	}
});
