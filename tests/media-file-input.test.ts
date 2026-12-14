import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import { readFile, realpath, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { processFileArguments } from "../packages/coding-agent/src/cli/file-processor.ts";
import { createReadToolDefinition } from "../packages/coding-agent/src/core/tools/read.ts";
import { createReadWindowCounters, readFileGeneration, readWindow } from "../packages/coding-agent/src/core/tools/read-window.ts";
import { mxcFileFixture } from "./helpers/mxc-file-fixture.ts";
import { mediaFileNotice } from "../packages/coding-agent/src/utils/media-signature.mjs";
import { readFileHeader } from "../packages/coding-agent/src/utils/mime.ts";

const wav = Buffer.from("524946462800000057415645666d74201000000001000100803e0000007d0000020010006461746104000000ff7f0080", "hex");
const mp4 = Buffer.from("000000186674797069736f6d0000020069736f6d6d703432", "hex");
const ctx = {} as never;

test("bounded signatures distinguish supported images, image containers and audio/video formats", () => {
	for (const [header, label] of [
		["52463634ffffffff57415645", "WAV"],
		["fff150401d5ffcde", "AAC"], ["fffb9064", "MP3"], ["49443304000000000023", "ID3"],
		["4f6767530002", "Ogg"], ["664c614300000022", "FLAC"], ["1a45dfa39f428681", "WebM"],
		["524946464217000041564920", "AVI"], ["00000014667479707174202000000200", "QuickTime"],
		["0000001c667479704d34412000000200", "M4A"], ["000000206674797061766966", "AVIF"],
		["000000206674797068656963", "HEIF"],
	]) {
		const bytes = Buffer.from(header, "hex");
		assert.ok(mediaFileNotice(bytes, 8192)?.includes(label), label);
		if (label === "AVIF" || label === "HEIF") assert.doesNotMatch(mediaFileNotice(bytes, 8192)!, /read_media/);
		assert.equal(mediaFileNotice(bytes, 8192, 3), null, "never inspect unused bytes");
	}
	for (const header of ["524946461200000057454250", "49443304000080000000", "fff000", "fffbffff", "fffec26100",
		"ffd8ffe0", "000000086674797069736f6d", "5249464600000000", "664c614300000012"]) {
		assert.equal(mediaFileNotice(Buffer.from(header, "hex"), 8192), null, header);
	}
});

test("RIFF size bytes can look like whitespace in a file of the declared size", () => {
	const bytes = Buffer.from("RIFF  \r\nWAVE is the WAV form type.\n");
	assert.equal(mediaFileNotice(bytes, bytes.length), null);
	assert.match(mediaFileNotice(bytes, bytes.readUInt32LE(4) + 8) ?? "", /WAV/);
});

test("positional host and guest header reads fill short reads and close on media rejection", async t => {
	const f = mxcFileFixture(t);
	await writeFile(join(f.input, "short"), wav);
	const handle = await fs.promises.open(join(f.input, "short"), "r");
	try {
		const read = handle.read.bind(handle);
		t.mock.method(handle, "read", (b: Buffer, offset: number, size: number, pos: number) => read(b, offset, Math.min(2, size), pos));
		assert.deepEqual(await readFileHeader(handle, wav.length), wav);
		assert.deepEqual(await handle.readFile(), wav);
	} finally { await handle.close(); }
	const io = Object.create(fs);
	let closes = 0;
	io.readSync = (fd: number, bytes: Buffer, offset: number, size: number, pos: number) =>
		fs.readSync(fd, bytes, offset, Math.min(2, size), pos);
	io.closeSync = (fd: number) => { closes++; fs.closeSync(fd); };
	const result = f.invoke("read", { path: "short" }, "read-only", io);
	assert.match(result.error, /WAV/);
	assert.equal(closes, 1);
});

for (const [label, bytes] of [["WAV", wav], ["MP4", mp4]] as const) {
	test(label + " bytes renamed as text stay out of CLI, local, remote operation and guest text reads", async t => {
		const f = mxcFileFixture(t);
		const path = join(f.input, "capture.txt");
		await writeFile(path, bytes);
		const local = createReadToolDefinition(f.input);
		const remote = createReadToolDefinition(f.input, { operations: { readFile, access: async () => {} } });
		for (const size of [bytes.length, 3 * 1024 * 1024]) {
			await truncate(path, size);
			const expected = new RegExp(label + ".*" + size + ' bytes.*tool_search.*read_media.*exact:true.*mode:"info"');
			const files = await processFileArguments([path]);
			assert.deepEqual(files.images, []);
			assert.match(files.text, expected);
			assert.doesNotMatch(files.text, /[\0\uFFFD]|transcript|RIFF|ftyp/);
			await assert.rejects(local.execute("local", { path, offset: 7 }, undefined, undefined, ctx), expected);
			await assert.rejects(remote.execute("remote", { path }, undefined, undefined, ctx), expected);
			for (const mode of ["read-only", "sandbox-write"]) {
				const reply = f.invoke("read", { path: "capture.txt", offset: 5 }, mode);
				assert.equal(reply.ok, false);
				assert.match(reply.error, expected);
				assert.equal(reply.snapshot, undefined);
				assert.equal(reply.read, undefined);
				assert.equal(reply.image, undefined);
			}
		}
		assert.deepEqual(fs.readdirSync(f.exchange), []);
	});
}

test("a valid persisted pre-detection cursor must inspect byte zero before resuming", async t => {
	const f = mxcFileFixture(t);
	const root = await realpath(f.input);
	const path = join(root, "legacy");
	await writeFile(path, Buffer.concat([wav, Buffer.from("must not reach this text")]));
	const session = "persisted";
	const generation = readFileGeneration(await stat(path, { bigint: true }));
	const scope = createHash("sha256").update(root).update("\0").update(session).digest("hex");
	const payload = Buffer.from(JSON.stringify({ v: 1, path: await realpath(path), scope, generation,
		encoding: "utf-8", byte: wav.length, line: 1, partial: true })).toString("base64url");
	const signature = createHmac("sha256", session).update(root).update("\0").update(payload).digest("base64url");
	const counters = createReadWindowCounters();
	await assert.rejects(readWindow(path, root, session, { cursor: "read-v1." + payload + "." + signature }, undefined, counters), /WAV/);
	assert.equal(counters.decodedCharacters, 0);
	assert.equal(counters.fileOpens, 1);
	assert.equal(counters.fileCloses, 1);
	assert.ok(counters.bytesRead < wav.length);
});

test("file extensions and printable header lookalikes do not suppress text", async t => {
	const f = mxcFileFixture(t);
	const path = join(f.input, "text.wav");
	for (const text of ["ordinary text", "RIFF and WAVE examples", "RIFF....WAVE", "fLaC specification", "OggS is a marker",
		"RIFF   \nWAVE is the WAV form type.", "RIFF   \tAVI notes",
		"ID3 tags", "noteftypisom is text", "ID3", "RIFF", "plain PCM instructions"]) {
		await writeFile(path, text);
		assert.ok((await processFileArguments([path])).text.includes(text));
		const result = await createReadToolDefinition(f.input).execute("text", { path }, undefined, undefined, ctx);
		assert.deepEqual(result.content, [{ type: "text", text }]);
		assert.ok(f.invoke("read", { path: "text.wav" }).snapshot);
	}
});
