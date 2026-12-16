import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import register from "./fixtures/tui-responsiveness-provider.mjs";

test("responsiveness fixture stops its producer on cancel and completes the next request", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
	let streamSimple;
	const original = process.env.SP_BENCH_LINES;
	try {
		process.env.SP_BENCH_LINES = "60";
		register({
			registerProvider(_name, provider) { streamSimple = provider.streamSimple; },
			on() {}, registerCommand() {},
		});
	} finally {
		if (original === undefined) delete process.env.SP_BENCH_LINES;
		else process.env.SP_BENCH_LINES = original;
	}
	const model = { api: "openai-responses", id: "fixture" };
	const initial = process.stdout.listenerCount("drain");
	const corks = process.stdout.writableCorked;
	const first = new AbortController();
	const previousGate = process.env.SP_BENCH_GATE;
	let active;
	try {
		process.env.SP_BENCH_GATE = "1";
		active = streamSimple(model, {}, first);
		t.mock.timers.tick(250);
		assert.equal(process.stdout.writableCorked, corks + 1);
	} finally {
		first.abort();
		if (previousGate === undefined) delete process.env.SP_BENCH_GATE;
		else process.env.SP_BENCH_GATE = previousGate;
	}
	const cancelled = await active.result();
	assert.equal(cancelled.stopReason, "aborted");
	assert.match(cancelled.content[0].text, /B00060/);
	const lastText = cancelled.content[0].text;
	assert.equal(process.stdout.writableCorked, corks);
	assert.equal(getEventListeners(first.signal, "abort").length, 0);
	assert.equal(process.stdout.listenerCount("drain"), initial);

	const second = new AbortController();
	const next = streamSimple(model, {}, second);
	t.mock.timers.tick(1000);
	const completed = await next.result();
	assert.equal(completed.stopReason, "stop");
	assert.match(completed.content[0].text, /F00080/);
	assert.equal(completed.content[0].text.trim().split("\n").length, 80);
	assert.equal(cancelled.content[0].text, lastText);
	assert.equal(process.stdout.writableCorked, corks);
	assert.equal(getEventListeners(second.signal, "abort").length, 0);
	assert.equal(process.stdout.listenerCount("drain"), initial);
});
