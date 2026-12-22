import { spawn } from "node:child_process";
import { existsSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decode, encode } from "../packages/coding-agent/dist/core/files/subagent-parent-client.js";
import { CLOSE_MS, READY_MS, workerApis } from "../packages/coding-agent/dist/core/swarm/protocol.js";
import { spawnCompiledWorker, workerBinary, workerEntry, workerStamp } from "../packages/coding-agent/dist/core/swarm/worker-runtime.js";
import { createOwnedTaskFixture } from "../tests/helpers/owned-task-fixture.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));

// npm selects the locked, platform-specific compiler. Never install anything during a build.
function compiler() {
	const os = process.platform === "win32" ? "windows" : process.platform;
	const arch = process.arch === "arm64" ? "aarch64" : process.arch;
	const base = join(repo, "node_modules", "@oven", "bun-" + os + "-" + arch);
	const path = join(base, "bin", os === "windows" ? "bun.exe" : "bun");
	if (existsSync(path)) return path;
	if (os === "linux") {
		const musl = join(base + "-musl", "bin", "bun");
		if (existsSync(musl)) return musl;
	}
}

// A child may emit error long before close. Keep the output directory until close,
// including when a compiler ignores the first termination request.
export function runCompiler(bun, output, env, signal, spawnChild = spawn) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawnChild(bun, ["compile", "--no-script", "--env=disable", "--no-compile-autoload-dotenv",
			"--no-compile-autoload-bunfig", "--outfile", output, fileURLToPath(workerEntry)],
			{ cwd: repo, env, windowsHide: true, stdio: ["ignore", "inherit", "inherit"] });
		let timer, failure;
		function stop() {
			timer = setTimeout(() => child.kill("SIGKILL"), CLOSE_MS);
			child.kill("SIGTERM");
		}
		child.on("error", error => { failure ??= error; });
		child.once("close", (code, reason) => {
			clearTimeout(timer);
			signal.removeEventListener("abort", stop);
			if (signal.aborted) reject(signal.reason);
			else if (failure) reject(failure);
			else if (code !== 0) reject(Error("Swarm AOT compiler exited with " + (reason ?? code)));
			else resolve();
		});
		signal.addEventListener("abort", stop, { once: true });
	});
}

// Check the actual JSON IPC transport and lazy adapter imports before publishing.
// This probe grants no tools, credentials or turns. Wait for close even on abort.
function smoke(binary, root, api, signal) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawnCompiledWorker(binary);
		let ready = false, error;
		function fail() {
			error ??= new Error("Swarm AOT worker failed its offline startup check for " + api);
			child.kill("SIGKILL");
		}
		const timer = setTimeout(fail, READY_MS);
		signal.addEventListener("abort", fail, { once: true });
		child.on("error", fail);
		child.once("close", code => {
			clearTimeout(timer);
			signal.removeEventListener("abort", fail);
			if (code === 0 && ready && !error) resolve();
			else reject(error ?? new Error("Swarm AOT worker shut down before completing " + api));
		});
		child.on("message", packet => {
			try {
				if (typeof packet === "string") {
					const { kind, id } = decode(packet);
					if (kind !== "ready") return fail();
					child.send(encode({ id, ok: true, profile: { mode: "read-only", cwd: root }, tools: [] }));
				} else if (packet.op === "ready" && !ready) {
					ready = true;
					child.send({ op: "stop" });
				} else fail();
			} catch { fail(); }
		});
		child.send({ op: "start", model: { api, id: "fixture", provider: "fixture" }, workerId: "probe",
			shared: false, systemPrompt: "offline startup", thinking: "off" });
	});
}

export async function buildSwarmWorker(signal) {
	const required = process.env.SP_SWARM_RUNTIME === "bun-aot";
	const bun = compiler();
	if (!bun) {
		if (required) throw Error("Swarm AOT requires the platform compiler. Install optional dependencies with npm ci.");
		console.log("[build] Swarm worker uses Node (no matching Bun compiler)");
		return;
	}
	const owned = createOwnedTaskFixture("build-swarm-aot-");
	try {
		const root = owned.root;
		const env = { ...process.env, TMP: root, TEMP: root, TMPDIR: root, BUN_CONFIG_NO_INSTALL: "1" };
		const output = join(root, basename(workerBinary));
		const before = statSync(workerEntry, { bigint: true }).mtimeNs;
		await runCompiler(bun, output, env, signal);
		for (const api of workerApis) await smoke(output, root, api, signal);
		signal.throwIfAborted();
		const stamp = workerStamp(workerEntry, output);
		if (statSync(workerEntry, { bigint: true }).mtimeNs !== before) throw Error("Swarm worker entry changed during compilation");
		writeFileSync(output + ".ready", stamp, { flag: "wx" });
		renameSync(output, workerBinary);
		renameSync(output + ".ready", workerBinary + ".ready");
		console.log("[build] Swarm worker uses Bun AOT (" + statSync(workerBinary).size + " bytes, " + workerApis.length + " adapters checked)");
	} catch (error) {
		if (signal.aborted) return;
		if (required) throw error;
		console.warn("[build] Swarm worker uses Node. Bun AOT unavailable. " + error.message);
	} finally {
		owned.cleanup();
	}
}
