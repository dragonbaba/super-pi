import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createTool } from "../packages/coding-agent/src/core/tools/index.ts";

test("AST search on files returns structural ranges, capture positions and explicit incomplete results", async t => {
	const root = await fs.mkdtemp(path.join(tmpdir(), "ast-search-"));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const file = path.join(root, "sample.ts");
	const tool = createTool("ast_search", root);
	async function search(pattern: string) {
		const result = await tool.execute("sample", { path: "sample.ts", pattern });
		assert.equal(result.content[0].type, "text");
		return result.content[0].text;
	}
	const source = '// get(a)\r\nconst s = "get(b)";\r\nget(\r\n  value\r\n);';
	await fs.writeFile(file, source);
	assert.match(await search("get($KEY)"), /^1 match\(es\).*\n3-5 KEY=\[4:3,4:8\)$/);
	assert.match(await search("missing($A)"), /^0 match/);
	await assert.rejects(search("get("), /Malformed pattern/);
	assert.equal(await fs.readFile(file, "utf8"), source);
	await fs.writeFile(file, "get(value);\n".repeat(5000));
	const dense = await search("get($KEY)");
	assert.match(dense, /^Showing 200 matches; more omitted/);
	assert.equal(dense.split("\n").length, 201);
	await fs.writeFile(file, "get(value);\nconst = ;");
	assert.match(await search("get($KEY)"), /syntax errors/);
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(tool.execute("aborted", { path: "sample.ts", pattern: "get($KEY)" }, controller.signal));
});
