import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const folder = "scripts/bench/native-swarm-eval";
const { childEnvironment, digest, historical, scenario, scratch } = await import("../" + folder + "/trees.mjs");
const { checkPaintedFrame } = await import("../" + folder + "/grade.mjs");
const { verdict, evaluate, failureStatus, probe } = await import("../" + folder + "/candidate.mjs");
const { checkLiveRows } = await import("../" + folder + "/checks.mjs");

test("S4 separates in-flight payload from retention, ignoring an isolated live outlier", () => {
	const MiB = 1024 * 1024;
	const small = { size: 8, live: 4096, retained: 0 };
	const long = { size: 262144, live: 8192, retained: 1024 };
	const held = { ...long, live: 12 * MiB };
	assert.equal(checkLiveRows([small, held, long, long]), 4096);
	assert.throws(() => checkLiveRows([small, long, held, held]), /remains live/);
	assert.throws(() => checkLiveRows([small, long, long, { ...long, retained: 8 * MiB }]), /retained heap/);
	const cached = { ...long, retained: 12 * MiB };
	assert.throws(() => checkLiveRows([small, { ...cached, live: 12 * MiB }, cached, cached]), /short-read baseline/);
	assert.throws(() => checkLiveRows([small, long]));
});

test("candidate scoring requires all layers, ignores historical diagnostics and never credits missing evidence", () => {
	const ok = ["L0", "L1", "L2"].map(layer => ({ layer, status: "pass" }));
	assert.equal(verdict(ok.slice(0, 2)), "invalid");
	assert.equal(verdict([...ok, { layer: "L3", status: "fail" }]), "pass");
	for (const status of ["fail", "unmeasurable", "invalid", "incomplete"]) {
		assert.equal(verdict([...ok, { layer: "L2", status }]), status);
	}
	const undecided = { layer: "L2", status: "unmeasurable" };
	const regression = { layer: "L1", status: "fail" };
	assert.equal(verdict([...ok, undecided, regression]), "fail");
	assert.equal(verdict([...ok, regression, { layer: "L0", status: "invalid" }]), "invalid");
	assert.equal(verdict([...ok, { layer: "L2", status: "unknown" }]), "invalid");
	assert.equal(evaluate("S4", Buffer.alloc(0)).status, "incomplete");
	assert.equal(evaluate("S4", Buffer.from(" \t\r\n ")).status, "incomplete");
	assert.equal(failureStatus({ code: "ETIMEDOUT" }), "incomplete");
});

test("direct and TAP probes count broken candidate code as failure and keep scorer faults invalid", () => {
	const temp = scratch();
	try {
		const cwd = join(temp.dir, "source with spaces");
		mkdirSync(join(cwd, "packages", "dir"), { recursive: true });
		writeFileSync(join(cwd, "grade-source.mjs"), "");
		const candidate = join(cwd, "packages", "task.mjs");
		const fixture = join(cwd, "fixture.mjs");
		function expect(status: string, ...args: string[]) {
			assert.throws(() => probe(cwd, ...args, "fixture.mjs"), (error: Error) => {
				assert.equal(failureStatus(error), status, error.message);
				return true;
			});
		}
		const tap = ["--test", "--test-reporter=tap"];
		writeFileSync(fixture, 'import "./packages/task.mjs";');
		for (const code of ['export const bad = ;', 'throw new TypeError("bad input");', 'import "./missing.mjs";', 'import "./dir";']) {
			writeFileSync(candidate, code);
			expect("fail");
			expect("fail", ...tap);
		}
		writeFileSync(candidate, 'export function run() { throw new ReferenceError("bad candidate"); }');
		writeFileSync(fixture, 'import test from "node:test"; import { run } from "./packages/task.mjs"; test("case", run);');
		expect("fail", ...tap);
		for (const [body, status] of [
			['throw Error("wrong result")', "fail"],
			['throw Error("missing external tool rg")', "invalid"],
			['throw new TypeError("fixture bug")', "invalid"],
		] as const) {
			writeFileSync(fixture, 'import test from "node:test"; test("case", () => { ' + body + ' });');
			expect(status, ...tap);
		}
		for (const code of ['import "./missing-helper.mjs";', 'import "./packages/dir";']) {
			writeFileSync(fixture, code);
			expect("invalid");
			expect("invalid", ...tap);
		}
	} finally { temp.dispose(); }
});

test("S3 rejects missing, stale and duplicated painted results even when the stored input is correct", () => {
	for (const kind of ["built-in", "generic", "custom", "image"]) {
		const current = kind + "-24999", stale = kind + "-24998";
		const check = (...rows: string[]) => checkPaintedFrame(kind, ["history-99", ...rows], digest(current));
		check("  \x1b[32m" + current + "\x1b[0m  ");
		assert.throws(() => check(""), /exactly one/);
		assert.throws(() => check(stale), /wrong result/);
		assert.throws(() => check(stale, current), /exactly one/);
	}
});

test("the five blind inputs pin both tree identities, the prompt and a single independent patch", () => {
	const cases = ["S1", "S2", "S3", "S4", "S5"].map(id => scenario(id));
	assert.equal(digest(JSON.stringify(cases)), "07050292089164a7824613fb0bd3341daa4a16c31129bc32da6234aad7e72d66");
	for (const row of cases) {
		assert.equal(row.prompt.trim().split("\n\n").length, 2);
		assert.doesNotMatch(row.prompt, /验收夹具|隐藏负载|160000|[0-9a-f]{40}|H[12]|S[1-5]|\.test\.ts/);
		assert.equal(digest(row.prompt), row.promptHash);
		assert.notEqual(row.inputTree, row.controlTree);
	}
	assert.equal(new Set(cases.map(c => c.controlTree)).size, 5);
	assert.equal(new Set(cases.map(c => c.promptHash)).size, 5);
	assert.throws(() => scenario("S3/../../"));
});

test("scoring consecutive copies preserves raw blob bytes and survives disposal of the first work tree", () => {
	const store = scratch();
	try {
		const repo = historical(store.dir);
		const env = childEnvironment(store.dir);
		assert.equal(env.TEMP, store.dir);
		assert.ok(Object.keys(env).every(key => !key.startsWith("GIT_")));
		const git = (input: string, ...args: string[]) => execFileSync("git", [
			"--git-dir=" + join(store.dir, "objects.git"), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
		], { cwd: store.dir, env, encoding: "utf8", windowsHide: true, input }).trim();
		const attrs = git("a.txt text eol=crlf\n", "hash-object", "-w", "--stdin");
		const blob = git("one\ntwo\n", "hash-object", "-w", "--stdin");
		const inputTree = git(`100644 blob ${attrs}\t.gitattributes\n100644 blob ${blob}\ta.txt\n`, "mktree");
		const input = git("fixture\n", "commit-tree", inputTree);
		const outside = Buffer.from("diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-one\n+changed\n two\n");
		assert.throws(() => repo.checkout({ input, inputTree, fix: input }, join(store.dir, "outside"), false, { patch: outside }), /only production/);
		const addition = Buffer.from("diff --git a/packages/a.ts b/packages/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/packages/a.ts\n@@ -0,0 +1 @@\n+export const answer = 1;\n");
		const manifest = Buffer.from(addition.toString().replaceAll("packages/a.ts", "packages/x/package.json"));
		assert.throws(() => repo.checkout({ input, inputTree, fix: input }, join(store.dir, "manifest"), false, { patch: manifest }), /only production/);
		const link = Buffer.from(addition.toString().replace("100644", "120000"));
		assert.throws(() => repo.checkout({ input, inputTree, fix: input }, join(store.dir, "link"), false, { patch: link }), /120000/);
		assert.ok(!existsSync(join(store.dir, "link", "packages")));
		const patched = join(store.dir, "patched");
		const submission = { patch: addition, files: [] };
		assert.notEqual(repo.checkout({ input, inputTree, fix: input }, patched, false, submission), inputTree);
		assert.deepEqual(submission.files, ["packages/a.ts"]);
		assert.equal(readFileSync(join(patched, "packages/a.ts"), "utf8"), "export const answer = 1;\n");
		for (let i = 0; i < 2; i++) {
			const copy = scratch();
			try {
				const source = join(copy.dir, "source");
				repo.checkout({ input, inputTree, fix: input }, source, false);
				assert.equal(existsSync(join(source, ".git")), false);
				assert.equal(existsSync(join(source, "packages/a.ts")), false);
				assert.equal(readFileSync(join(source, "a.txt"), "utf8"), "one\ntwo\n");
			} finally { copy.dispose(); }
			assert.equal(existsSync(copy.dir), false);
		}
	} finally { store.dispose(); }
});

test("paired pilot orders cover all arms and preserve roles, limits and independent review", () => {
	const plan = JSON.parse(readFileSync(new URL("../scripts/bench/native-swarm-eval/pilot.json", import.meta.url), "utf8"));
	assert.notEqual(plan.coordinator.provider, plan.partner.provider);
	assert.deepEqual(plan.groups.C.workers, ["coordinator", "coordinator"]);
	assert.deepEqual(plan.groups.D.workers, ["coordinator", "partner"]);
	assert.deepEqual(plan.groups.E.workers, plan.groups.D.workers);
	assert.equal(plan.groups.E.crossReviewRounds, 1);
	for (const arm of [plan.arms.cost, plan.arms.time]) {
		assert.equal([...arm.S3].sort().join(""), "ABCDE");
		assert.equal(arm.S4, [...arm.S3].reverse().join(""));
	}
	assert.equal(plan.arms.cost.S3, plan.arms.time.S4);
	assert.equal(plan.perSample.retries, 0);
	assert.equal(plan.retired.allowReplacements, false);
	assert.deepEqual([...plan.retired.samples].sort(), ["cost-S3-D", "cost-S4-D", "cost-S4-E"]);
	assert.equal(plan.partner.provider, "deepseek");
	assert.equal(plan.partner.requests, 8);
	assert.equal(plan.partner.estimatedUsd, 2);
	assert.equal(plan.arms.cost.deadlineSeconds, 180);
	assert.equal(plan.arms.time.deadlineSeconds, 120);
	assert.equal(20 * plan.perSample.requests, 240);
	assert.equal(20 * plan.perSample.estimatedUsd, 20);
});
