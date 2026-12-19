import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, globSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { cpus, release, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { coverage, decide } from "./decision.mjs";
import { environment, oneShot } from "./cli.mjs";
import { digest, eventsPerSlot, flags, frames, interval, members, readsPerMember, rounds, seed, warmup } from "./workload.mjs";

const source = dirname(fileURLToPath(import.meta.url));
const runner = join(source, "round.mjs");
const stages = ["calibration", "comparison"];
const modes = ["time", "sample"];
function git(...args) { return execFileSync("git", args, { windowsHide: true, encoding: "utf8" }).trim(); }
function hashFiles(paths) {
	const hash = createHash("sha256");
	for (const path of paths.sort()) hash.update(path).update("\0").update(digest(readFileSync(path)));
	return hash.digest("hex");
}
function manifest() {
	git("diff", "--exit-code", "HEAD", "--", "packages", "package.json", "package-lock.json");
	const paths = [...globSync("scripts/bench/native-swarm/*.mjs"), "scripts/bench/tui-frame-allocations.ts",
		"scripts/bench/benchmark.ts", "package-lock.json", "docs/native-swarm-evaluation.md"];
	const dist = globSync("packages/{agent,ai,coding-agent,tui}/dist/**/*.js");
	assert.ok(dist.length > 100, "Build offline first");
	return { head: git("rev-parse", "HEAD"), production: git("rev-parse", "HEAD:packages"),
		scripts: hashFiles(paths), dist: hashFiles(dist), distCount: dist.length, node: process.version,
		os: [process.platform, process.arch, release()], cpu: cpus()[0].model, cores: cpus().length, ram: totalmem(),
		flags, stages, modes, rounds, seed, frames, warmup, interval, members, eventsPerSlot, readsPerMember,
		window: [120, 40], timerMs: 1, processSampleMs: 10, isolateSampleMs: 25,
		calibration: "BB x 5 pairs per mode", comparison: "AB BA AB BA AB per mode", noiseMultiplier: 3,
		gates: "native-swarm-evaluation v1; R7 max over 5 transitions; R6 max over 3 cycles; compare time and sample separately",
		surrogates: ["read fixture with parent authorization hook", "quota/dependency messages", "local model ID and snapshot",
			"shared execution-boundary triggers", "extra overlay instead of a Swarm panel", "one-shot C text only"] };
}

function save(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx" }); }
function load(path) { return JSON.parse(readFileSync(path, "utf8")); }
function series(root, stage, expected) {
	const results = { time: [], sample: [] };
	for (const mode of modes) {
		for (let i = 0; i < rounds; i++) {
			const order = stage === "calibration" ? "BB" : i % 2 ? "BA" : "AB";
			const pair = [];
			for (let j = 0; j < 2; j++) {
				const kind = order[j];
				const id = [stage, mode, i + 1, j + 1, kind].join("-");
				const dir = join(root, id);
				const file = join(dir, "result.json");
				const t = Date.now();
				mkdirSync(dir);
				execFileSync(process.execPath, [...flags, runner, kind, mode, "result"], {
					env: environment(dir), windowsHide: true, timeout: 120000, stdio: ["ignore", "pipe", "pipe"],
				});
				const row = load(file);
				assert.equal(row.kind, kind);
				assert.equal(row.sampled, mode === "sample");
				const signature = coverage(row);
				expected.value ??= signature;
				assert.deepEqual(signature, expected.value);
				console.log(id, Date.now() - t, "ms", row.R8.value.input.p99.toFixed(3), "ms input p99");
				pair.push(row);
			}
			if (order === "BA") pair.reverse();
			results[mode].push(pair);
		}
	}
	return results;
}

function main() {
	const [action, target] = process.argv.slice(2);
	assert.ok(target && ["freeze", "run"].includes(action));
	const root = realpathSync(target);
	assert.equal(dirname(root), realpathSync(".task-tmp"));
	assert.match(basename(root), /^swarm-p0a-[a-zA-Z0-9-]+$/);
	const config = join(root, "manifest.json");
	const frozen = manifest();
	if (action === "freeze") {
		save(config, frozen);
		console.log(frozen);
		return;
	}
	assert.deepEqual(load(config), frozen);
	assert.ok(!existsSync(join(root, "baseline-C-1")));
	const expected = {};
	const calibration = series(root, stages[0], expected);
	assert.deepEqual(manifest(), frozen);
	save(join(root, "coverage.json"), expected.value);
	const comparison = series(root, stages[1], expected);
	assert.deepEqual(manifest(), frozen);
	const reference = [];
	for (let i = 1; i <= rounds; i++) {
		const dir = join(root, "baseline-C-" + i);
		mkdirSync(dir);
		reference.push(oneShot(dir));
	}
	save(join(root, "C.json"), reference);
	const decision = decide(calibration, comparison);
	save(join(root, "decision.json"), decision);
	console.table(Object.entries(decision).map(([name, { ma, mb, noise, limit, verdict }]) => ({ name, ma, mb, noise, limit, verdict })));
}
if (import.meta.main) main();
