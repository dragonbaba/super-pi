import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { parseBenchmarkResult, type BenchmarkEnvironment, type BenchmarkResult } from "./benchmark.ts";

const COMPARABLE_ENVIRONMENT_KEYS = [
	"cpu",
	"cpuCores",
	"totalMemoryBytes",
	"terminalColumns",
	"terminalRows",
	"term",
	"kittyImages",
	"exposeGc",
] as const satisfies readonly (keyof BenchmarkEnvironment)[];

export interface BenchmarkComparison {
	name: string;
	fixture: string;
	metrics: Record<string, { baseline: number; candidate: number; changePercent: number | null }>;
}

function requireEqual(label: string, baseline: unknown, candidate: unknown): void {
	if (baseline !== candidate) throw new Error(`${label} differs: ${String(baseline)} vs ${String(candidate)}`);
}

export interface BenchmarkGate {
	same?: readonly string[];
	/** Maximum percent growth for non-negative, lower-is-better measurements. */
	maxIncrease?: Readonly<Record<string, number>>;
}

function checkGate(metrics: BenchmarkComparison["metrics"], gate: BenchmarkGate): void {
	if (Object.keys(metrics).length === 0) throw new Error("Empty benchmark baseline");
	for (const key of gate.same ?? []) {
		if (!Object.hasOwn(metrics, key)) throw new Error(`Missing required metric ${key}`);
		requireEqual(`Metric ${key}`, metrics[key].baseline, metrics[key].candidate);
	}
	for (const [key, percent] of Object.entries(gate.maxIncrease ?? {})) {
		if (!Object.hasOwn(metrics, key)) throw new Error(`Missing required metric ${key}`);
		const { baseline, candidate } = metrics[key];
		if (!Number.isFinite(percent) || percent < 0 || baseline < 0 || candidate < 0)
			throw new Error(`Invalid increase rule or negative measurement for ${key}`);
		if (candidate > baseline + baseline * (percent / 100))
			throw new Error(`Metric ${key} exceeded +${percent}% (${baseline} to ${candidate})`);
	}
}

export function compareBenchmarkResults(baseline: BenchmarkResult, candidate: BenchmarkResult, gate?: BenchmarkGate): BenchmarkComparison {
	requireEqual("Benchmark schema", baseline.schemaVersion, candidate.schemaVersion);
	requireEqual("Benchmark name", baseline.name, candidate.name);
	requireEqual("Benchmark fixture", baseline.fixture, candidate.fixture);
	requireEqual("Node version", baseline.node, candidate.node);
	requireEqual("Platform", baseline.platform, candidate.platform);
	requireEqual("Architecture", baseline.arch, candidate.arch);
	requireEqual("Warm-up run count", baseline.warmupRuns, candidate.warmupRuns);
	requireEqual("Measured run count", baseline.measuredRuns, candidate.measuredRuns);
	for (const key of COMPARABLE_ENVIRONMENT_KEYS) {
		requireEqual(`Environment ${key}`, baseline.environment[key], candidate.environment[key]);
	}

	if (gate && baseline.measuredRuns === 0) throw new Error("No measured runs for benchmark gate");
	return { name: baseline.name, fixture: baseline.fixture, metrics: compareMetrics(baseline.metrics, candidate.metrics, gate) };
}

function compareMetrics(baseline: Record<string, number>, candidate: Record<string, unknown>, gate?: BenchmarkGate): BenchmarkComparison["metrics"] {
	const metrics: BenchmarkComparison["metrics"] = Object.create(null);
	for (const [name, baselineValue] of Object.entries(baseline)) {
		if (!Object.hasOwn(candidate, name)) {
			if (gate) throw new Error(`Missing candidate metric ${name}`);
			continue;
		}
		const candidateValue = candidate[name];
		if (typeof candidateValue !== "number" || !Number.isFinite(baselineValue) || !Number.isFinite(candidateValue)) throw new Error(`Invalid metric ${name}`);
		metrics[name] = {
			baseline: baselineValue,
			candidate: candidateValue,
			changePercent: baselineValue === 0 ? null : ((candidateValue - baselineValue) / baselineValue) * 100,
		};
	}
	if (gate) checkGate(metrics, gate);
	return metrics;
}

/** Machine-independent work and ownership counts use the same rules as --same. */
export function verifyBenchmarkCounts(expected: Record<string, number>, actual: Record<string, unknown>): void {
	compareMetrics(expected, actual, { same: Object.keys(expected) });
}

function main(): void {
	try {
		const { values, positionals } = parseArgs({
			allowPositionals: true,
			options: {
				gate: { type: "boolean" },
				same: { type: "string", multiple: true },
				"max-increase": { type: "string", multiple: true },
			},
		});
		if (positionals.length !== 2) throw new Error("Usage: compare.ts baseline.json candidate.json [--gate] [--same name] [--max-increase name=percent]");
		const [baselinePath, candidatePath] = positionals;
		const maxIncrease: Record<string, number> = Object.create(null);
		for (const rule of values["max-increase"] ?? []) {
			const match = /^([^=\s]+)=(\d+(?:\.\d+)?)$/.exec(rule);
			if (!match || Object.hasOwn(maxIncrease, match[1])) throw new Error(`Invalid or duplicate --max-increase ${rule}`);
			maxIncrease[match[1]] = Number(match[2]);
		}
		const gate = values.gate || values.same || values["max-increase"] ? { same: values.same, maxIncrease } : undefined;
		const baseline = parseBenchmarkResult(readFileSync(baselinePath, "utf8"));
		const candidate = parseBenchmarkResult(readFileSync(candidatePath, "utf8"));
		process.stdout.write(`${JSON.stringify(compareBenchmarkResults(baseline, candidate, gate), null, 2)}\n`);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
