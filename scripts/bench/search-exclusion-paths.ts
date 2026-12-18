import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Session } from "node:inspector/promises";
import { setImmediate as tick } from "node:timers/promises";
import ts from "typescript";
import { matchesExcluded, sameOrInsideRelativePath } from "../../packages/coding-agent/src/core/tools/grep.ts";
import { attachSearchExclusions, consumeSearchExclusions } from "../../packages/coding-agent/src/core/files/tool-path-authorization.ts";

assert.ok(global.gc, "Run with --expose-gc");

// Extract the exact production MXC worker path helpers without spawning a worker process.
const workerSource = ts.createSourceFile(
	"mxc-file-worker.mjs",
	readFileSync("packages/coding-agent/src/core/sandbox/mxc-file-worker.mjs", "utf8"),
	ts.ScriptTarget.Latest,
	true,
);
const workerHelpers = workerSource.statements.filter(
	node => ts.isFunctionDeclaration(node)
		&& ["isCaseIsolated", "hasDottedI", "samePath", "matchesAnyBase"].includes(node.name?.text ?? ""),
);
assert.equal(workerHelpers.length, 4);
const { samePath, matchesAnyBase } = new Function(
	"path",
	"const IGNORE_CASE = process.platform === 'win32' || path.sep === '\\\\';\n"
		+ workerHelpers.map(node => node.getText(workerSource)).join("\n")
		+ "\nreturn { samePath, matchesAnyBase };",
)(path) as {
	samePath: (left: string, right: string) => boolean;
	matchesAnyBase: (name: string, bases: readonly string[]) => boolean;
};

interface PairCase {
	name: string;
	candidate: string;
	excluded: string;
	expectZeroStringOps: boolean;
}

const pairCases: readonly PairCase[] = [
	{ name: "ascii-match", candidate: "secret/nested/file.ts", excluded: "secret", expectZeroStringOps: true },
	{ name: "ascii-same-len-mismatch", candidate: "secret/fileA.ts", excluded: "secret/fileB.ts", expectZeroStringOps: true },
	{ name: "ascii-diff-len-mismatch", candidate: "src/index.ts", excluded: "secret/private.txt", expectZeroStringOps: true },
	{ name: "cjk-same-len-mismatch", candidate: "项目A", excluded: "项目B", expectZeroStringOps: true },
	{ name: "cjk-diff-len-mismatch", candidate: "D:\\项目\\src", excluded: "D:\\项目\\config", expectZeroStringOps: true },
	{ name: "kelvin-vs-k", candidate: "\u212a-dir", excluded: "k-dir", expectZeroStringOps: true },
	{ name: "cafe-case-fold", candidate: "CAF\u00c9", excluded: "caf\u00e9", expectZeroStringOps: false },
	{ name: "dotted-i-length-change", candidate: "\u0130", excluded: "i\u0307", expectZeroStringOps: false },
	{ name: "dotted-i-equal-len-shifted", candidate: "\u0130i\u0307", excluded: "i\u0307\u0130", expectZeroStringOps: false },
];

const exclusionLists: ReadonlyArray<{ count: number; list: readonly string[] }> = [0, 1, 2, 128].map(count => ({
	count,
	list: Object.freeze(Array.from({ length: count }, (_, index) => `restricted-${String(index).padStart(3, "0")}/secret.txt`)),
}));

const PAIR_ITERATIONS = 50_000;
const LIST_ITERATIONS = 10_000;
const LIFECYCLE_CYCLES = 2_000;
const IGNORE_CASE = process.platform === "win32" || path.sep === "\\";

function countStringOps(fn: () => void): { toLowerCaseCalls: number; replaceAllCalls: number } {
	const origLower = String.prototype.toLowerCase;
	const origReplaceAll = String.prototype.replaceAll;
	let toLowerCaseCalls = 0;
	let replaceAllCalls = 0;
	String.prototype.toLowerCase = function toLowerCaseSpy(this: string) {
		toLowerCaseCalls++;
		return origLower.call(this);
	};
	String.prototype.replaceAll = function replaceAllSpy(this: string, searchValue: any, replaceValue: any) {
		replaceAllCalls++;
		return origReplaceAll.call(this, searchValue, replaceValue);
	};
	try {
		fn();
	} finally {
		String.prototype.toLowerCase = origLower;
		String.prototype.replaceAll = origReplaceAll;
	}
	return { toLowerCaseCalls, replaceAllCalls };
}

function summarizeProfile(head: any): { sampledBytes: number; topSites: Array<{ functionName: string; sampledBytes: number }> } {
	const pending = [head];
	const byName = new Map<string, number>();
	let sampledBytes = 0;
	while (pending.length) {
		const node = pending.pop()!;
		sampledBytes += node.selfSize;
		if (node.selfSize) {
			const name = node.callFrame.functionName || "(anonymous)";
			byName.set(name, (byName.get(name) ?? 0) + node.selfSize);
		}
		for (const child of node.children) pending.push(child);
	}
	const topSites = Array.from(byName.entries(), ([functionName, bytes]) => ({ functionName, sampledBytes: bytes }))
		.sort((a, b) => b.sampledBytes - a.sampledBytes)
		.slice(0, 6);
	return { sampledBytes, topSites };
}

async function collectFourGc(): Promise<number[]> {
	const heapAfterGc: number[] = [];
	for (let index = 0; index < 4; index++) {
		await tick();
		global.gc!();
		heapAfterGc.push(process.memoryUsage().heapUsed);
	}
	return heapAfterGc;
}

const inspector = new Session();
inspector.connect();

async function measureWorkload(label: string, iterations: number, fn: () => number) {
	global.gc!();
	const initialHeap = process.memoryUsage().heapUsed;
	const cpuStart = process.cpuUsage();
	const wallStart = performance.now();
	await inspector.post("HeapProfiler.startSampling", {
		samplingInterval: 1024,
		includeObjectsCollectedByMajorGC: true,
		includeObjectsCollectedByMinorGC: true,
	});
	const checksum = fn();
	const peakHeap = process.memoryUsage().heapUsed;
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	const elapsedMs = performance.now() - wallStart;
	const cpu = process.cpuUsage(cpuStart);
	const heapAfterGc = await collectFourGc();
	const { sampledBytes, topSites } = summarizeProfile(profile.head);
	return {
		label,
		iterations,
		checksum,
		elapsedMs: Number(elapsedMs.toFixed(3)),
		cpuUserMs: Number((cpu.user / 1000).toFixed(3)),
		cpuSystemMs: Number((cpu.system / 1000).toFixed(3)),
		sampledBytes,
		sampledBytesPerOp: Number((sampledBytes / iterations).toFixed(4)),
		topSites,
		initialHeap,
		peakHeap,
		heapAfterGc,
	};
}

function lifecycleStep(index: number, refs: WeakRef<object>[], assertCurrent: () => void): void {
	const id = "bench-" + index;
	const consumedInput = { pattern: "x", index };
	attachSearchExclusions(consumedInput, id, ["secret", "private.txt"], assertCurrent);
	const consumed = consumeSearchExclusions(id, consumedInput);
	assert.deepEqual(consumed, ["secret", "private.txt"]);
	refs.push(new WeakRef(consumedInput), new WeakRef(consumed as object));

	// Also verify unconsumed WeakMap entry releases when input becomes unreachable.
	const droppedInput = { pattern: "y", index };
	attachSearchExclusions(droppedInput, id + "-drop", ["secret"], assertCurrent);
	refs.push(new WeakRef(droppedInput));
}

async function measureLifecycle() {
	const refs: WeakRef<object>[] = [];
	const assertCurrent = () => {};
	global.gc!();
	const initialHeap = process.memoryUsage().heapUsed;
	await inspector.post("HeapProfiler.startSampling", {
		samplingInterval: 1024,
		includeObjectsCollectedByMajorGC: true,
		includeObjectsCollectedByMinorGC: true,
	});
	for (let index = 0; index < LIFECYCLE_CYCLES; index++) lifecycleStep(index, refs, assertCurrent);
	const peakHeap = process.memoryUsage().heapUsed;
	const { profile } = await inspector.post("HeapProfiler.stopSampling");
	const heapAfterGc = await collectFourGc();
	let retainedAfterFourGC = 0;
	for (const ref of refs) if (ref.deref()) retainedAfterFourGC++;
	assert.equal(retainedAfterFourGC, 0, "WeakMap/consumed exclusion objects must be released");
	const { sampledBytes, topSites } = summarizeProfile(profile.head);
	return {
		cycles: LIFECYCLE_CYCLES,
		weakRefsTracked: refs.length,
		retainedAfterFourGC,
		sampledBytes,
		topSites,
		initialHeap,
		peakHeap,
		heapAfterGc,
	};
}

try {
	const counters: Array<Record<string, unknown>> = [];
	for (const entry of pairCases) {
		const grepOps = countStringOps(() => {
			sameOrInsideRelativePath(entry.candidate, entry.excluded);
		});
		const mxcOps = countStringOps(() => {
			samePath(entry.candidate, entry.excluded);
		});
		if (entry.expectZeroStringOps) {
			assert.equal(grepOps.toLowerCaseCalls, 0, `grep toLowerCase on ${entry.name}`);
			assert.equal(grepOps.replaceAllCalls, 0, `grep replaceAll on ${entry.name}`);
			assert.equal(mxcOps.toLowerCaseCalls, 0, `mxc toLowerCase on ${entry.name}`);
			assert.equal(mxcOps.replaceAllCalls, 0, `mxc replaceAll on ${entry.name}`);
		}
		counters.push({
			case: entry.name,
			grepMatch: sameOrInsideRelativePath(entry.candidate, entry.excluded),
			mxcMatch: samePath(entry.candidate, entry.excluded),
			grepToLowerCase: grepOps.toLowerCaseCalls,
			grepReplaceAll: grepOps.replaceAllCalls,
			mxcToLowerCase: mxcOps.toLowerCaseCalls,
			mxcReplaceAll: mxcOps.replaceAllCalls,
		});
	}

	const pairResults = [];
	for (const entry of pairCases) {
		// Warm up outside sampling to avoid JIT tier-up skew.
		for (let i = 0; i < 2000; i++) {
			sameOrInsideRelativePath(entry.candidate, entry.excluded);
			samePath(entry.candidate, entry.excluded);
		}
		pairResults.push(await measureWorkload(`grep:${entry.name}`, PAIR_ITERATIONS, () => {
			let hits = 0;
			for (let i = 0; i < PAIR_ITERATIONS; i++) if (sameOrInsideRelativePath(entry.candidate, entry.excluded)) hits++;
			return hits;
		}));
		pairResults.push(await measureWorkload(`mxc:${entry.name}`, PAIR_ITERATIONS, () => {
			let hits = 0;
			for (let i = 0; i < PAIR_ITERATIONS; i++) if (samePath(entry.candidate, entry.excluded)) hits++;
			return hits;
		}));
	}

	const listResults = [];
	const cjkCandidate = "项目/模块/组件.ts";
	for (const { count, list } of exclusionLists) {
		const grepListOps = countStringOps(() => {
			assert.equal(matchesExcluded(cjkCandidate, list), false);
		});
		const mxcListOps = countStringOps(() => {
			assert.equal(matchesAnyBase(cjkCandidate, list), false);
		});
		assert.equal(grepListOps.toLowerCaseCalls, 0);
		assert.equal(grepListOps.replaceAllCalls, 0);
		assert.equal(mxcListOps.toLowerCaseCalls, 0);
		for (let i = 0; i < 1000; i++) {
			matchesExcluded(cjkCandidate, list);
			matchesAnyBase(cjkCandidate, list);
		}
		listResults.push({
			exclusions: count,
			grep: await measureWorkload(`matchesExcluded:${count}`, LIST_ITERATIONS, () => {
				let hits = 0;
				for (let i = 0; i < LIST_ITERATIONS; i++) if (matchesExcluded(cjkCandidate, list)) hits++;
				return hits;
			}),
			mxc: await measureWorkload(`matchesAnyBase:${count}`, LIST_ITERATIONS, () => {
				let hits = 0;
				for (let i = 0; i < LIST_ITERATIONS; i++) if (matchesAnyBase(cjkCandidate, list)) hits++;
				return hits;
			}),
		});
	}

	const lifecycle = await measureLifecycle();
	console.log(JSON.stringify({
		lane: "search-exclusion-paths",
		platform: process.platform,
		ignoreCase: IGNORE_CASE,
		objectPool: "not-used",
		counters,
		pairResults,
		listResults,
		lifecycle,
	}, null, 2));
} finally {
	inspector.disconnect();
}
