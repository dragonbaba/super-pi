import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { OutputTail } from "../../utils/output-tail.ts";
import {
	killProcessTreeAndWait, stopOwnedProcessGroup, trackDetachedChildPid, untrackDetachedChildPid, watchUnconfirmedGroup,
} from "../../utils/shell.ts";
import { WindowsSearchJob } from "../../utils/windows-shell-job.ts";
import type { AuthorizedPath } from "../files/tool-path-authorization.ts";
import { checkPathSignal } from "./path-utils.ts";
import { DEFAULT_MAX_BYTES } from "./truncate.ts";

const windows = process.platform === "win32";

/** Keep the first diagnostic and most recent failure. Never stop draining the pipe. */
class SearchStderr {
	private head?: Buffer;
	private used = 0;
	private tail?: OutputTail;

	append(chunk: Buffer): void {
		if (this.tail) { this.tail.append(chunk); return; }
		const head = this.head ??= Buffer.allocUnsafe(DEFAULT_MAX_BYTES / 2);
		const copied = chunk.copy(head, this.used);
		this.used += copied;
		if (copied < chunk.length) {
			// Only the chunk crossing the head boundary can need a view.
			this.tail = new OutputTail(DEFAULT_MAX_BYTES - head.length);
			this.tail.append(copied ? chunk.subarray(copied) : chunk);
		}
	}

	finish(): string {
		if (!this.head) return "";
		if (!this.tail) return this.head.toString("utf8", 0, this.used);
		if (!this.tail.truncated) return this.tail.finish(this.head);
		// Discard a partial character at the cut. Cleanup warnings travel separately.
		return new StringDecoder("utf8").write(this.head) + "\n[stderr truncated]\n" + this.tail.finish();
	}
}

function cleanupFailure(error: unknown): string {
	return `Search cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
}

export function searchFailure(message: string, cleanupError?: string): Error {
	return cleanupError ? new Error(`${message}\n${cleanupError}`, { cause: cleanupError }) : new Error(message);
}

async function stopSearch(child: ChildProcess, job: WindowsSearchJob | undefined): Promise<string | undefined> {
	let diagnostic: string | undefined;
	try {
		if (child.pid && windows && !job) {
			// Keep launcher and pipes alive while taskkill enumerates the tree.
			if (child.exitCode !== null || child.signalCode !== null) diagnostic = "Launcher already exited. Tree cleanup unconfirmed.";
			else diagnostic = await killProcessTreeAndWait(child.pid);
		} else if (child.pid) {
			const pending = job ? job.stop() : stopOwnedProcessGroup(child.pid);
			child.stdout?.destroy();
			child.stderr?.destroy();
			diagnostic = await pending;
		}
	} catch (error) {
		diagnostic = cleanupFailure(error);
	} finally {
		if (!child.pid || (windows && !job)) {
			try {
				if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
			} catch (error) { diagnostic ??= cleanupFailure(error); }
			child.stdout?.destroy();
			child.stderr?.destroy();
		}
	}
	return diagnostic;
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

		let reader: ReturnType<typeof createInterface> | undefined;
		const diagnostic = new SearchStderr();
		let limited = false;
		let stopped = false;
		let stopping: Promise<string | undefined> | undefined;
		const stop = () => {
			// Closing or pausing the reader can emit events before stopSearch returns.
			if (stopped) return;
			stopped = true;
			reader?.removeListener("line", onLine);
			reader?.close();
			child.stdout?.pause();
			stopping = stopSearch(child, job);
		};
		const onError = (error: Error) => {
			failure ??= error;
			stop();
		};
		// Pipe resets during teardown cannot invalidate a completed match or stderr.
		const onPipeError = (error: Error) => {
			if (!stopped) onError(error);
		};
		const onLine = (line: string) => {
			if (stopped) return;
			try {
				if (consume(line) === true) {
					limited = true;
					stop();
				}
			} catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
		};
		const onStderr = (chunk: Buffer) => { if (!stopped) diagnostic.append(chunk); };
		const closed = new Promise<number | null>(resolve => child.once("close", resolve));
		child.on("error", onError);
		// readline drops its stream error handler on close, before taskkill finishes.
		child.stdout?.on("error", onPipeError);
		child.stderr?.on("error", onPipeError);
		try {
			try {
				if (child.stdout) {
					reader = createInterface({ input: child.stdout });
					reader.on("error", onPipeError);
					reader.on("line", onLine);
				}
				child.stderr?.on("data", onStderr);
				signal?.addEventListener("abort", stop, { once: true });
			} catch (error) { onError(error instanceof Error ? error : new Error(String(error))); }
			if (failure || signal?.aborted) stop();
			const code = await closed;
			// A launcher may close all stdio while a silent group member is still running.
			if (!windows || (job && code !== 0 && !(name === "ripgrep" && code === 1))) stop();
			let cleanupError: string | undefined;
			try {
				if (stopping) cleanupError = await stopping;
				else job?.finish();
			} catch (error) { cleanupError = cleanupFailure(error); }
			if (prepared?.handleError) cleanupError = cleanupError ? `${cleanupError}\n${prepared.handleError}` : prepared.handleError;
			if (!windows && child.pid) {
				if (cleanupError) watchUnconfirmedGroup(child.pid);
				else untrackDetachedChildPid(child.pid);
			}
			if (signal?.aborted) throw new Error("Operation aborted", { cause: cleanupError });
			if (failure) throw new Error(`Failed to run ${name}: ${failure.message}${cleanupError ? "\n" + cleanupError : ""}`, { cause: failure });
			let stderr = diagnostic.finish();
			if (code === null && !limited && child.signalCode && !stderr) stderr = `${name} terminated by ${child.signalCode}`;
			return { code, stderr, limited, cleanupError };
		} finally {
			signal?.removeEventListener("abort", stop);
			child.removeListener("error", onError);
			child.stdout?.removeListener("error", onPipeError);
			child.stderr?.removeListener("error", onPipeError);
			child.stderr?.removeListener("data", onStderr);
			reader?.removeListener("error", onPipeError);
			reader?.removeListener("line", onLine);
			reader?.close();
		}
	} finally { prepared?.release(); }
}
