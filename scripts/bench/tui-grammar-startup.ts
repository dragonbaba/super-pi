import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import hljs from "highlight.js/lib/core.js";
import { loadAllHighlightLanguages } from "../../packages/coding-agent/dist/utils/syntax-highlight.js";

// Run each sample in a fresh process. Measure the gap between check phases,
// including the part before the first callback and the final publication.
const eager = hljs.listLanguages().length;
assert.equal(eager, 20);
globalThis.gc?.();
const baseline = process.memoryUsage().heapUsed;
const cpu = process.cpuUsage();
let turns = 0;
let peak = baseline;
let maxGapMs = 0;
let firstGapMs = 0;
const start = performance.now();
let previous = start;
function sample(): void {
	const now = performance.now();
	const gap = now - previous;
	if (turns === 0) firstGapMs = gap;
	maxGapMs = Math.max(maxGapMs, gap);
	previous = now;
	peak = Math.max(peak, process.memoryUsage().heapUsed);
}
function tick(): void {
	sample();
	turns++;
	timer = setImmediate(tick);
}
let timer = setImmediate(tick);
const ready = loadAllHighlightLanguages();
assert.equal(loadAllHighlightLanguages(), ready);
await ready;
clearImmediate(timer);
sample();
const elapsedMs = previous - start;
const cost = process.cpuUsage(cpu);
globalThis.gc?.();
const retained = process.memoryUsage().heapUsed - baseline;
const names = hljs.listLanguages();
const hash = createHash("sha256");
for (const name of names) {
	const language = hljs.getLanguage(name)!;
	hash.update(JSON.stringify([name, language.aliases, language.disableAutodetect]));
}
for (const language of ["html", "tsx", "json", "yml", "css", "ps1", "handlebars", "c++", "bash"]) {
	hash.update(hljs.highlight('const x = <p id="a">1</p>; # true', { language, ignoreIllegals: true }).value);
}
console.log(JSON.stringify({
	eager, full: names.length, turns, elapsedMs, firstGapMs, maxGapMs, cpuMs: (cost.user + cost.system) / 1000,
	peakHeapDelta: peak - baseline, liveHeapDelta: retained, digest: hash.digest("hex"),
}));
