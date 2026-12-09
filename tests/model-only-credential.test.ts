import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

const cli = fileURLToPath(new URL("../packages/coding-agent/dist/cli.js", import.meta.url));

test("model-only credential commands resolve configured sources and preserve credential kinds", t => {
	const fixture = createOwnedTaskFixture("model-only-auth-");
	t.after(() => fixture.cleanup());
	const root = fixture.root;
	const config = join(root, "config");
	mkdirSync(config);
	const env = {
		PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
		HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
		TMP: root, TEMP: root, TMPDIR: root, SP_CODING_AGENT_DIR: root,
		DEEPSEEK_API_KEY: "synthetic-env-key",
	};
	const print = (kind: string, ...args: string[]) => {
		const result = spawnSync(process.execPath, [cli, "auth", kind, ...args], {
			env, cwd: root, encoding: "utf8", timeout: 30_000,
		});
		assert.ifError(result.error);
		return result;
	};
	const model = ["--model", "deepseek-v4-flash"];
	const explicit = print("print-api-key", "--provider", "deepseek", ...model);
	assert.equal(explicit.status, 0);
	assert.equal(explicit.stdout.trim(), env.DEEPSEEK_API_KEY);
	const implicit = print("print-api-key", ...model);
	assert.equal(implicit.status, 0);
	assert.equal(implicit.stdout, explicit.stdout);
	const wrongKind = print("print-bearer-token", ...model);
	assert.equal(wrongKind.status, 1);
	assert.equal(wrongKind.stdout, "");
	const provider = {
		api: "openai-completions",
		apiKey: "synthetic-config-key",
		baseUrl: "https://fixture.invalid/v1",
		models: [{ id: "fixture-unique", name: "Unique" }],
	};
	const modelsPath = join(config, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: { fixture: provider } }));
	const configured = print("print-api-key", "--model", "fixture-unique");
	assert.equal(configured.status, 0);
	assert.equal(configured.stdout.trim(), provider.apiKey);
	writeFileSync(modelsPath, JSON.stringify({ providers: { fixture: provider, another: provider } }));
	const ambiguous = print("print-api-key", "--model", "fixture-unique");
	assert.equal(ambiguous.status, 1);
	assert.equal(ambiguous.stdout, "");
	assert.match(ambiguous.stderr, /Multiple configured providers matched/);
	const unknown = print("print-api-key", "--model", "unmatched-fixture-id");
	assert.equal(unknown.status, 1);
	assert.equal(unknown.stdout, "");
	assert.match(unknown.stderr, /not found/);

	const oauth = { type: "oauth", access: "synthetic-access", refresh: "synthetic-refresh", expires: Date.now() + 7_200_000 };
	writeFileSync(join(config, "auth.json"), JSON.stringify({ openrouter: oauth }));
	const oauthModel = ["--model", "openrouter/auto"];
	const bearer = print("print-bearer-token", ...oauthModel);
	assert.equal(bearer.status, 0, bearer.stderr);
	assert.equal(bearer.stdout.trim(), oauth.access);
	const wrongOAuthKind = print("print-api-key", ...oauthModel);
	assert.equal(wrongOAuthKind.status, 1);
	assert.equal(wrongOAuthKind.stdout, "");
});
