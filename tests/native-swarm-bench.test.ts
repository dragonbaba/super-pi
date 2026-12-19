import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

const folder = "scripts/bench/native-swarm";

test("Swarm fixture drives paired calls and rejects a failed drain on both backends", { timeout: 60_000 }, t => {
	const fixture = createOwnedTaskFixture("swarm-p0a-test-");
	t.after(fixture.cleanup);
	function run(kind: string) {
		const root = join(fixture.root, kind);
		mkdirSync(root);
		execFileSync(process.execPath, ["--expose-gc", "--experimental-strip-types", join(folder, "round.mjs"), kind, "verify", "probe"], {
			env: { ...process.env, SP_OFFLINE: "1", TMP: root, TEMP: root, TMPDIR: root },
			timeout: 25_000, windowsHide: true, stdio: "pipe",
		});
		return JSON.parse(readFileSync(join(root, "probe.json"), "utf8"));
	}
	const a = run("A");
	assert.equal(a.inputs, 20_000);
	assert.equal(a.restored, true);
	assert.equal(a.published, 0);
	assert.deepEqual(run("B"), a);
});

test("Swarm benchmark adds no per-delta/frame callbacks, deferreds or wrapper literals", () => {
	// Request construction, first stream setup, observer registration and teardown
	// are lifecycle operations. Check the normal methods and their stable callbacks.
	for (const [file, methods] of Object.entries({
		workload: ["pull", "pulse", "emitBytes"], worker: ["observe"], frames: ["writeFrame", "paint", "drive"],
	})) {
		const path = join(folder, file + ".mjs");
		const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
		const pending = new Set(methods);
		function inspect(node: ts.Node) {
			assert.ok(!(ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isAwaitExpression(node) ||
				ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) ||
				(ts.isNewExpression(node) && node.expression.getText() !== "Error") ||
				(ts.isCallExpression(node) && /(?:^Promise\.|\.(?:bind|then|filter|map|slice|reduce)$)/.test(node.expression.getText()))),
				node.getText());
			ts.forEachChild(node, inspect);
		}
		function find(node: ts.Node) {
			if ((ts.isPropertyDeclaration(node) || ts.isMethodDeclaration(node)) && pending.delete(node.name.getText())) {
				const body = ts.isMethodDeclaration(node) ? node.body : node.initializer && ts.isArrowFunction(node.initializer) && node.initializer.body;
				assert.ok(body);
				inspect(body);
			}
			ts.forEachChild(node, find);
		}
		find(source);
		assert.equal(pending.size, 0);
	}
});
