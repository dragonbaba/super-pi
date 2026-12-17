import assert from "node:assert/strict";
import test from "node:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachToolPath, consumeToolPath } from "../packages/coding-agent/src/core/files/tool-path-authorization.ts";
import { fixture } from "./helpers/evidence-ledger-fixture.ts";

test("display listener cannot admit a replacement G2 source as file evidence", async () => {
	const f = await fixture();
	try {
		const unsubscribe = f.session.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "toolResult") return;
			event.message.content = [{ type: "text", text: "replacement display content" }];
			f.internals._toolResultPresentation!.create(event.message.content, event.message.toolCallId);
		});
		await f.read();
		assert.equal(f.internals._evidenceLedger!.counters.recordsCreated, 0);
		unsubscribe();
		const next = await f.read();
		assert.match((next.content[0] as { text: string }).text, /^1#[A-F0-9]{4}\|production-shaped/);
	} finally { f.close(); }
});

test("ten completed built-in reads reuse bounded references with one integrity scan per hit", { skip: process.platform === "win32" ? "Windows stat is not a reliable change generation; uncertainty must miss" : false }, async () => {
	const f = await fixture();
	try {
		const first = await f.read();
		const before = f.counters.artifactIntegrityScans;
		for (let i = 0; i < 9; i++) {
			const next = await f.read();
			assert.match(JSON.stringify(next.content), /no new disk read/i);
			assert.ok(JSON.stringify(next.content).length < JSON.stringify(first.content).length / 2);
		}
		assert.equal(f.counters.artifactIntegrityScans - before, 9);
	} finally { f.close(); }
});

test("same-length historical mutation is permitted and forces a real read", async () => {
	const f = await fixture();
	try {
		const first = await f.read();
		const block = first.content[0] as { type: string; text: string };
		assert.doesNotThrow(() => { block.text = "x".repeat(block.text.length); });
		const next = await f.read();
		assert.match((next.content[0] as { text: string }).text, /^1#[A-F0-9]{4}\|production-shaped/);
		assert.equal(/no new disk read/i.test(JSON.stringify((await f.read()).content)), process.platform !== "win32");
	} finally { f.close(); }
});

for (const mode of ["disabled", "no-owner"] as const) {
	test(`${mode} leaves ordinary mutable read results compatible`, async () => {
		const f = await fixture(mode !== "disabled", mode !== "no-owner");
		try {
			const first = await f.read();
			const before = f.counters.artifactIntegrityScans;
			const next = await f.read();
			assert.deepEqual(next.content[0], first.content[0]);
			assert.equal(next.content.length, 2);
			assert.match((next.content[1] as { text: string }).text, /snapshot=snap_/);
			assert.equal(f.counters.artifactIntegrityScans, before);
			assert.equal(Object.isFrozen(first.content), false);
		} finally { f.close(); }
	});
}

test("ledger never substitutes a cached sibling for the approved spelling", async () => {
	const f = await fixture();
	try {
		const path = "a\u3000b";
		const literal = join(f.cwd, path), fallback = join(f.cwd, "a b");
		writeFileSync(literal, "different content\n".repeat(1000));
		writeFileSync(fallback, "approved content\n".repeat(1000));
		await f.read({ path });
		const args = { path };
		attachToolPath(args, "read", "approved", realpathSync.native(fallback), () => {});
		const result = await f.read(args, "approved");
		assert.match((result.content[0] as any).text, /approved content/);
		assert.equal(consumeToolPath(args, "read", "approved"), undefined);
		if (process.platform !== "win32") {
			const revoked = { path };
			let checks = 0;
			attachToolPath(revoked, "read", "revoke", realpathSync.native(fallback), () => {
				if (++checks === 2) throw Error("revoked at hit");
			});
			await assert.rejects(f.read(revoked, "revoke"), /revoked at hit/);
			assert.equal(checks, 2);
		}
	} finally { f.close(); }
});
