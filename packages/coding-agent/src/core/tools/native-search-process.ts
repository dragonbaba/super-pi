import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import {
	killProcessTreeAndWait, stopOwnedProcessGroup, trackDetachedChildPid, untrackDetachedChildPid,
} from "../../utils/shell.ts";
import { WindowsSearchJob } from "../../utils/windows-shell-job.ts";
import type { AuthorizedPath } from "../files/tool-path-authorization.ts";
import { checkPathSignal } from "./path-utils.ts";

const windows = process.platform === "win32";

async function stopSearch(child: ChildProcess, job: WindowsSearchJob | undefined): Promise<string | undefined> {
	try {
		if (!child.pid) return;
		if (!windows || job) {
			const pending = job ? job.stop() : stopOwnedProcessGroup(child.pid);
			child.stdout?.destroy();
			child.stderr?.destroy();
			return await pending;
		}
		// Only a live launcher can identify its tree. Do not close the pipes or
		// kill the launcher before taskkill has finished enumerating children.
		if (child.exitCode !== null || child.signalCode !== null) return "Launcher already exited. Tree cleanup unconfirmed.";
		return await killProcessTreeAndWait(child.pid);
	} catch (error) {
		return `Search cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		if (windows && !job) {
			if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
			child.stdout?.destroy();
			child.stderr?.destroy();
		}
	}
}

/** One search owns the child, line reader, listeners and cleanup until both
 * close and any in-flight stop finish. Returning true stops after this line. */
export async function runNativeSearch(
	name: "ripgrep" | "fd", executable: string, args: string[], cwd: string | undefined,
	authorization: AuthorizedPath | undefined, signal: AbortSignal | undefined,
	consume: (line: string) => boolean | void,
) {
	const prepared = windows ? await WindowsSearchJob.prepare() : undefined;
	let job = prepared;
	try {
		checkPathSignal(signal);
		authorization?.assertCurrent();
		const child = spawn(executable, args, {
			cwd, windowsHide: !job?.hasConsole(), detached: !windows, stdio: ["ignore", "pipe", "pipe"],
		});
		let failure: Error | undefined;
		try {
			if (job && (!child.pid || !job.attach(child.pid))) {
				job.release();
				job = undefined;
			}
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
			job = undefined;
		}
		if (!windows && child.pid) trackDetachedChildPid(child.pid);

		const reader = createInterface({ input: child.stdout });
		let stderr = "";
		let limited = false;
		let stopping: Promise<string | undefined> | undefined;
		const stop = () => {
			if (stopping) return;
			reader.removeListener("line", onLine);
			reader.close();
			child.stdout.pause();
			stopping = stopSearch(child, job);
		};
		const onError = (error: Error) => {
			failure ??= error;
			stop();
		};
		const onLine = (line: string) => {
			if (stopping) return;
			try {
				if (consume(line) === true) {
					limited = true;
					stop();
				}
			} catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
		};
		const onStderr = (chunk: Buffer) => { if (!stopping) stderr += chunk.toString(); };
		const closed = new Promise<number | null>(resolve => child.once("close", resolve));
		child.on("error", onError);
		child.stderr.on("error", onError);
		child.stderr.on("data", onStderr);
		reader.on("error", onError);
		reader.on("line", onLine);
		signal?.addEventListener("abort", stop, { once: true });
		if (failure || signal?.aborted) stop();
		try {
			const code = await closed;
			if (!stopping && job && code !== 0 && !(name === "ripgrep" && code === 1)) stopping = job.stop();
			const cleanupError = stopping ? await stopping : undefined;
			if (!stopping) job?.finish();
			if (signal?.aborted) throw new Error("Operation aborted", { cause: cleanupError });
			if (failure) throw new Error(`Failed to run ${name}: ${failure.message}`, { cause: failure });
			return { code, stderr, limited, cleanupError };
		} finally {
			signal?.removeEventListener("abort", stop);
			child.removeListener("error", onError);
			child.stderr.removeListener("error", onError);
			child.stderr.removeListener("data", onStderr);
			reader.removeListener("error", onError);
			reader.removeListener("line", onLine);
			reader.close();
			if (!windows && child.pid) untrackDetachedChildPid(child.pid);
		}
	} finally { prepared?.release(); }
}
