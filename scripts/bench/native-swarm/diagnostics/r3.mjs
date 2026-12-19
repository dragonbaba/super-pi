// Independent follow-up to a noisy short R3. Keep the original run and gate intact.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Host, shutdown, team } from "../backend.mjs";
import { environment } from "../cli.mjs";
import { highResolution } from "../metrics.mjs";
import { cold, contention } from "../scenarios.mjs";
import { collect, digest, fixture, flags, members, quantiles, readsPerMember, receipt, rounds } from "../workload.mjs";

const windows = 11;
const source = fileURLToPath(import.meta.url);
async function repeat(kind) {
	const root = process.env.TMP;
	writeFileSync(join(root, fixture), receipt, { flag: "wx" });
	const release = await highResolution();
	const host = new Host(root), workers = team(kind, members, host);
	try {
		await cold(host, workers);
		const parts = [];
		for (let i = 0; i < windows; i++) {
			await Promise.all(workers.map(w => w.call("clear")));
			host.denied = 0;
			host.approval = Promise.withResolvers();
			host.waiting = Promise.withResolvers();
			await collect();
			parts.push(await contention(host, workers));
		}
		const rate = windows * members * readsPerMember * 1000 / parts.reduce((s, x) => s + x.ms, 0);
		return { kind, rate, parts };
	} finally {
		try { await shutdown(host, workers); }
		finally { release(); }
	}
}

function run(root) {
	root = realpathSync(root);
	assert.equal(dirname(root), realpathSync(".task-tmp"));
	assert.match(basename(root), /^swarm-p0a-[a-zA-Z0-9-]+$/);
	const original = JSON.parse(readFileSync(join(root, "manifest.json")));
	const decision = JSON.parse(readFileSync(join(root, "decision.json")));
	assert.equal(decision.R3.verdict, "noisy");
	const base = join(root, "r3-followup");
	mkdirSync(base);
	const manifest = { original, driver: digest(readFileSync(source)), rounds, windows, members, readsPerMember,
		order: ["BB", "BB", "BB", "BB", "BB", "AB", "BA", "AB", "BA", "AB"], noise: 3, reject: .10 };
	writeFileSync(join(base, "manifest.json"), JSON.stringify(manifest), { flag: "wx" });
	const noise = [], A = [], B = [];
	for (const [i, order] of manifest.order.entries()) {
		const values = [];
		for (let j = 0; j < 2; j++) {
			const path = join(base, i + "-" + j);
			mkdirSync(path);
			const raw = execFileSync(process.execPath, [...flags, source, order[j]], {
				env: environment(path), windowsHide: true, timeout: 60000, stdio: "pipe",
			});
			const row = JSON.parse(raw);
			assert.equal(row.kind, order[j]);
			writeFileSync(join(path, "result.json"), raw, { flag: "wx" });
			values.push(row.rate);
		}
		if (order === "BB") noise.push(Math.abs(values[0] - values[1]));
		else { A.push(values[order.indexOf("A")]); B.push(values[order.indexOf("B")]); }
		console.log(order, values);
	}
	const a = quantiles(A).p50, b = quantiles(B).p50, band = 3 * quantiles(noise).p50;
	const limit = .10 * b;
	const verdict = band >= limit ? "noisy" : b - a > limit ? "reject" : b - a > band ? "retest" : "pass";
	const result = { A, B, a, b, band, limit, verdict };
	writeFileSync(join(base, "decision.json"), JSON.stringify(result), { flag: "wx" });
	console.log(result);
}
if (import.meta.main) {
	const mode = process.argv[2];
	if (mode === "A" || mode === "B") process.stdout.write(JSON.stringify(await repeat(mode)));
	else run(mode);
}
