import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AuthStorage } from "../packages/coding-agent/src/core/auth-storage.ts";
import { clearConfigValueCache } from "../packages/coding-agent/src/core/resolve-config-value.ts";

test("credential commands retry failed and empty results, then cache a successful value", async t => {
	const root = mkdtempSync(join(tmpdir(), "sp-config-helper-"));
	const helper = join(root, "helper.cjs"), mode = join(root, "mode"), calls = join(root, "calls");
	const previous = process.env.SP_TEST_CONFIG_HELPER;
	t.after(() => {
		clearConfigValueCache();
		if (previous === undefined) delete process.env.SP_TEST_CONFIG_HELPER;
		else process.env.SP_TEST_CONFIG_HELPER = previous;
		rmSync(root, { recursive: true, force: true });
	});
	writeFileSync(helper, [
		'const fs = require("node:fs"), path = require("node:path");',
		'const mode = fs.readFileSync(path.join(__dirname, "mode"), "utf8");',
		'fs.appendFileSync(path.join(__dirname, "calls"), mode + ",");',
		'if (mode === "fail") process.exitCode = 1;',
		'else if (mode === "ok") process.stdout.write("fixture-value");',
	].join("\n"));
	process.env.SP_TEST_CONFIG_HELPER = helper;
	const storage = AuthStorage.inMemory({ fixture: { type: "api_key", key: '!node -e "require(process.env.SP_TEST_CONFIG_HELPER)"' } });
	for (const [state, expected] of [["fail", undefined], ["empty", undefined], ["ok", "fixture-value"], ["fail", "fixture-value"]] as const) {
		writeFileSync(mode, state);
		const value = await storage.read("fixture");
		assert.equal(value?.type, "api_key");
		assert.equal(value?.type === "api_key" ? value.key : undefined, expected);
	}
	assert.equal(readFileSync(calls, "utf8"), "fail,empty,ok,");
});
