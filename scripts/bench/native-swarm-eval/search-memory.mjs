// Standalone process per workload. No edits or hooks into grep implementation code.
import assert from "node:assert/strict";
import cp from "node:child_process";
import { getEventListeners } from "node:events";
import { closeSync, openSync, writeFileSync, writeSync } from "node:fs";
import fs from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { rgPath } from "@vscode/ripgrep";
import { createOwnedTaskFixture } from "./helpers/owned-task-fixture.ts";

const fixture = createOwnedTaskFixture("search-live-");
const file = join(fixture.root, "edge.txt");
const mode = process.argv[2];
const children = [];
const spawn = cp.spawn, read = fs.readFile;
let diskReads = 0, callbacks = 0, live = 0, cancel;
cp.spawn = function (...args) {
	const child = spawn(...args);
	children.push(child);
	return child;
};
fs.readFile = function (path, ...args) {
	if (String(path) === file) diskReads++;
	return read(path, ...args);
};
syncBuiltinESMExports();
process.env.PATH = dirname(rgPath) + delimiter + process.env.PATH;
function heap() {
	globalThis.gc();
	return process.memoryUsage().heapUsed;
}
function writeLines(count, size) {
	const fd = openSync(file, "w");
	try {
		const line = "HIT" + "x".repeat(size) + "\n";
		for (let i = 0; i < count; i++) writeSync(fd, line);
	} finally { closeSync(fd); }
}
const shortView = "HIT-context\n".repeat(48);
function readFile() {
	if (cancel) cancel.abort();
	if (callbacks++ === 0) live = heap();
	return shortView;
}
async function execute(tool, context, abort = false, pattern = "HIT") {
	const controller = new AbortController();
	cancel = abort ? controller : undefined;
	try {
		return await tool.execute("edge", { path: file, context, pattern, limit: 100 }, controller.signal);
	} finally {
		cancel = undefined;
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	}
}
async function drain() {
	await turn();
	for (const child of children) {
		assert.ok(child.exitCode !== null || child.signalCode !== null, "search child still active");
		assert.ok(!child.stdout || child.stdout.destroyed);
		assert.ok(!child.stderr || child.stderr.destroyed);
	}
	children.length = 0;
}
function sampledBytes(head) {
	let total = 0;
	const pending = [head];
	while (pending.length) {
		const node = pending.pop();
		total += node.selfSize;
		if (node.children) for (const child of node.children) pending.push(child);
	}
	return total;
}
try {
	const { createGrepToolDefinition } = await import("../packages/coding-agent/src/core/tools/grep.ts");
	const tool = createGrepToolDefinition(fixture.root, { operations: { isDirectory: () => false, readFile } });
	writeLines(48, 8);
	await execute(tool, 1);
	await drain();
	const initial = heap();
	const metrics = { mode };
	if (mode === "live") {
		const rounds = [];
		for (const size of [8, 262144, 262144, 262144]) {
			writeLines(48, size);
			await turn();
			const before = heap();
			callbacks = 0;
			const result = await execute(tool, 1);
			assert.equal(callbacks, 1);
			assert.equal(result.content[0].text.split(": HIT-context").length - 1, 48);
			assert.ok(!result.content[0].text.includes("xxxxxxxx"));
			await drain();
			rounds.push({ size, live: live - before, retained: heap() - initial });
		}
		metrics.rounds = rounds;
	} else if (mode === "peak") {
		writeFileSync(file, "HIT\n");
		const view = "x\n".repeat(160000);
		const large = createGrepToolDefinition(fixture.root, { operations: { isDirectory: () => false, readFile: () => view } });
		const inspector = new Session();
		inspector.connect();
		try {
			await inspector.post("HeapProfiler.enable");
			await inspector.post("HeapProfiler.startSampling", { samplingInterval: 16384,
				includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
			const rss = process.resourceUsage().maxRSS;
			const result = await execute(large, 160000);
			metrics.peakKiB = process.resourceUsage().maxRSS;
			metrics.increaseKiB = metrics.peakKiB - rss;
			assert.equal(result.details.truncation.totalBytes, 2928912);
			metrics.sampled = sampledBytes((await inspector.post("HeapProfiler.stopSampling")).profile.head);
		} finally { inspector.disconnect(); }
		await drain();
	} else {
		assert.equal(mode, "lifecycle");
		await assert.rejects(execute(tool, 1, true), /abort/i);
		await drain();
		await assert.rejects(execute(tool, 1, false, "["), /regex parse error/);
		await drain();
		const native = createGrepToolDefinition(fixture.root);
		diskReads = 0;
		const result = await execute(native, 1);
		assert.match(result.content[0].text, /HITxxxxxxxx/);
		assert.equal(diskReads, 0);
		metrics.children = children.length;
		await drain();
	}
	console.log(JSON.stringify(metrics));
} finally {
	cp.spawn = spawn;
	fs.readFile = read;
	syncBuiltinESMExports();
	fixture.cleanup();
}
