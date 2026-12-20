import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { release } from "node:os";
import { grade } from "./grade.mjs";
import { digest, exportQuestion, historical, root, scenario, scratch } from "./trees.mjs";

const expected = { S1: "background-rows", S2: "full-branch", S3: "result-wrappers", S4: "split-and-stack", S5: "discovery-denied" };
function evaluate(task) {
	const store = scratch();
	try {
		const repo = historical(store.dir);
		const { prompt, ...metadata } = task;
		const versions = {};
		for (const name of ["@vscode/ripgrep", "tsx", "typescript"]) {
			versions[name] = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version;
		}
		const manifest = { ...metadata, node: process.version, platform: process.platform, arch: process.arch, os: release(), versions };
		for (const side of ["baseline", "control"]) {
			const copy = scratch();
			try {
				const source = join(copy.dir, "source");
				repo.checkout(task, source, side === "control");
				const lock = readFileSync(join(source, "package-lock.json"));
				assert.equal(digest(lock), digest(readFileSync(join(root, "package-lock.json"))), "reinstall the frozen dependency set");
				const packages = JSON.parse(lock).packages;
				for (const [name, version] of Object.entries(versions)) assert.equal(packages["node_modules/" + name].version, version);
				manifest[side] = grade(repo, task, source);
				assert.equal(manifest[side].regression, side === "baseline" ? expected[task.id] : undefined);
			} finally { copy.dispose(); }
		}
		assert.equal(manifest.baseline.fixture, manifest.control.fixture);
		assert.equal(manifest.baseline.lock, manifest.control.lock);
		assert.ok(manifest.control.passed > 0);
		return manifest;
	} finally { store.dispose(); }
}

const argv = process.argv.slice(2);
if (argv[0] === "--export") {
	assert.equal(argv.length, 2, "usage: --export S1");
	console.log(exportQuestion(argv[1]).dir);
} else {
	const tasks = (argv.length ? argv : Object.keys(expected)).map(scenario);
	assert.equal(new Set(argv).size, argv.length);
	for (const task of tasks) {
		try { console.log(JSON.stringify(evaluate(task))); }
		catch (error) {
			console.error(task.id, "INVALID", error);
			process.exitCode = 1;
		}
	}
}
