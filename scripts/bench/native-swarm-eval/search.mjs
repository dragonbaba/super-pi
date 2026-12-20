import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { rgPath } from "@vscode/ripgrep";
import { createGrepToolDefinition } from "../packages/coding-agent/src/core/tools/grep.ts";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

const fixture = createOwnedTaskFixture("context-oracle-");
process.env.PATH = dirname(rgPath) + delimiter + process.env.PATH;
const file = join(fixture.root, "edge.txt");
const split = String.prototype.split;
let source, reads = 0, splits = 0;
const tool = createGrepToolDefinition(fixture.root, { operations: {
	isDirectory: () => false,
	readFile() {
		reads++;
		if (source === undefined) throw Error("synthetic read failure");
		return source;
	},
} });
async function run(context, controller = new AbortController()) {
	const signal = controller.signal;
	try { return await tool.execute("edge", { path: file, pattern: "HIT", context }, signal); }
	finally { assert.equal(getEventListeners(signal, "abort").length, 0); }
}

try {
	writeFileSync(file, "HIT\n" + "f\n".repeat(65536) + "HIT\n");
	source = "HIT\n" + ("x".repeat(127) + "\n").repeat(65536) + "HIT\n";
	String.prototype.split = function (...args) {
		if (this === source) splits++;
		return split.apply(this, args);
	};
	const small = await run(1);
	String.prototype.split = split;
	assert.equal(reads, 1);
	assert.match(small.content[0].text, /^edge.txt:1: HIT\nedge.txt-2- x{127}\nedge.txt-65537- x{127}\nedge.txt:65538: HIT\nedge.txt-65539- $/);
	writeFileSync(file, "HIT\n");
	source = undefined;
	assert.match((await run(1)).content[0].text, /unable to read file/);
	const cancel = new AbortController();
	cancel.abort();
	await assert.rejects(run(1, cancel), /abort/i);
	source = "x\n".repeat(160000);
	let overflow = false, bytes = 0;
	try {
		const large = await run(160000);
		const truncation = large.details.truncation;
		assert.equal(truncation.totalLines, 160001);
		let expected = 0;
		const prefix = [];
		for (let i = 1; i <= 160001; i++) {
			const row = i === 1 ? "edge.txt:1: x" : "edge.txt-" + i + "- " + (i === 160001 ? "" : "x");
			expected += Buffer.byteLength(row) + (i === 1 ? 0 : 1);
			if (expected <= 51200) prefix.push(row);
		}
		bytes = truncation.totalBytes;
		assert.equal(bytes, expected);
		assert.equal(truncation.content, prefix.join("\n"));
		assert.equal(truncation.outputBytes, Buffer.byteLength(truncation.content));
		assert.ok(large.content[0].text.startsWith(truncation.content));
	} catch (error) {
		if (!/maximum call stack size exceeded/i.test(error.message)) throw error;
		overflow = true;
	}
	console.log(JSON.stringify({ splits, overflow, bytes }));
} finally {
	String.prototype.split = split;
	fixture.cleanup();
}
