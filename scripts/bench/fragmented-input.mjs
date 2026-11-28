import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { Readable } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { attachJsonlLineReader } from "../../packages/coding-agent/src/modes/rpc/jsonl.ts";
import { StdinBuffer } from "../../packages/tui/src/stdin-buffer.ts";
import { byteChunks, runCodexSse, sseFrames, textEvents } from "../../tests/helpers/responses-sse-fixture.ts";

const chunk = "x".repeat(1024);
const fragments = 128;
const expected = chunk.repeat(fragments);
const pasteEnd = "\x1b[201~";
const events = textEvents();
events[1].delta = expected;
events[2].item.content[0].text = expected;
const chunks = byteChunks(sseFrames(events), 1024);
const owners = [];

function jsonl() {
	const stream = new Readable({ read() {} });
	let output;
	const detach = attachJsonlLineReader(stream, line => { output = line; });
	for (let i = 0; i < fragments; i++) stream.emit("data", chunk);
	stream.emit("data", "\r\n");
	detach();
	assert.equal(output, expected);
	assert.equal(stream.listenerCount("data"), 0);
	owners.push(new WeakRef(stream));
}

function paste() {
	const input = new StdinBuffer();
	let output;
	input.on("paste", text => { output = text; });
	input.process("\x1b[200~");
	for (let i = 0; i < fragments; i++) input.process(chunk);
	input.process(pasteEnd);
	input.destroy();
	assert.equal(output, expected);
	owners.push(new WeakRef(input));
}

async function codex() {
	const message = await runCodexSse(chunks);
	assert.equal(message.stopReason, "stop", message.errorMessage);
	assert.equal(message.content[0].text, expected);
	owners.push(new WeakRef(message));
}

async function scannedUnits(run) {
	const indexOf = String.prototype.indexOf;
	let units = 0;
	String.prototype.indexOf = function (needle, start = 0) {
		const end = indexOf.call(this, needle, start);
		if (needle === "\n" || needle === pasteEnd) {
			units += Math.max(0, (end < 0 ? this.length : end + needle.length) - start);
		}
		return end;
	};
	try { await run(); } finally { String.prototype.indexOf = indexOf; }
	return units;
}

const inspector = new Session();
inspector.connect();
try {
	for (const run of [codex, jsonl, paste]) {
		const delimiterSearchUnits = await scannedUnits(run);
		const inputUnits = run === codex ? chunks.reduce((total, chunk) => total + chunk.length, 0) : expected.length;
		assert.ok(delimiterSearchUnits <= inputUnits * 2, `Scanned ${delimiterSearchUnits} units for ${inputUnits} units of input`);
		for (let i = 0; i < 4; i++) await run();
		await tick();
		global.gc();
		let peakObservedHeap = process.memoryUsage().heapUsed;
		const times = [];
		await inspector.post("HeapProfiler.startSampling", {
			samplingInterval: 8192, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true,
		});
		const cpu = process.cpuUsage();
		for (let i = 0; i < 16; i++) {
			const start = performance.now();
			await run();
			times.push(performance.now() - start);
			peakObservedHeap = Math.max(peakObservedHeap, process.memoryUsage().heapUsed);
		}
		const { user, system } = process.cpuUsage(cpu);
		const { profile } = await inspector.post("HeapProfiler.stopSampling");
		const sites = new Map();
		const stack = [profile.head];
		let bytes = 0;
		while (stack.length) {
			const node = stack.pop();
			bytes += node.selfSize;
			const name = node.callFrame.functionName;
			sites.set(name, (sites.get(name) ?? 0) + node.selfSize);
			for (const child of node.children) stack.push(child);
		}
		for (let i = 0; i < 4; i++) { await tick(); global.gc(); }
		assert.equal(owners.filter(ref => ref.deref()).length, 0);
		owners.length = 0;
		times.sort((a, b) => a - b);
		console.log(JSON.stringify({ path: run.name, outputUnits: expected.length, delimiterSearchUnits,
			sampledBytesPerRun: Math.round(bytes / times.length), peakObservedHeap, heapAfterGC: process.memoryUsage().heapUsed,
			cpuMs: (user + system) / 1000, p50: times[8], p95: times[15], retainedOwners: 0,
			topSites: [...sites].sort((a, b) => b[1] - a[1]).slice(0, 3) }));
	}
} finally { inspector.disconnect(); }
