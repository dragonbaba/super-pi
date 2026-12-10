import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { createJiti } from "jiti";

const root = new URL("../../", import.meta.url);
const file = "packages/coding-agent/src/modes/interactive/components/tree-selector.ts";
const filename = fileURLToPath(new URL(file, root));
const revision = process.argv[2];
const source = revision
	? execFileSync("git", ["show", `${revision}:${file}`], { cwd: root, encoding: "utf8" })
	: readFileSync(filename, "utf8");
const jiti = createJiti(import.meta.url);
const { TreeSelectorComponent } = await jiti.evalModule(source, { filename, async: true });
const { initTheme } = await jiti.import("../../packages/coding-agent/src/modes/interactive/theme/theme.ts");
initTheme("dark");

function node(id, parentId) {
	return { entry: { id, parentId, type: "message", timestamp: "2026-01-01", message: { role: "user", content: id + "!" } }, children: [] };
}
const tree = node("m0", null);
let tip = tree;
for (let i = 1; i <= 256; i++) {
	const main = node("m" + i, tip.entry.id);
	tip.children.push(main, node("s" + i, tip.entry.id));
	tip = main;
}

function construct() {
	return new TreeSelectorComponent([tree], tip.entry.id, 24, () => {}, () => {}).getTreeList();
}

function sweep(list) {
	for (let i = 0; i < list.filteredNodes.length; i++) {
		list.selectedIndex = i;
		const selected = list.filteredNodes[i].node.entry.id + "!";
		assert.ok(list.render(80).some(line => stripVTControlCharacters(line).includes(selected)), selected);
	}
}

function summarizeProfile(head) {
	const stack = [head];
	const sites = new Map();
	let sampledBytes = 0;
	while (stack.length) {
		const frame = stack.pop();
		const { url, functionName, lineNumber } = frame.callFrame;
		if (frame.selfSize) {
			sampledBytes += frame.selfSize;
			const key = `${functionName} ${url}:${lineNumber + 1}`;
			sites.set(key, (sites.get(key) ?? 0) + frame.selfSize);
		}
		for (const child of frame.children ?? []) stack.push(child);
	}
	return { sampledBytes, topSites: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 8) };
}

async function profile(operation) {
	const inspector = new Session();
	inspector.connect();
	try {
		await inspector.post("HeapProfiler.startSampling", {
			samplingInterval: 4096, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
		});
		operation();
		const { profile } = await inspector.post("HeapProfiler.stopSampling");
		return summarizeProfile(profile.head);
	} finally {
		inspector.disconnect();
	}
}

const median = samples => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
async function measure() {
	const list = construct();
	const rows = list.filteredNodes.length;
	assert.equal(new Set(list.filteredNodes.map(row => row.node.entry.id)).size, 513);
	assert.equal(rows, 513);
	list.maxVisibleLines = 1;
	const times = [], cpu = [];
	for (let i = 0; i < 7; i++) {
		const started = performance.now(), usage = process.cpuUsage();
		sweep(list);
		times.push(performance.now() - started);
		const elapsed = process.cpuUsage(usage);
		cpu.push((elapsed.user + elapsed.system) / 1000);
	}
	const maxIndent = Math.max(...list.filteredNodes.map(row => row.indent));
	return { ref: new WeakRef(list), rows, maxIndent, wallMs: median(times), cpuMs: median(cpu) };
}

global.gc();
const heap = process.memoryUsage().heapUsed, peak = process.resourceUsage().maxRSS;
const { ref, ...metrics } = await measure();
for (let i = 0; i < 6; i++) {
	await nextTurn();
	global.gc();
}
assert.equal(ref.deref(), undefined, "selector retained after close");
const retainedHeapDelta = process.memoryUsage().heapUsed - heap;
const peakDeltaKiB = process.resourceUsage().maxRSS - peak;

// Keep inspector overhead and fixture verification separate from timed sweeps.
let profileList;
const setupProfile = await profile(() => { profileList = construct(); });
profileList.maxVisibleLines = 1;
const sweepProfile = await profile(() => sweep(profileList));
console.log(JSON.stringify({ revision: revision ?? "working tree", ...metrics, released: true, retainedHeapDelta,
	peakDeltaKiB, setupProfile, sweepProfile }, null, 2));
