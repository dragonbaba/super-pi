// Preload only in the isolated ConPTY benchmark. Capture numeric timing groups
// directly to avoid printing paths and perturbing the terminal screen.
import fs from "node:fs";
import { getCompileCacheDir, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const origin = BigInt(process.env.SP_BENCH_START_NS);
const now = () => Number(process.hrtime.bigint() - origin) / 1e6;
const childOriginMs = now() - performance.now();
const stages = { preloadMs: now(), imports: 0, factories: 0 };
const probe = process.env.SP_BENCH_FS === "1";
let operations = 0, fsMs = 0, maxFsMs = 0, depth = 0, missing = 0;
if (probe) {
	for (const method of ["statSync", "lstatSync", "realpathSync", "existsSync", "readFileSync", "readdirSync", "writeFileSync"]) {
		const original = fs[method];
		fs[method] = Object.assign(function (...args) {
			if (depth) return original.apply(this, args);
			depth++;
			const start = performance.now();
			try { return original.apply(this, args); }
			catch (error) {
				if (error.code === "ENOENT") missing++;
				throw error;
			}
			finally {
				const elapsed = performance.now() - start;
				depth--;
				operations++;
				fsMs += elapsed;
				maxFsMs = Math.max(maxFsMs, elapsed);
			}
		}, original);
	}
	syncBuiltinESMExports();
}

const report = join(process.cwd(), "startup.json");
const error = console.error;
let group;
console.error = function (...args) {
	const text = args.length === 1 && typeof args[0] === "string" ? args[0].trim() : "";
	const title = /^--- Startup Timings: (main|extensions) ---$/.exec(text);
	if (title) {
		group = title[1];
		if (group === "main") {
			stages.beforeInteractiveMs = now();
			stages.compileCache = !!getCompileCacheDir();
			if (probe) Object.assign(stages, { operations, fsMs, maxFsMs, missing });
		}
		return;
	}
	if (group && /^-+$/.test(text)) {
		if (group === "extensions") console.error = error;
		group = undefined;
		return;
	}
	const row = group && /^(.*): (\d+)ms$/.exec(text);
	if (!row) return error.apply(this, args);
	const ms = Number(row[2]);
	if (row[1] === "TOTAL") stages[group + "Ms"] = ms;
	else if (group === "main" && ["resourceLoader.reload", "createAgentSessionRuntime", "createRuntime"].includes(row[1])) {
		stages[row[1]] = ms;
	} else if (group === "extensions") {
		if (row[1].endsWith(" module import")) stages.imports++;
		if (row[1].endsWith(" factory")) stages.factories++;
	}
};
process.once("exit", () => {
	const provider = performance.getEntriesByName("fixture-model-start")[0];
	const selected = performance.getEntriesByName("fixture-model-selected")[0];
	if (provider && selected) {
		stages.modelStartMs = childOriginMs + provider.startTime;
		stages.modelSelectionMs = selected.startTime - provider.startTime;
	}
	fs.writeFileSync(report, JSON.stringify(stages), { flag: "wx" });
});
