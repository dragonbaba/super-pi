import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

const folder = "scripts/bench/native-swarm";

test("a failed worker rejects once, ignores late replies and joins a disconnected live child", async () => {
	const { PersistentSubprocess } = await import("../" + folder + "/backend.mjs");
	let disposed = 0, kills = 0;
	const worker = new PersistentSubprocess({ owner: () => ({ dispose() { disposed++; } }) }, 0);
	const child = Object.assign(new EventEmitter(), {
		connected: true, exitCode: null, signalCode: null, killed: false,
		send() {},
		kill() { kills++; this.killed = true; child.emit("close"); },
	});
	worker.proc = child;
	worker.exit = once(child, "close");
	const request = worker.call("start");
	child.connected = false;
	worker.disconnected();
	await assert.rejects(request, /IPC disconnected/);
	worker.onReply({ value: "late" });
	worker.onReply({ error: "late" });
	await assert.rejects(worker.snapshot(), /IPC disconnected/);
	assert.equal(kills, 1);
	await assert.rejects(worker.close(), /IPC disconnected/);
	assert.equal(kills, 1);
	assert.equal(disposed, 1);
});

test("sampling failures stop ticks, release all handles at end and allow a clean next phase", async t => {
	const { processMeter } = await import("../" + folder + "/metrics.mjs");
	t.mock.timers.enable({ apis: ["setInterval"] });
	let reads = 0, fail = -1;
	const closed: number[] = [];
	const meter = processMeter((_access: number, _inherit: number, pid: number) => pid,
		(pid: number) => { reads++; return pid !== fail; }, (pid: number) => closed.push(pid));
	meter.begin();
	meter.join(process.pid + 1);
	fail = process.pid + 1;
	t.mock.timers.tick(10);
	assert.equal(reads, 3);
	t.mock.timers.tick(100);
	assert.equal(reads, 3);
	assert.throws(() => meter.end(), /Incomplete process memory sample/);
	assert.deepEqual(closed, [process.pid, process.pid + 1]);
	fail = process.pid;
	assert.throws(() => meter.begin(), /Incomplete process memory sample/);
	assert.equal(closed.length, 3);
	fail = -1;
	meter.begin(process.pid + 2);
	t.mock.timers.tick(10);
	assert.equal(meter.end().n, 3);
	assert.equal(closed.length, 4);
	assert.equal(closed.at(-1), process.pid + 2);
});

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
