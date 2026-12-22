import { fork, spawn, type ChildProcess, type ForkOptions } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

// Both source-mode and installed hosts resolve the compiled entry relative to this package.
export const workerEntry = new URL(import.meta.url.endsWith(".ts")
	? "../../../dist/core/swarm/worker.js" : "./worker.js", import.meta.url);
export const workerBinary = fileURLToPath(new URL("worker-aot-" + process.platform + "-" + process.arch +
	(process.platform === "win32" ? ".exe" : ""), workerEntry));

// No inherited NODE_OPTIONS, inspector, CLI arguments, proxy auth, provider environment or stdin.
export function workerEnvironment(): NodeJS.ProcessEnv {
	const { SystemRoot, TEMP, TMP, TMPDIR } = process.env;
	return { SystemRoot, TEMP, TMP, TMPDIR };
}

// Installed only after the compiler output passes the IPC smoke test. This is a local
// build freshness check, not an integrity guarantee against changes to the installation.
export function workerStamp(entry: URL, binary: string): string {
	const source = statSync(entry, { bigint: true });
	const file = lstatSync(binary, { bigint: true });
	if (!file.isFile() || !file.size || file.mtimeNs < source.mtimeNs) throw Error("Invalid Swarm worker output");
	accessSync(binary, constants.X_OK);
	return [source.size, source.mtimeNs, file.size, file.mtimeNs].join("/");
}

export function selectWorkerRuntime(mode: string | undefined, entry: URL, binary: string): "node" | "bun-aot" {
	if (mode === "node") return "node";
	if (mode && mode !== "auto" && mode !== "bun-aot") throw Error("Invalid SP_SWARM_RUNTIME. Choose auto, node or bun-aot.");
	try {
		const marker = binary + ".ready";
		const file = lstatSync(marker, { throwIfNoEntry: false });
		if (file?.isFile() && file.size <= 128 && readFileSync(marker, "utf8") === workerStamp(entry, binary)) return "bun-aot";
	} catch { /* A clean, partial or replaced build is usable through Node. Never expose host paths to the model. */ }
	if (mode === "bun-aot") throw Error("Swarm AOT worker unavailable. Run npm run build:offline or restart with SP_SWARM_RUNTIME=node.");
	return "node";
}

export function workerRuntime(): "node" | "bun-aot" {
	return selectWorkerRuntime(process.env.SP_SWARM_RUNTIME, workerEntry, workerBinary);
}

function workerOptions(): ForkOptions & { windowsHide: true } {
	return {
		env: workerEnvironment(), windowsHide: true, serialization: "json",
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	};
}

export function spawnCompiledWorker(binary: string): ChildProcess {
	return spawn(binary, [], { ...workerOptions(), cwd: dirname(binary) });
}

// Recheck on cold wake. Once a child starts, a failure must never replay work via Node.
export function launchWorker(): ChildProcess {
	if (workerRuntime() === "bun-aot") return spawnCompiledWorker(workerBinary);
	const options = workerOptions();
	options.execArgv = [];
	return fork(workerEntry, [], options);
}
