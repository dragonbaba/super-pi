import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { getToolPath } from "../packages/coding-agent/src/utils/tools-manager.ts";
import { CombinedAutocompleteProvider } from "../packages/tui/src/autocomplete.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

async function values(provider: CombinedAutocompleteProvider, query: string) {
	const result = await provider.getSuggestions([query], 0, query.length, { signal: new AbortController().signal });
	return result?.items.map(item => item.value) ?? [];
}

test("the fd command receives a dash-prefixed name as its pattern", async t => {
	const spawn = childProcess.spawn;
	let received: readonly string[] | undefined;
	const mock = t.mock.method(childProcess, "spawn", (executable: string, args: string[], options: Parameters<typeof spawn>[2]) => {
		assert.equal(executable, "fixture-fd");
		received = args;
		return spawn(process.execPath, ["-e", "process.stdout.write('-test-note\\n')"], options);
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	const provider = new CombinedAutocompleteProvider([], process.cwd(), "fixture-fd");
	assert.deepEqual(await values(provider, "@-test"), ["@-test-note"]);
	assert.deepEqual(received?.slice(-2), ["--", "-test"]);
});

test("installed fd completes dash-prefixed filenames and respects repository ignores", async t => {
	const fd = getToolPath("fd");
	if (!fd) return t.skip("fd is not installed");
	const owned = createOwnedTaskFixture("fd-completion-");
	t.after(() => owned.cleanup());
	execFileSync("git", ["init", "--quiet"], { cwd: owned.root });
	for (const file of ["regular", "-test-note", "-u-visible", "-u-ignored"]) writeFileSync(join(owned.root, file), "");
	writeFileSync(join(owned.root, ".gitignore"), "-u-ignored\n");
	const provider = new CombinedAutocompleteProvider([], owned.root, fd);
	assert.deepEqual(await values(provider, "@regular"), ["@regular"]);
	assert.deepEqual(await values(provider, "@-test"), ["@-test-note"]);
	assert.deepEqual(await values(provider, "@-u"), ["@-u-visible"]);
});
