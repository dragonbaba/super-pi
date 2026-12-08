import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getExportTemplateDir } from "../packages/coding-agent/src/config.ts";
import { exportFromFile, exportSessionToHtml } from "../packages/coding-agent/src/core/export-html/index.ts";
import { CURRENT_SESSION_VERSION, SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import { initTheme } from "../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import { removeOwnedFixture } from "./helpers/owned-fixture-cleanup.ts";

test("CLI and session HTML exports preserve literal script assets and session data", async t => {
	initTheme("dark");
	const root = mkdtempSync(join(tmpdir(), "sp-html-export-"));
	t.after(() => removeOwnedFixture(root));
	const session = join(root, "session.jsonl");
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id: "export-fixture", timestamp: new Date(0).toISOString(), cwd: root };
	writeFileSync(session, JSON.stringify(header) + "\n");
	const manager = SessionManager.open(session, root);
	const outputs = [
		await exportFromFile(session, join(root, "cli.html")),
		await exportSessionToHtml(manager, undefined, join(root, "interactive.html")),
	];
	for (const file of outputs) {
		const bytes = readFileSync(file);
		for (const script of ["template.js", "vendor/highlight.min.js", "vendor/marked.min.js"]) {
			assert.ok(bytes.includes(readFileSync(join(getExportTemplateDir(), script))), script);
		}
		const match = bytes.toString().match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
		assert.ok(match);
		assert.deepEqual(JSON.parse(Buffer.from(match[1]!, "base64").toString()).header, header);
	}
});
