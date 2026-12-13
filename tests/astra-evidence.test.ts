import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { encodeAstraEvidence, saveAstraEvidence } from "../scripts/bench/astra-evidence.ts";

const model = "gpt-6.3-astra";
const document = readFileSync(new URL("../docs/evidence/astra-thinking-modes.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");

function capture(header: string) {
	const section = document.split("## " + header + "\n")[1].split("\n## ")[0];
	const rows = section.split("\n").filter(line => line.startsWith("| ")).slice(2);
	assert.equal(rows.length, 3);
	const digest = section.match(/SHA-256 `([a-f0-9]{64})`/);
	assert.ok(digest);
	return { section, sha256: digest[1], rows: rows.map(row => row.slice(2, -2).split(" | ")) };
}

function count(cell: string) {
	assert.match(cell, /^(?:0|[1-9]\d{0,2}(?:,\d{3})*)$/);
	return Number(cell.replaceAll(",", ""));
}

function usage(input: string, cached: string, output: string) {
	return { input: count(input), cacheRead: cached === "null" ? null : count(cached), output: count(output) };
}

for (const header of ["Persistent continuation", "Persistent with a shared task budget"]) test(`${header} reconstructs the redacted capture including the post-compaction user`, () => {
	const { rows, sha256 } = capture(header);
	const results = rows.map(([turn, send, user, persistent, echoed, input, cached, output], i) => {
		assert.equal(send, ["Full", "Delta", "Delta after native compaction"][i]);
		return { turn: count(turn), delta: send !== "Full", user: count(user), persistent: count(persistent),
			echoed: echoed === "Yes", ...usage(input, cached, output) };
	});
	assert.equal(encodeAstraEvidence({ model, compaction: "websocket-delta", results }).sha256, sha256);
});

for (const header of ["Ultra and session behavior", "Ultra with allowed tools"]) test(`${header} reconstructs the separate parent, child and result steps`, () => {
	const { rows, section, sha256 } = capture(header);
	const outcome = section.match(/Scout calls (\d+), exact echo (Yes|No)\./);
	assert.ok(outcome);
	const [request, child, answer] = rows.map(([role, effort, guided, input, cached, output], i) => {
		assert.equal(role, ["Parent call", "Isolated child", "Parent answer"][i]);
		assert.match(guided, /^(Yes|No)$/);
		assert.equal(effort, "xhigh");
		return { effort, delegation: guided === "Yes", ...usage(input, cached, output) };
	});
	assert.equal(encodeAstraEvidence({ model, calls: Number(outcome[1]), echoed: outcome[2] === "Yes",
		request, child, answer }).sha256, sha256);
});

test("redacted output preserves missing and zero cache usage, excludes extra fields and never overwrites a run", t => {
	const root = mkdtempSync(join(tmpdir(), "astra-evidence-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const step = { effort: "xhigh" as const, delegation: true, cacheRead: 0, input: 20, output: 6, text: "private" };
	const probe = { model, calls: 1, echoed: true, request: step, answer: step, sessionId: "private",
		child: { ...step, delegation: false, cacheRead: null } };
	const first = saveAstraEvidence(probe, root);
	const second = saveAstraEvidence(probe, root);
	assert.notEqual(first.path, second.path);
	assert.equal(first.sha256, second.sha256);
	const line = readFileSync(join(root, first.path), "utf8");
	assert.equal(line, first.line);
	assert.ok(!line.includes("private"));
	assert.equal(JSON.parse(line).request.cacheRead, 0);
	assert.equal(JSON.parse(line).child.cacheRead, null);
	assert.throws(() => encodeAstraEvidence({ ...probe, child: step }), /Ultra step/);
	assert.throws(() => encodeAstraEvidence({ ...probe, calls: 0 }), /scout/);
	for (const value of [-1, NaN, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => encodeAstraEvidence({ ...probe, request: { ...step, cacheRead: value } }), /count/);
	}
});
