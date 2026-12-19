import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";

export const frames = 5000, warmup = 500, interval = 1, members = 4, eventsPerSlot = 4;
export const slotsPerSegment = 250;
export const readsPerMember = 64;
export const fixture = "fixture.txt";
export const receipt = "offline read receipt";
export const rounds = 5;
export const flags = ["--expose-gc", "--experimental-strip-types"];
// performance.now() origins differ across processes. Calibrate once against the OS monotonic clock.
const offset = Number(process.hrtime.bigint()) / 1e6 - performance.now();
export function now() { return offset + performance.now(); }
export function digest(value) { return createHash("sha256").update(value).digest("hex"); }
export function quantiles(values) {
	assert.ok(values.length);
	const sorted = Float64Array.from(values).sort();
	return { n: sorted.length, p50: sorted[Math.ceil(sorted.length * .5) - 1],
		p95: sorted[Math.ceil(sorted.length * .95) - 1], p99: sorted[Math.ceil(sorted.length * .99) - 1], max: sorted.at(-1) };
}
export async function collect() {
	for (let i = 0; i < 3; i++) { await tick(); global.gc(); }
}
export const seed = "swarm-v1";
export const model = { id: "fixture", name: "fixture", api: "openai-completions", provider: "openai",
	baseUrl: "https://fixture.invalid/v1", reasoning: false, input: ["text"], contextWindow: 1000000, maxTokens: 1000000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

const done = "data: [DONE]\n\n";
function event(delta, finish = null) {
	return "data: " + JSON.stringify({ id: seed, choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";
}
function tool(args, id, name) {
	return event({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: args } }] });
}
const text = event({ content: "中" }), arg = tool("x");
const finish = event({}, "tool_calls") + done;
const final = Buffer.from(event({ content: "complete" }, "stop") + done);
const perHalf = frames * eventsPerSlot / 2;
export const longTag = "x".repeat(perHalf - 3);
export const longText = "中".repeat(perHalf);
const textChunk = Buffer.from(text.repeat(eventsPerSlot)), argChunk = Buffer.from(arg.repeat(eventsPerSlot));
const lastChunk = Buffer.from(arg.repeat(eventsPerSlot - 2) + tool('"}') + finish);
const splitText = textChunk.indexOf("中") + 1;
const splitArg = argChunk.indexOf("arguments") + 4;
function split(chunk, i) { return [chunk.subarray(0, i), chunk.subarray(i)]; }
const textParts = split(textChunk, splitText), argParts = split(argChunk, splitArg), endParts = split(lastChunk, splitArg);
export function answer() { return new Response(final, { headers: { "content-type": "text/event-stream" } }); }

// A captured transport replacement. Only the synthetic byte source is shared; the SDK,
// adapter, argument parser, Agent and tool/observation lifetimes remain production paths.
export class Feed {
	slot = 0;
	byteCount = 0;
	backlog = 0;
	segments = new Float64Array(frames / slotsPerSegment);
	first = 0;
	last = 0;
	constructor(id, kind, start) {
		this.kind = kind;
		this.startAt = start;
		this.long = kind === "burst" || kind === "mixed";
		const name = kind === "hold" ? "write" : "read";
		const args = this.long ? '{"path":"' + fixture + '","tag":"' : JSON.stringify({ path: fixture, tag: kind });
		const first = Buffer.from(tool(args, id, name) + (this.long ? arg.repeat(eventsPerSlot - 1) : finish));
		this.firstParts = split(first, first.indexOf("arguments") + 4);
	}
	response(signal) {
		this.signal = signal;
		return new Response(new ReadableStream(this, { highWaterMark: 32 }), { headers: { "content-type": "text/event-stream" } });
	}
	start(controller) {
		this.sink = controller;
		if (this.kind === "fault") { controller.error(new Error("fixture stream failure")); return; }
		if (this.startAt) this.timer = setInterval(this.pulse, interval);
	}
	pull() {
		if (!this.startAt) this.emitBytes();
	}
	pulse = () => {
		const due = Math.min(frames, Math.floor((now() - this.startAt) / interval) + 1);
		this.backlog = Math.max(this.backlog, due - this.slot);
		while (this.slot < due && this.sink.desiredSize > 0) this.emitBytes();
	};
	emitBytes() {
		if (this.signal?.aborted) { this.sink.error(this.signal.reason); this.cancel(); return; }
		const i = this.slot++;
		const parts = !this.long || i === frames / 2 ? this.firstParts :
			i < frames / 2 ? textParts : i === frames - 1 ? endParts : argParts;
		if (i === 0) this.first = now();
		this.byteCount += parts[0].length + parts[1].length;
		this.sink.enqueue(parts[0]);
		this.sink.enqueue(parts[1]);
		if (!this.long || this.slot % slotsPerSegment === 0) {
			this.last = now();
			if (this.long) this.segments[this.slot / slotsPerSegment - 1] = this.last;
		}
		if (!this.long || this.slot === frames) { this.sink.close(); this.cancel(); }
	}
	cancel() { clearInterval(this.timer); this.timer = undefined; }
	summary() {
		return { inputs: this.slot * (this.long ? eventsPerSlot : 2), bytes: this.byteCount, first: this.first,
			last: this.last, backlog: this.backlog, segments: this.startAt ? Array.from(this.segments) : undefined };
	}
}
