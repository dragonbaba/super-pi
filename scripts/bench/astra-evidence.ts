import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { probeContinuation } from "./astra-continuation.ts";
import type { probeUltra } from "./astra-ultra.ts";

type Continuation = Omit<Awaited<ReturnType<typeof probeContinuation>>, "replacement"> & { replacement?: true };
type Ultra = Awaited<ReturnType<typeof probeUltra>>;
type Probe = Continuation | Ultra;

function usage(row: Continuation["results"][number] | Ultra["request"]) {
	const { cacheRead, input, output } = row;
	for (const count of [input, output, cacheRead === null ? 0 : cacheRead]) {
		if (!Number.isSafeInteger(count) || count < 0) throw Error("Invalid token count");
	}
	return { cacheRead, input, output };
}

function ultraStep(row: Ultra["request"], delegation: boolean) {
	if (row.effort !== "xhigh" || row.delegation !== delegation) throw Error("Unexpected Ultra step");
	return { effort: "xhigh", delegation, ...usage(row) };
}

// Only primitives validated here may reach stdout or disk. A future probe field can contain private data.
function astraEvidence(probe: Probe) {
	const model = "gpt-6.3-astra";
	if (probe.model !== model) throw Error("Unexpected model");
	if ("results" in probe) {
		if (probe.compaction !== "websocket-delta" || !Array.isArray(probe.results) || probe.results.length !== 3) {
			throw Error("Expected three turns and delta compaction");
		}
		const results = [];
		for (let i = 0; i < 3; i++) {
			const row = probe.results[i];
			if (row.turn !== i + 1 || row.delta !== (i === 1 || i === 2 && !probe.replacement) || row.user !== 1 || row.persistent !== 1 || row.echoed !== true) {
				throw Error("Invalid continuation step");
			}
			results.push({ turn: i + 1, delta: row.delta, user: 1, persistent: 1, echoed: true, ...usage(row) });
		}
		return { model, compaction: "websocket-delta", ...(probe.replacement ? { replacement: true } : {}), results };
	}
	if (probe.calls !== 1 || probe.echoed !== true) throw Error("Expected one completed scout call");
	return { model, calls: 1, echoed: true, request: ultraStep(probe.request, true),
		child: ultraStep(probe.child, false), answer: ultraStep(probe.answer, true) };
}

export function encodeAstraEvidence(probe: Probe) {
	const line = JSON.stringify(astraEvidence(probe)) + "\n";
	return { line, sha256: createHash("sha256").update(line).digest("hex") };
}

export function saveAstraEvidence(probe: Probe, root = fileURLToPath(new URL("../../.task-tmp", import.meta.url))) {
	const record = encodeAstraEvidence(probe);
	mkdirSync(root, { recursive: true });
	if (!lstatSync(root).isDirectory()) throw Error("Expected a task scratch directory");
	const timestamp = new Date().toISOString().replaceAll(":", "-");
	const directory = mkdtempSync(join(root, `astra-live-${timestamp}-`));
	const name = "results" in probe ? "continuation.jsonl" : "ultra.jsonl";
	writeFileSync(join(directory, name), record.line, { flag: "wx", mode: 0o600 });
	return { ...record, path: `${basename(directory)}/${name}` };
}

export function printAstraEvidence(probe: Probe) {
	const record = saveAstraEvidence(probe);
	console.error(`Redacted evidence: .task-tmp/${record.path} SHA-256 ${record.sha256}`);
	process.stdout.write(record.line);
}
