import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatSkillsForPrompt, loadSkillsFromDir, readSkillMetadataSource } from "../packages/coding-agent/src/core/skills.ts";
import { removeOwnedFixture } from "./helpers/owned-fixture-cleanup.ts";
import { collectSkillUsage } from "../packages/coding-agent/src/core/skill-usage.ts";
import type { SessionEntry } from "../packages/coding-agent/src/core/session-manager.ts";

test("discovery probes short headers, preserves split UTF-8 and reloads without stale metadata", t => {
	const root = mkdtempSync(join(tmpdir(), "sp-skill-header-"));
	t.after(() => removeOwnedFixture(root));
	const dir = join(root, "example");
	mkdirSync(dir);
	const path = join(dir, "SKILL.md");
	const discover = () => loadSkillsFromDir({ dir: root, source: "user" });
	for (const eol of ["\r\n", "\n", "\r"]) {
		const head = ["\uFEFF---", "name: example", "description: 中文", "---", ""].join(eol);
		writeFileSync(path, head + "private-body".repeat(100000));
		assert.ok(readSkillMetadataSource(path).length <= 4096);
		assert.equal(discover().skills[0]?.description, "中文");
		const direct = [
			{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "read", id: "r", arguments: { path } }] } },
			{ type: "message", message: { role: "toolResult", toolName: "read", toolCallId: "r", isError: false,
				content: [{ type: "text", text: head + "[guide](guide.md)" }] } },
		] as SessionEntry[];
		assert.deepEqual(collectSkillUsage(direct, discover().skills, root), { expandedBlocks: 0, readCalls: 1, bodyPreviews: 1 });
		const ranged = [direct[0], { type: "message", message: { role: "toolResult", toolName: "read", toolCallId: "r", isError: false,
			content: [{ type: "text", text: "[Showing lines 1-5 of 12 (5 lines limit). Lines 6-12 omitted. Continue with offset=6.]\n" + head + "Body" }] } }] as SessionEntry[];
		assert.equal(collectSkillUsage(ranged, discover().skills, root).bodyPreviews, 1);
		assert.equal(collectSkillUsage(direct.slice(1), discover().skills, root).readCalls, 0);
	}
	const head = "---\nname: example\n# ";
	writeFileSync(path, head + "x".repeat(4095 - head.length) + "测\ndescription: refreshed\n---\nBody");
	assert.equal(discover().skills[0]?.description, "refreshed");
	const start = "---\nname: example\ndescription: hidden\ndisable-model-invocation: true\n#";
	writeFileSync(path, start + "x".repeat(4093 - start.length) + "\n---\nBody");
	const current = discover();
	assert.equal(current.skills.length, 1);
	assert.equal(formatSkillsForPrompt(current.skills), "");
	writeFileSync(path, "---\ndescription: missing delimiter\n" + "x".repeat(5000));
	assert.equal(discover().skills.length, 0);
	assert.ok(discover().diagnostics.length);
});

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
