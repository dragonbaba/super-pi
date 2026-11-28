import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { attachJsonlLineReader } from "../packages/coding-agent/src/modes/rpc/jsonl.ts";
import { StdinBuffer } from "../packages/tui/src/stdin-buffer.ts";

test("strict JSONL decodes split UTF-8, blank records, CRLF and unterminated EOF", () => {
	const stream = new PassThrough();
	const lines: string[] = [];
	const detach = attachJsonlLineReader(stream, line => lines.push(line));
	for (const byte of Buffer.from("✓\u2028a\r\n\nb\u2029c")) stream.emit("data", Buffer.from([byte]));
	stream.emit("end");
	assert.deepEqual(lines, ["✓\u2028a", "", "b\u2029c"]);
	detach();
});

test("RPC releases a record before calling its consumer and stops delivery on detach", () => {
	const stream = new PassThrough();
	const lines: string[] = [];
	const detach = attachJsonlLineReader(stream, line => {
		lines.push(line);
		if (line === "invalid") throw new Error("fixture");
		detach();
	});
	stream.emit("data", "inva");
	assert.throws(() => stream.emit("data", "lid\n"), /fixture/);
	stream.emit("data", "valid\nunused\n");
	assert.deepEqual(lines, ["invalid", "valid"]);
	assert.equal(stream.listenerCount("data"), 0);
});

test("bracketed paste preserves every marker split, trailing input and clear boundaries", () => {
	const start = "\x1b[200~";
	const end = "\x1b[201~";
	for (let split = 0; split <= end.length; split++) {
		const input = new StdinBuffer();
		const events: string[] = [];
		input.on("paste", text => events.push("paste:" + text));
		input.on("data", text => events.push(text));
		input.process(start + "discard" + end.slice(0, -1));
		input.clear();
		input.process("a" + start + "✓\x1b[201?");
		input.process("xyz" + end.slice(0, split));
		input.process(end.slice(split) + start + end + "b");
		assert.deepEqual(events, ["a", "paste:✓\x1b[201?xyz", "paste:", "b"]);
		input.destroy();
	}
});
