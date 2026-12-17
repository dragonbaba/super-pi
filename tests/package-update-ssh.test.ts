import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { DefaultPackageManager } from "../packages/coding-agent/src/core/package-manager.ts";
import { SettingsManager } from "../packages/coding-agent/src/core/settings-manager.ts";
import { removeOwnedFixture } from "./helpers/owned-fixture-cleanup.ts";

const source = "git:git@github.com:fixture/pkg.git";

// Stand in for git and the remote transport. Fail the probe if the default
// transport would try to prompt. No remote, key or credential helper is used.
const fakeGit = String.raw`
const fs = require("node:fs");
const env = process.env;
const [command, ...args] = process.argv.slice(2);
if (command === "rev-parse") {
	if (args[0] === "HEAD") console.log("a".repeat(40));
	else console.log("origin/main");
} else if (command === "config") {
	if (env.FIXTURE_CONFIG_FAIL || args.join(" ") !== "--name-only --get-regexp ^core[.]sshcommand$") process.exit(2);
	if (env.FIXTURE_SSH_CONFIG === undefined) process.exit(1);
	console.log("core.sshcommand");
} else if (command === "ls-remote") {
	const ssh = env.GIT_SSH_COMMAND ?? env.FIXTURE_SSH_CONFIG ?? env.GIT_SSH;
	const prompt = env.GIT_TERMINAL_PROMPT !== "0" || (!ssh || ssh === "ssh");
	fs.appendFileSync(env.FIXTURE_LOG, JSON.stringify([args, ssh, prompt]) + "\n");
	if (prompt || env.FIXTURE_REFUSED) process.exit(128);
	if (args[1] === "HEAD") console.log("b".repeat(40) + "\tHEAD");
} else process.exit(3);
`;

function fixture(t: TestContext) {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sp-git-probe-")));
	const bin = join(root, "fake git");
	const log = join(root, "calls.jsonl");
	mkdirSync(bin);
	mkdirSync(join(root, "git", "github.com", "fixture", "pkg"), { recursive: true });
	const isWindows = process.platform === "win32";
	const git = join(bin, isWindows ? "git.cmd" : "git");
	writeFileSync(join(bin, "probe.cjs"), fakeGit);
	writeFileSync(git, isWindows ? '@echo off\r\n"%FIXTURE_NODE%" "%~dp0probe.cjs" %*\r\n' : '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_PROBE" "$@"\n');
	chmodSync(git, 0o755);
	const original = process.env;
	const env = { ...original };
	for (const key of Object.keys(env)) {
		if (/^(PATH|GIT_.*|SP_OFFLINE|FIXTURE_.*)$/i.test(key)) delete env[key];
	}
	process.env = { ...env, PATH: isWindows ? bin + delimiter + dirname(original.ComSpec!) : bin, FIXTURE_NODE: process.execPath, FIXTURE_PROBE: join(bin, "probe.cjs"),
		FIXTURE_LOG: log, GIT_TERMINAL_PROMPT: "1" };
	t.after(() => { process.env = original; return removeOwnedFixture(root); });
	const settingsManager = SettingsManager.inMemory({ packages: [source] });
	const manager = new DefaultPackageManager({ agentDir: root, cwd: root, settingsManager });
	return {
		manager,
		calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [],
	};
}

test("background update checks disable Git and SSH prompts on both remote refs without changing the parent", async t => {
	const { manager, calls } = fixture(t);
	const updates = await manager.checkForAvailableUpdates();
	assert.deepEqual(calls(), [
		[["origin", "refs/heads/main"], "ssh -o BatchMode=yes", false],
		[["origin", "HEAD"], "ssh -o BatchMode=yes", false],
	]);
	assert.deepEqual(updates.map(update => update.source), [source]);
	assert.equal(process.env.GIT_TERMINAL_PROMPT, "1");
	assert.equal(process.env.GIT_SSH_COMMAND, undefined);
});

for (const variable of ["GIT_SSH_COMMAND", "GIT_SSH", "FIXTURE_SSH_CONFIG"]) {
	test("update probes honor explicit " + variable, async t => {
		const { manager, calls } = fixture(t);
		process.env[variable] = "transport wrapper";
		assert.equal((await manager.checkForAvailableUpdates()).length, 1);
		assert.deepEqual(calls()[0], [["origin", "refs/heads/main"], "transport wrapper", false]);
	});
}

test("offline checks skip Git, transport failure is quiet and the next check can succeed", async t => {
	const { manager, calls } = fixture(t);
	process.env.SP_OFFLINE = "1";
	assert.deepEqual(await manager.checkForAvailableUpdates(), []);
	assert.deepEqual(calls(), []);
	delete process.env.SP_OFFLINE;
	process.env.FIXTURE_CONFIG_FAIL = "1";
	assert.deepEqual(await manager.checkForAvailableUpdates(), []);
	assert.deepEqual(calls(), []);
	delete process.env.FIXTURE_CONFIG_FAIL;
	process.env.FIXTURE_REFUSED = "1";
	assert.deepEqual(await manager.checkForAvailableUpdates(), []);
	assert.equal(calls().length, 1);
	delete process.env.FIXTURE_REFUSED;
	assert.equal((await manager.checkForAvailableUpdates()).length, 1);
	assert.equal(calls().length, 3);
});
