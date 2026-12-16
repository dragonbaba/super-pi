import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { parseArgs } from "../packages/coding-agent/src/cli/args.ts";
import { processFileArguments } from "../packages/coding-agent/src/cli/file-processor.ts";
import { resolveReadPath } from "../packages/coding-agent/src/core/tools/path-utils.ts";
import { removeOwnedFixture } from "./helpers/owned-fixture-cleanup.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "sp-cli-file-"));
	t.after(() => removeOwnedFixture(root));
	return root;
}

test("the CLI consumes exactly one @ and attaches the selected bytes before and after --", async t => {
	const root = fixture(t);
	const names = ["paper.txt", "@paper.txt", "@@paper.txt", "a b.txt", "a\u3000b.txt", "a\u202fb.txt"];
	for (const [i, name] of names.entries()) writeFileSync(join(root, name), "fixture-" + i);
	const previous = process.cwd();
	try {
		process.chdir(root);
		for (const prefix of [[], ["--"]]) {
			const { fileArgs } = parseArgs([...prefix, ...names.map(name => "@" + name)]);
			assert.deepEqual(fileArgs, names);
			const output = await processFileArguments(fileArgs);
			assert.deepEqual(output.images, []);
			assert.equal(output.text, names.map((name, i) =>
				`<file name="${join(process.cwd(), name)}">\nfixture-${i}\n</file>\n`).join(""));
		}
	} finally { process.chdir(previous); }
});

test("attachment variants affect only the supplied path and honor file URLs", t => {
	const root = fixture(t);
	const cwd = join(root, "a\u3000b");
	const other = join(root, "a b");
	mkdirSync(cwd);
	mkdirSync(other);
	writeFileSync(join(other, "a b"), "wrong directory");
	assert.equal(resolveReadPath("a\u3000b", cwd), join(cwd, "a\u3000b"));
	writeFileSync(join(cwd, "a b"), "compatible");
	assert.equal(resolveReadPath("a\u3000b", cwd), join(cwd, "a b"));
	const names = [
		["capture 1 PM.png", "capture 1\u202fPM.png"],
		["Capture d'écran", "Capture d’e\u0301cran"],
		["100% #1\u00a0note", "100% #1 note"],
	];
	for (const [requested, compatible] of names) {
		const file = join(cwd, compatible);
		writeFileSync(file, "compatible");
		assert.equal(resolveReadPath(requested, cwd), file);
		writeFileSync(join(root, compatible), "compatible");
		assert.equal(resolveReadPath(pathToFileURL(join(root, requested)).href, cwd), join(root, compatible));
	}
});

test("a directory or dangling attachment takes precedence over a usable alternate spelling", t => {
	const cwd = fixture(t);
	mkdirSync(join(cwd, "a\u3000b"));
	writeFileSync(join(cwd, "a b"), "other");
	assert.equal(resolveReadPath("a\u3000b", cwd), join(cwd, "a\u3000b"));
	const link = join(cwd, "missing's");
	symlinkSync(join(cwd, "absent"), link, process.platform === "win32" ? "junction" : "dir");
	writeFileSync(join(cwd, "missing’s"), "alternate");
	assert.equal(resolveReadPath("missing's", cwd), link);
});

test("attachment lookup stops on a failed probe other than ENOENT", t => {
	const cwd = fixture(t);
	const file = "a\u3000b";
	writeFileSync(join(cwd, "a b"), "alternate");
	for (const code of ["EACCES", "ENOTDIR"]) {
		const probe = t.mock.method(fs, "lstatSync", () => { throw Object.assign(new Error(code), { code }); });
		syncBuiltinESMExports();
		try {
			assert.equal(resolveReadPath(file, cwd), join(cwd, file));
			assert.equal(probe.mock.callCount(), 1);
		} finally {
			probe.mock.restore();
			syncBuiltinESMExports();
		}
	}
});
