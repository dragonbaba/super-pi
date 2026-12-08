import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadSkillsFromDir } from "../packages/coding-agent/src/core/skills.ts";
import { removeOwnedFixture } from "./helpers/owned-fixture-cleanup.ts";

test("keeping discovery metadata releases the source documents", async t => {
	const root = mkdtempSync(join(tmpdir(), "sp-skill-fields-"));
	t.after(() => removeOwnedFixture(root));
	const inspector = new Session();
	inspector.connect();
	t.after(() => inspector.disconnect());

	const count = 24;
	const bodyLength = 1024 * 1024;
	for (let index = 0; index < count; index++) {
		const name = "synthetic-skill-" + index;
		const dir = join(root, name);
		mkdirSync(dir);
		writeFileSync(join(dir, "SKILL.md"), "---\nname: " + name + "\ndescription: Description of " + name + "\n---\n" + "x".repeat(bodyLength));
	}

	async function retainedBytes() {
		await inspector.post("HeapProfiler.collectGarbage");
		await inspector.post("HeapProfiler.collectGarbage");
		const { heapUsed, external } = process.memoryUsage();
		return heapUsed + external;
	}
	const options = { dir: root, source: "user" };
	loadSkillsFromDir(options);
	const before = await retainedBytes();
	const { skills, diagnostics } = loadSkillsFromDir(options);
	const retained = await retainedBytes() - before;
	assert.equal(skills.length, count);
	assert.equal(diagnostics.length, 0);
	for (const skill of skills) assert.equal(skill.description, "Description of " + skill.name);
	assert.ok(retained < count * bodyLength / 2, `Discovery retained ${retained} bytes for ${count} small records`);
	t.diagnostic(`sourceBytes=${count * bodyLength} retainedDelta=${retained}`);
});
