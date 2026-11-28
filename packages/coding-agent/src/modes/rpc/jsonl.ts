import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Serialize a single strict JSONL record.
 *
 * Framing is LF-only. Payload strings may contain other Unicode separators such as
 * U+2028 and U+2029. Clients must split records on `\n` only.
 */
export function serializeJsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

/**
 * Attach an LF-only JSONL reader to a stream.
 *
 * This intentionally does not use Node readline. Readline splits on additional
 * Unicode separators that are valid inside JSON strings and therefore does not
 * implement strict JSONL framing.
 */
export function attachJsonlLineReader(stream: Readable, onLine: (line: string) => void): () => void {
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	let detached = false;

	const emitLine = (line: string) => {
		onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	};

	const onData = (chunk: string | Buffer) => {
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		let start = 0;
		for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
			const line = buffer + text.slice(start, newline);
			buffer = "";
			start = newline + 1;
			emitLine(line);
			if (detached) return;
		}
		buffer += text.slice(start);
	};

	const onEnd = () => {
		const line = buffer + decoder.end();
		buffer = "";
		if (line.length > 0) emitLine(line);
	};

	stream.on("data", onData);
	stream.on("end", onEnd);

	return () => {
		detached = true;
		buffer = "";
		stream.off("data", onData);
		stream.off("end", onEnd);
	};
}
