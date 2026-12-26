import type { CodemodeOutputItem } from "../types.ts";
import type { CodemodeWasmModule } from "../wasm.ts";
import { MAX_ARGUMENT_CHARS, MAX_BRIDGE_CHARS, MAX_CALLS, MAX_TIMERS, MAX_ERROR_CHARS, MAX_OUTPUT_CHARS, MAX_OUTPUT_ITEMS, MAX_VALUE_CHARS } from "../limits.ts";

/**
 * Messages between the host (main thread) and the worker. Tool arguments,
 * results, and values cross as JSON strings: the worker passes them into and
 * out of the QuickJS VM as strings and never builds structured values itself.
 */

export interface WorkerData {
	code: string;
	pendingNamespaces?: readonly string[];
	/** `jsName` is the identifier the script uses; `description` is listed in `ALL_TOOLS`. */
	tools: { name: string; jsName: string; description: string }[];
	globals: { name: string; spread: boolean }[];
	/** Compiled `quickjs-wasi` module. Structured clone shares the compiled code with the worker. */
	wasm: CodemodeWasmModule;
	memoryLimitBytes: number | undefined;
	/** Snapshot for `load()`: key to JSON text. */
	store: Record<string, string>;
	/**
	 * One Int32 the host sets to non-zero before terminating the worker. The VM's interrupt handler
	 * polls it, because Bun's `worker.terminate()` cannot stop a thread that is spinning in wasm.
	 */
	interrupt: SharedArrayBuffer;
	/** Report drained VM waits so the host can exclude tool waiting from its budget. */
	pauseTimeoutWhileWaiting?: boolean;
}

/** JSON-encoded script error, with a source location when function creation fails. */
export type ScriptErrorJson = string;

export type WorkerToHostMessage =
	| { type: "call"; id: number; target: "tool" | "global"; name: string; args: string | undefined }
	/** Sent only after VM execution and queued jobs drain. Fences replies already sent by the host. */
	| { type: "idle"; received: number }
	| { type: "output"; item: CodemodeOutputItem }
	/** `writes` is a JSON array of `[key, json]` for `store()` and `[key]` for deletions. */
	| { type: "done"; ok: true; value: string | undefined; writes: string; reusable?: boolean; handledCallIds?: number[] }
	| { type: "done"; ok: false; error: ScriptErrorJson; originCallId?: number; beforeExecution?: true; reusable?: boolean; handledCallIds?: number[] }
	/** The VM failed outside the script's control, for example a wasm trap. */
	| { type: "crash"; message: string };

export type HostToWorkerMessage =
	/** `payload` is the JSON result when `ok`, otherwise the error message. */
	{ type: "result"; id: number; ok: boolean; payload: string | undefined; image?: true };

export function isWorkerToHostMessage(value: unknown): value is WorkerToHostMessage {
	if (typeof value !== "object" || value === null) return false;
	const message = value as Record<string, unknown>;
	switch (message.type) {
		case "idle": return Number.isSafeInteger(message.received) && (message.received as number) >= 0 && (message.received as number) <= MAX_CALLS;
		case "call": return Number.isSafeInteger(message.id) && (message.id as number) > 0 &&
			(message.target === "tool" || message.target === "global") && typeof message.name === "string" &&
			(message.args === undefined || typeof message.args === "string");
		case "output": {
			const item = message.item as Record<string, unknown> | undefined;
			return typeof item === "object" && item !== null && (item.type === "text" ? typeof item.text === "string" :
				item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string");
		}
		case "done":
			if (message.originCallId !== undefined && (message.ok !== false || !Number.isSafeInteger(message.originCallId)
				|| (message.originCallId as number) < 1 || (message.originCallId as number) > MAX_CALLS)) return false;
			if (message.reusable !== undefined && typeof message.reusable !== "boolean") return false;
			if (message.beforeExecution !== undefined && (message.ok !== false || message.beforeExecution !== true)) return false;
			if (message.handledCallIds !== undefined) {
				if (!Array.isArray(message.handledCallIds) || message.handledCallIds.length > MAX_CALLS) return false;
				for (let index = 0; index < message.handledCallIds.length; index++) {
					const id = message.handledCallIds[index];
					if (!Number.isSafeInteger(id) || id < 1 || id > MAX_CALLS || message.handledCallIds.indexOf(id) !== index) return false;
				}
			}
			return message.ok === true ? typeof message.writes === "string" &&
			(message.value === undefined || typeof message.value === "string") : message.ok === false && typeof message.error === "string";
		case "crash": return typeof message.message === "string";
		default: return false;
	}
}

export function isHostToWorkerMessage(value: unknown): value is HostToWorkerMessage {
	if (typeof value !== "object" || value === null) return false;
	const message = value as Record<string, unknown>;
	return message.type === "result" && Number.isSafeInteger(message.id) && typeof message.ok === "boolean" &&
		(message.payload === undefined || typeof message.payload === "string" && message.payload.length <=
			(message.ok && message.image === true ? MAX_BRIDGE_CHARS : MAX_VALUE_CHARS));
}

/** The worker checks before postMessage; the host independently checks before retention. */
export class BridgeBudget {
	private chars = 0;
	private outputs = 0;
	private textChars = 0;
	private calls = 0;
	private waits = 0;
	private done = false;
	consume(message: WorkerToHostMessage): boolean {
		if (this.done) return false;
		let chars = 0;
		switch (message.type) {
			case "idle":
				if (++this.waits > MAX_CALLS + MAX_TIMERS + 1 || message.received > this.calls) return false;
				break;
			case "call":
				if (++this.calls > MAX_CALLS || message.id !== this.calls || message.name.length > 1024) return false;
				chars = (message.args?.length ?? 0) + message.name.length;
				if (chars > MAX_ARGUMENT_CHARS) return false;
				break;
			case "output":
				if (++this.outputs > MAX_OUTPUT_ITEMS) return false;
				if (message.item.type === "text") {
					chars = message.item.text.length;
					if (chars > MAX_OUTPUT_CHARS - this.textChars) return false;
					this.textChars += chars;
				} else chars = message.item.data.length + message.item.mimeType.length;
				break;
			case "done":
				this.done = true;
				if (message.ok) {
					if ((message.value?.length ?? 0) > MAX_VALUE_CHARS) return false;
					chars = (message.value?.length ?? 0) + message.writes.length;
				} else {
					chars = message.error.length;
					if (chars > MAX_ERROR_CHARS * 4) return false;
				}
				break;
			case "crash": this.done = true; chars = message.message.length; break;
		}
		this.chars += chars;
		return this.chars <= MAX_BRIDGE_CHARS;
	}
}
