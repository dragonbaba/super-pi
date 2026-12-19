import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { now } from "./workload.mjs";

export function environment(root) {
	const env = { TMP: root, TEMP: root, TMPDIR: root, HOME: root, USERPROFILE: root,
		SP_CODING_AGENT_DIR: join(root, "agent"), SP_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
		SP_OFFLINE: "1", NODE_DISABLE_COMPILE_CACHE: "1", TZ: "UTC", NO_COLOR: "1" };
	for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATH", "PATHEXT", "LANG"]) {
		if (process.env[key]) env[key] = process.env[key];
	}
	return env;
}

// C measures CLI boot through complete process exit with one local text
// response. No tool or multi-turn equivalence is claimed for this reference.
export function oneShot(root) {
	const start = now();
	const output = execFileSync(process.execPath, [
		fileURLToPath(new URL("../../../packages/coding-agent/dist/cli.js", import.meta.url)),
		"--mode", "json", "--subagent-stream", "-p", "--no-session", "--no-extensions", "--extension",
		fileURLToPath(new URL("./cli-fixture.mjs", import.meta.url)), "--no-skills", "--no-context-files",
		"--no-tools", "--no-prompt-templates", "--no-themes", "--no-mcp", "--offline",
		"--model", "swarm-fixture/fixture", "offline",
	], { cwd: root, env: environment(root), windowsHide: true, encoding: "utf8", timeout: 20000,
		stdio: ["ignore", "pipe", "pipe"], maxBuffer: 65536 });
	const ms = now() - start;
	const rows = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
	assert.ok(rows.some(x => x.type === "message_end" && x.message.content[0].text === "complete"));
	assert.ok(rows.some(x => x.type === "agent_settled" && !x.aborted));
	return { ms, bytes: Buffer.byteLength(output) };
}
