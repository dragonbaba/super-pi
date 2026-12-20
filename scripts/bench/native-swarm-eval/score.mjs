import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { evaluate } from "./candidate.mjs";

try {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: {
		patch: { type: "string" }, baseline: { type: "boolean" }, control: { type: "boolean" }, adapter: { type: "string" },
	} });
	const [id] = positionals;
	if (positionals.length !== 1 || [values.patch, values.baseline, values.control].filter(Boolean).length !== 1 ||
		(values.adapter && id !== "S3")) throw Error("usage: score.mjs S1 (--patch file.diff | --baseline | --control) [--adapter file.mjs]");
	const input = values.patch ? readFileSync(values.patch) : values.control ? "control" : "baseline";
	const report = evaluate(id, input, values.adapter && readFileSync(values.adapter, "utf8"));
	console.log(JSON.stringify(report));
	if (report.status !== "pass") process.exitCode = 1;
} catch (error) {
	console.log(JSON.stringify({ status: "invalid", reason: error.code ?? error.message.slice(0, 180) }));
	process.exitCode = 1;
}
