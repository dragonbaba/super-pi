import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const folder = "scripts/bench/native-swarm-eval";
const { childEnvironment, digest, historical, scenario, scratch } = await import("../" + folder + "/trees.mjs");
const { checkPaintedFrame } = await import("../" + folder + "/grade.mjs");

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
		for (let i = 0; i < 2; i++) {
			const copy = scratch();
			try {
				const source = join(copy.dir, "source");
				repo.checkout({ input, inputTree, fix: input }, source, false);
				assert.equal(existsSync(join(source, ".git")), false);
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
