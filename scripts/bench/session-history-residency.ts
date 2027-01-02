import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.ts";
import { epochAssistant } from "../../tests/helpers/compaction-epoch-fixture.ts";
import { removeOwnedFixture } from "../../tests/helpers/owned-fixture-cleanup.ts";
import { currentCommit } from "./benchmark.ts";

if (!globalThis.gc) throw Error("Run with --expose-gc");
const root = mkdtempSync(join(tmpdir(), "session-residency-"));

async function settledHeap(): Promise<number> {
	// Weak references stay live until the end of their current job.
	for (let i = 0; i < 4; i++) { await nextTurn(); globalThis.gc!(); }
	return process.memoryUsage().heapUsed;
}

function appendHistory(manager: SessionManager, count: number, bytes: number, branch: string): string | undefined {
	let last: string | undefined;
	for (let index = 0; index < count; index++) {
		const body = Buffer.alloc(bytes, 97);
		body.write(branch + index);
		last = manager.appendMessage({ role: "user", content: [{ type: "text", text: body.toString() }], timestamp: index });
	}
	return last;
}

type TailControl = "none" | "reference" | "inline";
const checkpointPairs = 256;

function fixture(inactive: number, summarized: number, bytes: number, tails: TailControl) {
	const manager = SessionManager.create(root, root);
	const fork = manager.appendMessage({ role: "user", content: "fork", timestamp: 0 });
	const other = appendHistory(manager, inactive, bytes, "other");
	manager.branch(fork);
	const old = appendHistory(manager, summarized, bytes, "old");
	// Keep the same original messages and final context in both disk layouts.
	if (tails !== "none") {
		for (let index = 0; index < checkpointPairs; index++) {
			const message = epochAssistant(4096, index);
			const body = Buffer.alloc(bytes, 98);
			body.write(String(index));
			message.content = [{ type: "text", text: body.toString() }];
			const id = manager.appendMessage(message);
			manager.appendCompaction("cut", id, 4096, undefined, false, undefined, tails === "inline" ? [message] : undefined);
		}
	}
	const tail = epochAssistant(1024);
	const original = manager.appendMessage(tail);
	const checkpoint = manager.appendCompaction("summary", original, 1024, undefined, false, undefined, [tail]);
	manager.appendMessage({ role: "user", content: "next", timestamp: 2 });
	const cut = manager.getEntry(checkpoint);
	assert.ok(cut?.type === "compaction" && cut.retainedTail?.[0] === tail);
	return { file: manager.getSessionFile()!, other, old, original, checkpoint };
}

function messageBody(manager: SessionManager, id: string) {
	const entry = manager.getEntry(id);
	assert.ok(entry?.type === "message" && entry.message.role === "user" && Array.isArray(entry.message.content));
	return new WeakRef(entry.message.content);
}

function inspect(manager: SessionManager, ids: ReturnType<typeof fixture>) {
	const messages = manager.buildSessionContext().messages;
	assert.equal(messages.length, 3);
	const original = manager.getEntry(ids.original), checkpoint = manager.getEntry(ids.checkpoint);
	assert.ok(original?.type === "message" && original.message.role === "assistant");
	assert.ok(checkpoint?.type === "compaction");
	const tail = checkpoint.retainedTail?.[0], projected = messages[1];
	assert.ok(tail?.role === "assistant" && projected.role === "assistant");
	assert.notEqual(projected, tail);
	assert.equal(projected.content, tail.content, "the active view shares the checkpoint body");
	assert.deepEqual(original.message.content, tail.content);
	const entries = manager.getEntries();
	for (const entry of entries) assert.equal(manager.getEntry(entry.id), entry);
	return {
		messages, entries: entries.length, sameOriginalBody: original.message.content === tail.content,
		manager: new WeakRef(manager), old: ids.old ? messageBody(manager, ids.old) : undefined,
		other: ids.other ? messageBody(manager, ids.other) : undefined,
	};
}

async function measure(inactive: number, summarized: number, bytes: number, tails: TailControl = "none") {
	const ids = fixture(inactive, summarized, bytes, tails);
	const baseline = await settledHeap();
	const cpu = process.cpuUsage();
	let owner: SessionManager | undefined = SessionManager.open(ids.file);
	const opened = process.cpuUsage(cpu);
	const state = inspect(owner, ids);
	const retained = await settledHeap();
	assert.equal(owner.getEntryCount(), inactive + summarized + 4 + (tails === "none" ? 0 : checkpointPairs * 2));
	if (state.other) assert.ok(state.other.deref(), "inactive branch still queryable");
	if (state.old) assert.ok(state.old.deref(), "pre-checkpoint message still queryable");
	owner = undefined;
	const activeOnly = await settledHeap();
	assert.equal(state.manager.deref(), undefined);
	if (state.other) assert.equal(state.other.deref(), undefined);
	if (state.old) assert.equal(state.old.deref(), undefined);
	assert.equal(state.messages.at(-1)?.role, "user");
	return { inactive, summarized, bytes, tails, entries: state.entries, fileBytes: statSync(ids.file).size,
		sharedOriginalTail: state.sameOriginalBody, activeMessages: state.messages.length,
		baseline, retained, activeOnly, openCpuMicros: opened.user + opened.system };
}

try {
	const commit = currentCommit();
	await measure(8, 8, 32);
	for (const [inactive, summarized, bytes] of [[0, 0, 32], [0, 2048, 32], [0, 2048, 2048], [2048, 2048, 2048]]) {
		console.log(JSON.stringify({ commit, ...await measure(inactive, summarized, bytes) }));
	}
	for (const tails of ["reference", "inline"] as const) {
		console.log(JSON.stringify({ commit, ...await measure(0, 0, 16_384, tails) }));
	}
} finally {
	removeOwnedFixture(root);
}
