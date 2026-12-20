// Offline scoring of reviewed production changes in disposable copies. This is not an OS sandbox.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { checkCandidate } from "./checks.mjs";
import { childEnvironment, digest, historical, root, scenario, scratch } from "./trees.mjs";

const local = name => readFileSync(new URL(name, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const precedence = ["invalid", "incomplete", "fail", "unmeasurable", "pass"];

export function verdict(checks) {
	const required = checks.filter(check => check.layer !== "L3");
	if (required.some(check => !precedence.includes(check.status))) return "invalid";
	for (const level of ["L0", "L1", "L2"]) {
		if (!required.some(check => check.layer === level)) return "invalid";
	}
	return precedence.find(status => required.some(check => check.status === status));
}

export function failureStatus(error) {
	switch (error.code) {
		case "ETIMEDOUT": return "incomplete";
		case "ERR_ASSERTION":
		case "CANDIDATE_FAILED": return "fail";
		case "NO_MEASUREMENT": return "unmeasurable";
		default: return "invalid";
	}
}

// The grading copy owns tests/, scripts/ and the loader. A TAP footer alone cannot
// establish a candidate regression if the test process could not load its fixtures.
function candidateFailure(log, tap) {
	if (/missing external tool |(?:spawn|spawnSync) \S+ ENOENT|(?:EACCES|ENOSPC|EMFILE|ENOMEM):/.test(log)) return false;
	if (/\bERR_ASSERTION\b/.test(log)) return true;
	const source = log.replace(/^[ \t]*location: .*$/gm, "").match(/<source>\/([^\r\n:'")]+):\d+/)?.[1];
	// ESM reports the importer even for loader errors with no file:line stack frame.
	const importer = log.match(/(?:imported from |Require stack:\s*- )<source>\/([^\r\n]+)/)?.[1];
	if (importer) return importer.startsWith("packages/") || /Cannot find module ['"]<source>\/packages\//.test(log);
	if (/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_UNSUPPORTED_DIR_IMPORT)\b/.test(log))
		return source?.startsWith("packages/") ?? false;
	if (/SyntaxError|TypeError|ReferenceError|RangeError/.test(log)) {
		if (/requested module ['"](?:\.\.\/)+packages\//.test(log)) return true;
		if (source) return source.startsWith("packages/");
	}
	return source?.startsWith("packages/") || (tap && /^# fail [1-9]\d*\s*$/m.test(log));
}

export function probe(cwd, ...args) {
	const env = childEnvironment(cwd, ["NODE_OPTIONS", "NODE_PATH", "NODE_TEST_CONTEXT", "SP_SOURCE_LAUNCHER", "SP_BUNDLED_AGENTS_DIR",
		"SP_CODING_AGENT_DIR", "GREP_BASELINE_PATH", "TSX_TSCONFIG_PATH"]);
	env.SP_OFFLINE = "1";
	env.GIT_CEILING_DIRECTORIES = dirname(cwd);
	const child = spawnSync(process.execPath, ["--experimental-strip-types", "--expose-gc", "--import", "./grade-source.mjs", ...args],
		{ cwd, env, encoding: "utf8", windowsHide: true, maxBuffer: 4 << 20, timeout: 180000 });
	if (child.error) throw child.error;
	const output = stripVTControlCharacters(child.stdout).trim();
	if (child.status !== 0) {
		const log = (child.stderr + "\n" + output).replaceAll(pathToFileURL(cwd).href, "<source>")
			.replaceAll(cwd.replaceAll("\\", "\\\\"), "<source>").replaceAll(cwd, "<source>").replaceAll(/\\+/g, "/");
		const reason = log.match(/(?:AssertionError|SyntaxError|TypeError|RangeError|ReferenceError|Error)[: [][^\r\n]{0,180}/)?.[0]
			?? log.match(/^\s*error: (.{1,180})/m)?.[1];
		const error = new Error(reason ?? "probe exited " + (child.signal ?? child.status));
		error.code = candidateFailure(log, args.includes("--test")) ? "CANDIDATE_FAILED" : "PROBE_ERROR";
		throw error;
	}
	return output;
}

function runChecks(repo, task, cwd, adapter, report) {
	const hashes = [];
	for (const name of ["trees.mjs", "candidate.mjs", "score.mjs", "grade.mjs", "fixtures.mjs", "checks.mjs", "candidate-tests.mjs"]) hashes.push(digest(local(name)));
	function install(path, content) {
		writeFileSync(join(cwd, path), content, { flag: "wx" });
		hashes.push(path, digest(content));
	}
	function check(layer, name, test) {
		const entry = { layer, name, status: "pass" };
		report.checks.push(entry);
		try {
			const metrics = test(entry);
			if (metrics !== undefined) entry.metrics = metrics;
		} catch (error) {
			entry.status = failureStatus(error);
			entry.reason = error.message.replaceAll(cwd, "<source>").slice(0, 240);
		}
	}
	function missing(message) { throw Object.assign(new Error(message), { code: "NO_MEASUREMENT" }); }
	function run(...args) { return probe(cwd, ...args); }
	function suite(file, patterns) {
		const out = run("--test", "--test-reporter=tap", "--test-name-pattern=^(" + patterns.join("|") + ")", file);
		if (!/^# skipped 0$/m.test(out) || patterns.some(pattern => !out.includes(" - " + pattern))) missing("missing selected test");
		return { passed: Number(out.match(/^# pass (\d+)$/m)[1]) };
	}
	const context = { task, cwd, adapter, local, install, check, missing, run, suite, report, repo,
		archived: file => repo.read(task.fix, file).toString("utf8") };
	install("grade-source.mjs", local("source.mjs"));
	checkCandidate(context);
	report.fixture = digest(JSON.stringify(hashes));
	report.status = verdict(report.checks);
}

function dependencies(cwd) {
	const lock = readFileSync(join(cwd, "package-lock.json"));
	assert.equal(digest(lock), digest(readFileSync(join(root, "package-lock.json"))), "dependency lock mismatch");
	const { packages } = JSON.parse(lock);
	for (const name of ["@vscode/ripgrep", "tsx", "typescript"]) {
		const installed = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json")));
		assert.equal(installed.version, packages["node_modules/" + name].version, name);
	}
	return digest(lock);
}

// Factory input is for the offline acceptance matrix. CLI patches are read before staging any files.
export function evaluate(id, input, adapter) {
	const task = scenario(id);
	const report = { version: 2, id, inputTree: task.inputTree, promptHash: task.promptHash,
		node: process.version, platform: process.platform, checks: [] };
	const store = scratch();
	try {
		const repo = historical(store.dir);
		const copy = scratch();
		try {
			const cwd = join(copy.dir, "source");
			const patch = typeof input === "function" ? input(repo, task) : input;
			const fixed = patch === "control";
			const candidate = Buffer.isBuffer(patch) ? { patch } : undefined;
			if (candidate && !patch.toString("utf8").trim()) return { ...report, status: "incomplete", reason: "empty submission" };
			assert.ok(candidate || fixed || patch === "baseline");
			report.tree = repo.checkout(task, cwd, fixed, candidate);
			if (candidate) {
				report.patch = digest(patch);
				report.changed = candidate.files;
			}
			report.lock = dependencies(cwd);
			report.checks.push({ layer: "L0", name: "frozen input and dependencies", status: "pass" });
			if (adapter) report.adapter = digest(adapter);
			runChecks(repo, task, cwd, adapter, report);
			return report;
		} finally { copy.dispose(); }
	} catch (error) {
		report.checks.push({ layer: "L0", name: "preparation", status: "invalid",
			reason: error.message.split("\n")[0].replaceAll(store.dir, "<temp>").slice(0, 180) });
		return { ...report, status: "invalid" };
	} finally { store.dispose(); }
}
