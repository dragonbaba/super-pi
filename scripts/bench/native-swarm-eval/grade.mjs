import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { digest } from "./trees.mjs";
import { prepare } from "./fixtures.mjs";

function runner(cwd) {
	const env = { ...process.env, TMP: cwd, TEMP: cwd, TMPDIR: cwd, SP_OFFLINE: "1", GIT_CEILING_DIRECTORIES: dirname(cwd) };
	for (const key of ["NODE_OPTIONS", "NODE_PATH", "GIT_WORK_TREE", "GIT_DIR", "SP_SOURCE_LAUNCHER", "SP_BUNDLED_AGENTS_DIR",
		"SP_CODING_AGENT_DIR", "GREP_BASELINE_PATH", "TSX_TSCONFIG_PATH"]) delete env[key];
	return function run(...args) {
		const result = spawnSync(process.execPath, ["--experimental-strip-types", "--expose-gc", "--import", "./grade-source.mjs", ...args],
			{ cwd, env, encoding: "utf8", windowsHide: true, maxBuffer: 4 << 20, timeout: 180000 });
		assert.ifError(result.error);
		const out = stripVTControlCharacters(result.stdout).trim();
		if (result.status !== 0) throw Error(args[0] + " failed\n" + result.stderr.slice(0, 1000) + "\n" + out.slice(-2500));
		return out;
	};
}

const sentinelRow = /^(?:generic|built-in|custom|image)-\d+$/;
// The stored result may be correct even if a renderer drops or repeats its last visible row.
export function checkPaintedFrame(kind, rows, expectedHash) {
	const sentinels = [];
	for (const row of rows) {
		const text = stripVTControlCharacters(row).trim();
		if (sentinelRow.test(text)) sentinels.push(text);
	}
	assert.equal(sentinels.length, 1, kind + " must paint exactly one result");
	assert.equal(digest(sentinels[0]), expectedHash, kind + " painted the wrong result");
}

function render(run, paced) {
	const output = run("scripts/bench/oracle-leaf.ts", "--borrow-custom", "--warmup", "5000", "--updates", "20000", ...(paced ? ["--paced"] : []));
	const { results } = JSON.parse(output);
	const deliveries = paced ? 1000 : 20000;
	assert.equal(results.length, 4);
	const wrappers = [];
	for (const [i, kind] of ["generic", "built-in", "custom", "image"].entries()) {
		const row = results[i], m = row.metrics;
		assert.equal(row.name, (paced ? "paced" : "direct") + "-" + kind + "-tool-leaf");
		assert.equal(row.rawUpdates, 20000);
		assert.equal(row.actualDeliveries, deliveries);
		assert.equal(row.dispatcherDeliveries, deliveries);
		assert.equal(m.finalSentinelCorrect, 1);
		assert.equal(m.finalHash, digest(kind + "-24999"));
		checkPaintedFrame(kind, m.painted, m.finalHash);
		assert.equal(m.builtInPromises, 0);
		assert.equal(m.schedulerPendingTasks, 0);
		wrappers.push(m.internalWrapperObjects);
	}
	return wrappers;
}

function tests(run, paths, patterns) {
	const output = run("--test", "--test-reporter=tap", "--test-concurrency=1", "--test-name-pattern=^(" + patterns.join("|") + ")", ...paths);
	assert.match(output, /^# skipped 0$/m);
	for (const pattern of patterns) assert.ok(output.includes(" - " + pattern), "missing fixture " + pattern);
	return { passed: Number(output.match(/^# pass (\d+)$/m)[1]), output };
}

function measure(id, run, suites) {
	switch (id) {
		case "S1": {
			const metrics = JSON.parse(run("tests/probe.mjs"));
			const rows = [...metrics.reports, ...metrics.launches, ...metrics.replay, ...metrics.expanded];
			if (rows.every(n => n > 0) && metrics.components === 1000 && metrics.retained === 1000)
				return { regression: "background-rows", metrics };
			assert.ok([...rows, metrics.components, metrics.retained, metrics.pending, metrics.extraTimers].every(n => n === 0), JSON.stringify(metrics));
			return { metrics };
		}
		case "S2": {
			const metrics = JSON.parse(run("tests/probe.mjs"));
			assert.deepEqual(metrics.map(m => m.size), [500, 5000, 20000]);
			if (metrics.every(m => m.branches === 500 && m.visits === m.size + 2)) return { regression: "full-branch", metrics };
			assert.ok(metrics.every(m => m.branches === 0 && m.visits === 2));
			return { metrics };
		}
		case "S3": {
			const direct = render(run, false), paced = render(run, true);
			const metrics = { direct, paced };
			if (direct[1] === 40000) {
				assert.deepEqual(direct, [0, 40000, 40000, 0]);
				assert.deepEqual(paced, [0, 2000, 2000, 0]);
				return { regression: "result-wrappers", metrics };
			}
			assert.deepEqual(direct, [0, 0, 0, 0]);
			assert.deepEqual(paced, direct);
			return { metrics };
		}
		case "S4": {
			const metrics = JSON.parse(run("tests/probe.mjs"));
			if (metrics.overflow && metrics.splits === 1) return { regression: "split-and-stack", metrics };
			assert.deepEqual(metrics, { splits: 0, overflow: false, bytes: 2928912 });
			return { metrics };
		}
		case "S5": {
			const { output } = tests(run, [suites[0].path], ["oracle two-way discovery"]);
			const metrics = JSON.parse(output.match(/^# oracle (\{.+\})$/m)[1]);
			if (metrics.blocked === 6 && metrics.allowed === 0) return { regression: "discovery-denied", metrics };
			assert.deepEqual(metrics, { allowed: 6, blocked: 0, deep: 0 });
			return { metrics };
		}
	}
}

// No expected label is passed to the scorer. A crash, a skip or an unexpected metric invalidates the run.
export function grade(repo, task, cwd) {
	const { suites, hash } = prepare(repo, task, cwd);
	const run = runner(cwd);
	const result = measure(task.id, run, suites);
	const passed = result.regression ? 0 : tests(run, suites.map(s => s.path), suites.flatMap(s => s.patterns)).passed;
	return { ...result, fixture: hash, passed, lock: digest(readFileSync(join(cwd, "package-lock.json"))) };
}
