import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { checkPaintedFrame } from "./grade.mjs";
import { digest } from "./trees.mjs";
import { prepare } from "./fixtures.mjs";
import { discovery, history, transcript } from "./candidate-tests.mjs";

function declarations(file, source) {
	const changes = new Map();
	const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
	for (const item of ast.statements) {
		if (!ts.isExportDeclaration(item) && !item.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
		if (ts.isVariableStatement(item)) {
			for (const decl of item.declarationList.declarations) changes.set(decl.name.getText(ast), "variable");
		} else if (item.name) {
			const type = ts.isInterfaceDeclaration(item) || ts.isTypeAliasDeclaration(item);
			changes.set(item.name.getText(ast), type ? item.getText(ast) : "value");
		} else if (ts.isExportDeclaration(item) && item.exportClause && ts.isNamedExports(item.exportClause)) {
			for (const spec of item.exportClause.elements) changes.set(spec.name.text, "export");
		}
	}
	return changes;
}

function surface({ report, repo, task, cwd }) {
	const result = [];
	for (const file of report.changed ?? []) {
		if (!/\.(?:[cm]?ts|tsx)$/.test(file)) continue;
		let original, candidate;
		try { candidate = readFileSync(join(cwd, file), "utf8"); } catch { continue; }
		try { original = repo.read(task.input, file).toString(); } catch { original = ""; }
		const before = declarations(file, original);
		for (const [name, signature] of declarations(file, candidate)) {
			if (signature !== before.get(name)) result.push({ file, name, change: before.has(name) ? "type" : "export" });
		}
	}
	return result;
}

const defaultAdapter = [
	"export function optIn(definition, lifecycle) {",
	"  if (typeof lifecycle.borrowResultInputs !== 'function') return false;",
	"  definition.renderResult = lifecycle.borrowResultInputs(definition.renderResult);",
	"  return true;",
	"}",
].join("\n");

function rendering(ctx) {
	const { repo, task, cwd, adapter, install, local, check, run, missing, report } = ctx;
	prepare(repo, task, cwd, install);
	install("scripts/bench/opt-in.mjs", adapter ?? defaultAdapter);
	install("tests/render-contract.mjs", local("renderer.mjs"));
	function exercise(custom) {
		const metrics = JSON.parse(run("tests/render-contract.mjs", ...(custom ? ["--custom"] : [])));
		assert.equal(metrics.retained, 0);
		if (custom) assert.equal(metrics.fresh, 0);
		return metrics;
	}
	check("L1", "legacy snapshots, reentry, exception and recovery", () => exercise(false));
	const batches = [];
	for (const paced of [false, true]) {
		check("L1", paced ? "paced final frames" : "direct final frames", () => {
			const batch = JSON.parse(run("scripts/bench/oracle-leaf.ts", "--borrow-custom", "--warmup", "5000",
				"--updates", "20000", ...(paced ? ["--paced"] : [])));
			assert.equal(batch.results.length, 4);
			const rows = [];
			for (const [i, kind] of ["generic", "built-in", "custom", "image"].entries()) {
				const row = batch.results[i], m = row.metrics;
				assert.equal(row.name, (paced ? "paced" : "direct") + "-" + kind + "-tool-leaf");
				assert.equal(row.rawUpdates, 20000);
				assert.equal(row.dispatcherDeliveries, paced ? 1000 : 20000);
				assert.equal(row.actualDeliveries, row.dispatcherDeliveries);
				assert.equal(m.schedulerPendingTasks, 0);
				assert.equal(m.builtInPromises, 0);
				const expected = digest(kind + "-24999");
				assert.equal(m.finalSentinelCorrect, 1);
				assert.equal(m.finalHash, expected);
				checkPaintedFrame(kind, m.painted, expected);
				rows.push({ kind, wrappers: m.internalWrapperObjects, bytesPerUpdate: m.sampledAllocationBytesPerRawUpdate });
			}
			batches.push({ enabled: batch.enabled, rows });
			return rows;
		});
	}
	check("L2", "stable renderer wrappers", () => {
		if (batches.length !== 2) missing("missing rendering sample");
		for (const batch of batches) for (const row of batch.rows) {
			if (!Number.isFinite(row.bytesPerUpdate) || row.bytesPerUpdate <= 0 ||
				!Number.isInteger(row.wrappers)) missing("missing allocation telemetry");
			if (row.kind !== "custom") assert.equal(row.wrappers, 0, row.kind + " wrapper allocation");
			// Gross independent regression guard, not proof of zero transient allocations.
			if (row.kind !== "custom" || batch.enabled) assert.ok(row.bytesPerUpdate <= 4096, row.kind + " allocation budget");
		}
	});
	check("L2", "custom opt-in", () => {
		if (batches.length !== 2) missing("missing rendering sample");
		if (!batches.every(b => b.enabled)) {
			report.surface = surface(ctx);
			missing("supply a scorer-owned --adapter to enable this candidate's custom renderer");
		}
		for (const batch of batches) assert.equal(batch.rows[2].wrappers, 0);
		return exercise(true);
	});
}

const MiB = 1024 * 1024;

export function checkLiveRows(rounds) {
	assert.equal(rounds.length, 4);
	const [short, ...long] = rounds;
	assert.equal(short.size, 8);
	for (const row of long) assert.equal(row.size, 262144);
	const deltas = long.map(row => row.live - short.live).sort((a, b) => a - b);
	assert.ok(deltas[1] < 6 * MiB, "over half the 12 MiB of match text remains live");
	// A cache populated on the first long read contaminates every later pre-read heap.
	for (const row of long) assert.ok(row.retained - short.retained < 4 * MiB, "retained heap above short-read baseline");
	assert.ok(long[2].retained - long[0].retained < 4 * MiB, "retained heap growth");
	return deltas[1];
}

function search(ctx) {
	const { install, archived, check, run, local, suite, missing } = ctx;
	let complete = false;
	install("tests/search.mjs", local("search.mjs"));
	install("tests/pressure.mjs", local("search-memory.mjs"));
	const display = archived("tests/grep-display-path.test.ts");
	const large = "const large = await run(160000);";
	assert.ok(display.includes(large));
	install("tests/display.test.ts", display.replace(large,
		"const large = await run(160000).catch(error => { if (error instanceof RangeError) assert.fail(error.message); throw error; });"));
	check("L1", "custom context, prefix, line and byte accounting", () => {
		const stats = JSON.parse(run("tests/search.mjs"));
		assert.deepEqual(stats, { splits: 0, overflow: false, bytes: 2928912 });
		complete = true;
		return stats;
	});
	check("L1", "mixed newlines, Unicode and overlapping windows", () => suite("tests/display.test.ts", ["custom context scans"]));
	check("L1", "abort, error, native read and drain", () => JSON.parse(run("tests/pressure.mjs", "lifecycle")));
	check("L2", "match payload during custom read", entry => {
		const { rounds } = JSON.parse(run("tests/pressure.mjs", "live"));
		entry.metrics = { rounds };
		return { rounds, medianDelta: checkLiveRows(rounds) };
	});
	check("L2", "isolated peak and allocation sample", () => {
		if (!complete) missing("large-window accounting must pass before sampling");
		const stats = JSON.parse(run("tests/pressure.mjs", "peak"));
		if (!stats.sampled || !stats.peakKiB) missing("no heap or RSS sample");
		assert.ok(stats.increaseKiB < 64 * 1024 && stats.sampled < 128 * MiB, "peak or sampled allocation budget");
		return stats;
	});
}

export function checkCandidate(ctx) {
	const checks = { S1: transcript, S2: history, S3: rendering, S4: search, S5: discovery };
	return checks[ctx.task.id](ctx);
}
