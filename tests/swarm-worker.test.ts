import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { decode, encode } from "../packages/coding-agent/src/core/files/subagent-parent-client.ts";
import { workerEntry, workerEnvironment } from "../packages/coding-agent/src/core/swarm/backend.ts";
import { workerApis } from "../packages/coding-agent/src/core/swarm/protocol.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

test("Swarm status publication compares primitive slots without a roster walk or per-event closures", () => {
	const code = readFileSync(new URL("../packages/coding-agent/src/core/swarm/team.ts", import.meta.url), "utf8");
	const source = ts.createSourceFile("team.ts", code, ts.ScriptTarget.Latest, true);
	let publishers = 0;
	function check(node: ts.Node) {
		assert.ok(!ts.isIterationStatement(node, false) && !ts.isNewExpression(node) && !ts.isFunctionLike(node)
			&& !ts.isObjectLiteralExpression(node) && !ts.isArrayLiteralExpression(node));
		if (ts.isCallExpression(node)) assert.equal(node.expression.getText(), "this.#publish");
		ts.forEachChild(node, check);
	}
	function visit(node: ts.Node) {
		if (ts.isMethodDeclaration(node) && node.name.getText() === "publish" && node.body) {
			check(node.body);
			publishers++;
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	assert.equal(publishers, 1);
});

test("worker event filtering never allocates or publishes progress and uses one stable subscription", () => {
	const code = readFileSync(new URL("../packages/coding-agent/src/core/swarm/worker.ts", import.meta.url), "utf8");
	const source = ts.createSourceFile("worker.ts", code, ts.ScriptTarget.Latest, true);
	let filters = 0, subscriptions = 0;
	function check(node: ts.Node) {
		assert.ok(!ts.isCallExpression(node) && !ts.isNewExpression(node) && !ts.isFunctionLike(node)
			&& !ts.isObjectLiteralExpression(node) && !ts.isArrayLiteralExpression(node));
		ts.forEachChild(node, check);
	}
	function visit(node: ts.Node) {
		if (ts.isFunctionDeclaration(node) && node.name?.text === "assistantEnd" && node.body) {
			check(node.body);
			assert.match(node.body.getText(), /event\.type === "message_end" && event\.message\.role === "assistant"/);
			filters++;
		}
		if (ts.isCallExpression(node) && node.expression.getText().endsWith(".subscribe")) {
			assert.equal(node.arguments[0].getText(), "report");
			assert.equal(node.arguments[1].getText(), "{ filter: assistantEnd }");
			subscriptions++;
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	assert.equal(filters, 1);
	assert.equal(subscriptions, 1);
});

test("compiled worker boots with one lazy adapter, no CLI, extensions, local tools or inherited credentials", { timeout: 45_000 }, async t => {
	const owned = createOwnedTaskFixture("swarm-worker-");
	t.after(() => owned.cleanup());
	assert.deepEqual(Object.keys(workerEnvironment()).sort(), ["SystemRoot", "TEMP", "TMP", "TMPDIR"]);
	for (const api of workerApis) {
		const file = join(owned.root, api + ".json");
		const hook = [
			'import { registerHooks } from "node:module";',
			'import { writeFileSync } from "node:fs";',
			'const seen = []; registerHooks({load(url, ctx, next) {',
			'if (url.startsWith("file:")) seen.push(new URL(url).pathname); return next(url, ctx); }});',
			'process.on("exit", () => writeFileSync(' + JSON.stringify(file) + ', JSON.stringify(seen)));',
		].join("\n");
		const proc = fork(workerEntry, [], { env: workerEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: ["--import", "data:text/javascript," + encodeURIComponent(hook)] });
		const exit = once(proc, "close");
		const terminate = () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); };
		t.signal.addEventListener("abort", terminate, { once: true });
		try {
			let ready = false;
			proc.on("message", packet => {
				if (typeof packet === "string") {
					const { id } = decode(packet);
					proc.send(encode({ id, ok: true, profile: { mode: "host-write", cwd: owned.root }, tools: [] }));
				} else {
					ready = (packet as { op: string }).op === "ready";
					if (proc.connected) proc.send({ op: "stop" });
				}
			});
			proc.send({ op: "start", model: { api, id: "fixture", provider: "fixture" }, workerId: "test",
				shared: false, systemPrompt: "audit", thinking: "off" });
			assert.equal((await exit)[0], 0, api);
			assert.ok(ready, api);
			const loaded: string[] = JSON.parse(readFileSync(file, "utf8"));
			const adapters = workerApis.filter(name => loaded.some(url => url.endsWith("/api/" + name + ".js")));
			assert.deepEqual(adapters, [api]);
			assert.ok(loaded.some(url => url.endsWith("/files/subagent-parent-client.js")));
			const hostModules = /\/(?:tui|jiti|mcp|interactive|extensions|harness|core\/tools)\/|\/(?:cli|sdk|agent-session|subagent-execution)\.js$/i;
			assert.deepEqual(loaded.filter(url => hostModules.test(url)), []);
		} finally {
			t.signal.removeEventListener("abort", terminate);
			terminate();
		}
	}
});
