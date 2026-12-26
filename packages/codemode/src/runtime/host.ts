import { MessageChannel, type MessagePort, Worker } from "node:worker_threads";
import { WorkerPool } from "./worker-pool.ts";
import { assignCodemodeIdentifiers } from "../identifier.ts";
import { BoundedJson, encodedJsonPayload, isEncodedImageReply } from "../bounded-json.ts";
import { IDENTIFIER_RE as IDENTIFIER } from "../regex.ts";
import {
	DEFAULT_MEMORY_BYTES, DEFAULT_TIMEOUT_MS, MAX_BRIDGE_CHARS, MAX_CATALOG_CHARS,
	MAX_ERROR_CHARS, MAX_STORE_KEY_CHARS, MAX_STORE_KEYS, MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS,
	MAX_TIMEOUT_MS, MAX_TOOLS, MAX_VALUE_CHARS,
} from "../limits.ts";
import type {
	CodemodeCall,
	CodemodeCallStatus,
	CodemodeUnobservedGlobal,
	CodemodeError,
	CodemodeExecuteOptions,
	CodemodeOutputItem,
	CodemodeResult,
	CodemodeSandboxOptions,
	CodemodeStoreWrites,
	CodemodeTool,
} from "../types.ts";
import { type CodemodeWasmModule, loadQuickJSWasm } from "../wasm.ts";
import {
	BridgeBudget,
	type HostToWorkerMessage,
	isWorkerToHostMessage,
	type WorkerData,
	type WorkerToHostMessage,
} from "./protocol.ts";

const WORKER_EXEC_ARGV = ["--experimental-strip-types"];
const WORKER_COMPILED_EXEC_ARGV: string[] = [];
const WORKER_ENV = Object.freeze({});
const RESERVED_GLOBALS: ReadonlySet<string> = new Set([
	// QuickJS WASI built-ins are locked by the prelude. Reject collisions before
	// starting a worker; the runtime test checks this list against the live VM.
	"Object", "Function", "Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError",
	"URIError", "InternalError", "AggregateError", "SuppressedError", "Iterator", "Array", "parseInt", "parseFloat",
	"isNaN", "isFinite", "queueMicrotask", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
	"escape", "unescape", "Infinity", "NaN", "undefined", "eval", "Number", "Boolean", "String", "Math", "Reflect",
	"Symbol", "DisposableStack", "BigInt", "Date", "RegExp", "JSON", "Proxy", "Map", "Set", "WeakMap", "WeakSet",
	"ArrayBuffer", "SharedArrayBuffer", "Uint8ClampedArray", "Int8Array", "Uint8Array", "Int16Array", "Uint16Array",
	"Int32Array", "Uint32Array", "BigInt64Array", "BigUint64Array", "Float16Array", "Float32Array", "Float64Array",
	"DataView", "Promise", "AsyncDisposableStack", "WeakRef", "FinalizationRegistry", "DOMException", "btoa", "atob", "performance",
	"tools",
	"ALL_TOOLS",
	"console",
	"text",
	"image",
	"exit",
	"globalThis",
	"store",
	"load",
	"storeInfo",
	"batch",
	"setTimeout",
	"clearTimeout",
]);

function errorMessage(error: unknown): string {
	return (error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown sandbox error").slice(0, MAX_ERROR_CHARS);
}

/** Startup/fatal error path only; never retry a script after an installation change. */
function workerErrorMessage(error: unknown, prefix = ""): string {
	const message = prefix + errorMessage(error);
	const code = error instanceof Error && "code" in error ? error.code : undefined;
	if (code !== "ENOENT" && code !== "MODULE_NOT_FOUND" && code !== "ERR_MODULE_NOT_FOUND") return message.slice(0, MAX_ERROR_CHARS);
	const hint = "Codemode worker could not load a required file. If the installation was updated or replaced, restart the application and resume the session. If this persists, rebuild or reinstall the runtime. No script was automatically retried. Original error: ";
	return hint + message.slice(0, MAX_ERROR_CHARS - hint.length);
}

function serializeStore(store: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
	const serialized: Record<string, string> = Object.create(null);
	if (!store) return serialized;
	let chars = 0;
	let count = 0;
	const serializer = new BoundedJson();
	const keys = Object.keys(store);
	if (keys.length > MAX_STORE_KEYS) throw new RangeError("Codemode store keys exceed limits");
	for (const key of keys) {
		if (++count > MAX_STORE_KEYS || key.length > MAX_STORE_KEY_CHARS) throw new RangeError("Codemode store keys exceed limits");
		const json = serializer.stringify(store[key], MAX_STORE_VALUE_CHARS);
		if (json !== undefined) {
			chars += key.length + json.length;
			if (chars > MAX_STORE_TOTAL_CHARS) throw new RangeError("Codemode store exceeds its limit");
			serialized[key] = json;
		}
	}
	return serialized;
}

function parseStoreWrites(json: string): CodemodeStoreWrites {
	const writes: CodemodeStoreWrites = { set: Object.create(null), delete: [] };
	const entries: unknown = JSON.parse(json);
	if (!Array.isArray(entries) || entries.length > MAX_STORE_KEYS) throw new Error("Invalid Codemode store writes");
	let chars = 0;
	for (const entry of entries) {
		if (!Array.isArray(entry) || entry.length > 2) throw new Error("Invalid Codemode store entry");
		const [key, value] = entry;
		if (typeof key !== "string" || key.length > MAX_STORE_KEY_CHARS || value !== undefined && typeof value !== "string") throw new Error("Invalid Codemode store key/value");
		chars += key.length + (value?.length ?? 0);
		if (value?.length > MAX_STORE_VALUE_CHARS || chars > MAX_STORE_TOTAL_CHARS + MAX_STORE_KEYS * MAX_STORE_KEY_CHARS) throw new RangeError("Codemode store writes exceed limits");
		if (value === undefined) writes.delete.push(key);
		else writes.set[key] = JSON.parse(value);
	}
	return writes;
}

function defaultWorkerUrl(): URL {
	// `.ts` when running from source (tests, tsx), `.js` from the published dist.
	return new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);
}

interface PendingCall {
	id: number;
	name: string;
	record: CodemodeCall | undefined;
	startedAt: number;
	controller: AbortController;
}

interface ExecutionOptions {
	pendingNamespaces?: readonly string[];
	code: string;
	tools: ReadonlyMap<string, CodemodeTool>;
	globals: ReadonlyMap<string, CodemodeTool>;
	toolCatalog: WorkerData["tools"];
	globalCatalog: WorkerData["globals"];
	timeoutMs: number;
	pauseTimeoutWhileWaiting: boolean;
	signal: AbortSignal | undefined;
	memoryLimitBytes: number | undefined;
	store: Record<string, string>;
	wasm: Promise<CodemodeWasmModule>;
	workerUrl: string | URL;
	lifecycle: { workersStarted: number; workersStopped: number };
	pool: WorkerPool | undefined;
}

/**
 * One script and fresh QuickJS VM. A pooled lease owns a dedicated port until
 * VM disposal; failures always terminate its worker, including microtask loops.
 */
class Execution {
	readonly promise: Promise<CodemodeResult>;
	get completed(): boolean { return this.finished; }
	private resolveResult!: (result: CodemodeResult) => void;
	private worker: Worker | undefined;
	private port: MessagePort | undefined;
	private readonly pool: WorkerPool | undefined;
	private readonly interrupt = new SharedArrayBuffer(4);
	private tools: ReadonlyMap<string, CodemodeTool> | undefined;
	private globals: ReadonlyMap<string, CodemodeTool> | undefined;
	private readonly signal: AbortSignal | undefined;
	private timer: NodeJS.Timeout | undefined;
	private readonly timeoutMs: number;
	private readonly pauseTimeoutWhileWaiting: boolean;
	private remainingMs: number;
	private activeSince = 0;
	private sentReplies = 0;
	private readonly output: CodemodeOutputItem[] = [];
	private readonly calls: CodemodeCall[] = [];
	private readonly pending = new Map<number, PendingCall>();
	/** At most MAX_CALLS, error paths only; payload strings already have MAX_ERROR_CHARS. */
	private failedGlobals: CodemodeUnobservedGlobal[] | undefined;
	private finished = false;
	private readonly budget = new BridgeBudget();
	private readonly serializer = new BoundedJson();
	private replyChars = 0;
	private readonly lifecycle: ExecutionOptions["lifecycle"];

	constructor(options: ExecutionOptions) {
		this.pool = options.pool;
		this.lifecycle = options.lifecycle;
		this.promise = new Promise<CodemodeResult>((resolve) => {
			this.resolveResult = resolve;
		});
		this.tools = options.tools;
		this.globals = options.globals;
		this.signal = options.signal;

		this.timeoutMs = this.remainingMs = options.timeoutMs;
		this.pauseTimeoutWhileWaiting = options.pauseTimeoutWhileWaiting;
		this.resumeClock();

		if (options.signal) {
			if (options.signal.aborted) {
				this.onAbort();
			} else {
				options.signal.addEventListener("abort", this.onAbort, { once: true });
			}
		}

		void options.wasm.then(
			(wasm) => this.start(options, wasm),
			(error: unknown) => {
				this.finish({ kind: "sandbox", message: `Failed to load QuickJS: ${errorMessage(error)}` });
			},
		).catch(this.onStartFailure);
	}
	private readonly onStartFailure = (error: unknown): void => {
		this.finish({ kind: "sandbox", message: errorMessage(error) });
	};
	private readonly onTimeout = (): void => {
		this.finish({ kind: "timeout", message: `Execution timed out after ${this.timeoutMs} ms${this.pauseTimeoutWhileWaiting ? " of active time" : ""}` });
	};
	private resumeClock(): void {
		if (this.finished || this.timer !== undefined) return;
		this.activeSince = performance.now();
		this.timer = setTimeout(this.onTimeout, Math.ceil(this.remainingMs));
	}
	private pauseClock(received: number): void {
		// A quick host reply can overtake the VM's idle notification. Never pause
		// a resumed VM on a stale notification, or pending tools could mask a loop.
		if (!this.pauseTimeoutWhileWaiting || received !== this.sentReplies || !this.pending.size || this.timer === undefined) return;
		this.remainingMs -= performance.now() - this.activeSince;
		clearTimeout(this.timer);
		this.timer = undefined;
		if (this.remainingMs <= 0) this.onTimeout();
	}

	abort(message: string): Promise<CodemodeResult> {
		this.finish({ kind: "aborted", message });
		return this.promise;
	}

	private async start(options: ExecutionOptions, wasm: CodemodeWasmModule): Promise<void> {
		if (this.finished) return;
		const workerData: WorkerData = {
			code: options.code,
			tools: options.toolCatalog,
			pendingNamespaces: options.pendingNamespaces,
			globals: options.globalCatalog,
			wasm,
			memoryLimitBytes: options.memoryLimitBytes,
			store: options.store,
			interrupt: this.interrupt,
			pauseTimeoutWhileWaiting: this.pauseTimeoutWhileWaiting,
		};
		let worker: Worker;
		try {
			// Host preload/inspector hooks and environment credentials are not VM dependencies.
			const source = typeof options.workerUrl === "string" ? options.workerUrl.endsWith(".ts") : options.workerUrl.pathname.endsWith(".ts");
			worker = this.pool ? await this.pool.acquire(this) : new Worker(options.workerUrl, { workerData, execArgv: source ? WORKER_EXEC_ARGV : WORKER_COMPILED_EXEC_ARGV, env: WORKER_ENV });
		} catch (error) {
			this.finish({ kind: "sandbox", message: workerErrorMessage(error, "Failed to start worker: ") });
			return;
		}
		if (this.finished) { await this.pool?.release(worker, this, false); return; }
		this.worker = worker;
		worker.on("error", this.onWorkerError);
		worker.on("exit", this.onWorkerExit);
		if (this.pool) {
			const channel = new MessageChannel();
			this.port = channel.port1;
			this.port.on("message", this.handleMessage);
			try { worker.postMessage({ data: workerData, port: channel.port2 }, [channel.port2]); }
			catch (error) { channel.port2.close(); this.onWorkerError(error); }
		} else {
			this.lifecycle.workersStarted++;
			worker.on("message", this.handleMessage);
		}
	}
	private readonly onWorkerError = (error: unknown): void => {
		this.finish({ kind: "sandbox", name: error instanceof Error ? error.name : undefined, message: workerErrorMessage(error) });
	};
	private readonly onWorkerExit = (code: number): void => {
		this.finish({ kind: "sandbox", message: `Worker exited with code ${code} before the script settled` });
	};

	private readonly onAbort = (): void => {
		const reason: unknown = this.signal?.reason;
		this.finish({ kind: "aborted", message: reason instanceof Error ? reason.message : "Execution aborted" });
	};

	private post(message: HostToWorkerMessage): void {
		if (this.pauseTimeoutWhileWaiting) {
			this.resumeClock();
			this.sentReplies++;
		}
		(this.port ?? this.worker)?.postMessage(message);
	}

	private readonly handleMessage = (message: unknown): void => {
		if (this.finished) return;
		if (!isWorkerToHostMessage(message) || !this.budget.consume(message)) {
			this.finish({ kind: "sandbox", message: "Invalid or oversized Codemode bridge message" });
			return;
		}
		switch (message.type) {
			case "idle":
				this.pauseClock(message.received);
				break;
			case "output":
				this.output.push(message.item);
				break;
			case "call":
				void this.handleCall(message);
				break;
			case "done":
				this.handleDone(message);
				break;
			case "crash":
				this.finish({ kind: "sandbox", message: message.message });
				break;
		}
	};

	private handleDone(message: Extract<WorkerToHostMessage, { type: "done" }>): void {
		try {
		for (const call of this.calls) if (call.status === "error") call.failureHandled = message.handledCallIds?.includes(call.id!) === true;
		if (!message.ok) {
			const parsed = JSON.parse(message.error) as Omit<CodemodeError, "kind">;
			const error: CodemodeError = { kind: "script", message: typeof parsed.message === "string" ? parsed.message : "Script failed",
				name: typeof parsed.name === "string" ? parsed.name : undefined, stack: typeof parsed.stack === "string" ? parsed.stack : undefined };
			if (message.originCallId !== undefined) error.originCallId = message.originCallId;
			if (message.beforeExecution) {
				error.beforeExecution = true;
				const location = parsed.sourceLocation;
				if (location && Number.isSafeInteger(location.line) && location.line > 0 && typeof location.excerpt === "string"
					&& (location.byteColumn === undefined || (Number.isSafeInteger(location.byteColumn) && location.byteColumn > 0))) {
					error.sourceLocation = location;
				}
			}
			this.finish(error, undefined, undefined, false, message.handledCallIds);
			return;
		}
		this.finish(undefined, message.value === undefined ? undefined : JSON.parse(message.value), parseStoreWrites(message.writes), message.reusable === true, message.handledCallIds);
		} catch (error) {
			this.finish({ kind: "sandbox", message: errorMessage(error) });
		}
	}

	private async handleCall(message: Extract<WorkerToHostMessage, { type: "call" }>): Promise<void> {
		const { id, name } = message;
		const isTool = message.target === "tool";
		const record: CodemodeCall | undefined = isTool ? { id, name, status: "cancelled", durationMs: 0 } : undefined;
		if (record) this.calls.push(record);
		const pending: PendingCall = { id, name, record, startedAt: performance.now(), controller: new AbortController() };
		this.pending.set(id, pending);

		let status: CodemodeCallStatus;
		let reply: HostToWorkerMessage;
		try {
			const tool = (isTool ? this.tools : this.globals)?.get(name);
			if (!tool) throw new Error(`Unknown ${isTool ? "tool" : "global"} "${name}"`);
			const args: unknown = message.args === undefined ? undefined : JSON.parse(message.args);
			const value = await tool.execute(args, { signal: pending.controller.signal, callId: id });
			if (this.finished) return;
			const payload = encodedJsonPayload(value) ?? (value === undefined ? undefined : this.serializer.stringify(value, MAX_VALUE_CHARS));
			const largeImage = payload !== undefined && payload.length > MAX_VALUE_CHARS;
			if (largeImage && !isEncodedImageReply(value)) throw new RangeError("Codemode JSON value exceeds its limit");
			this.replyChars += payload?.length ?? 0;
			if (this.replyChars > MAX_BRIDGE_CHARS) throw new RangeError("Codemode cumulative tool result limit exceeded");
			reply = { type: "result", id, ok: true, payload };
			if (largeImage) reply.image = true;
			status = "ok";
		} catch (error) {
			reply = { type: "result", id, ok: false, payload: errorMessage(error) };
			status = "error";
		}

		// Already cancelled by finish(): the record keeps "cancelled" and the
		// worker is gone or going.
		if (!this.pending.delete(id)) return;
		if (record) {
			record.status = status;
			record.durationMs = performance.now() - pending.startedAt;
		} else if (status === "error") (this.failedGlobals ??= []).push({ id, name, status, error: reply.payload });
		this.post(reply);
	}

	private finish(error: CodemodeError | undefined, value?: unknown, writes?: CodemodeStoreWrites, reusable = false, handledCallIds?: number[]): void {
		if (this.finished) return;
		this.finished = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.signal?.removeEventListener("abort", this.onAbort);

		const now = performance.now();
		let unobservedGlobals: CodemodeUnobservedGlobal[] | undefined;
		if (this.failedGlobals) for (const failure of this.failedGlobals) if (!handledCallIds?.includes(failure.id)) (unobservedGlobals ??= []).push(failure);
		this.failedGlobals = undefined;
		for (const pending of this.pending.values()) {
			if (pending.record) pending.record.durationMs = now - pending.startedAt;
			else (unobservedGlobals ??= []).push({ id: pending.id, name: pending.name, status: "cancelled" });
			pending.controller.abort();
		}
		this.pending.clear();
		this.tools = undefined;
		this.globals = undefined;

		const result: CodemodeResult = error
			? { ok: false, error, output: this.output, calls: this.calls, handledCallIds, unobservedGlobals }
			: {
					ok: true,
					value,
					output: this.output,
					calls: this.calls,
					storeWrites: writes ?? { set: Object.create(null), delete: [] },
					handledCallIds,
					unobservedGlobals,
				};
		if (!this.worker) {
			this.resolveResult(result);
			return;
		}
		Atomics.store(new Int32Array(this.interrupt), 0, 1);
		const worker = this.worker;
		this.worker = undefined;
		this.port?.removeAllListeners();
		this.port?.close();
		this.port = undefined;
		if (this.pool) {
			worker.removeListener("error", this.onWorkerError);
			worker.removeListener("exit", this.onWorkerExit);
			const retiring = this.pool.release(worker, this, reusable && error === undefined);
			if (retiring) void retiring.then(() => this.resolveResult(result));
			else this.resolveResult(result);
			return;
		}
		worker
			.terminate()
			.catch(() => undefined)
			.then(() => { worker.removeAllListeners(); this.lifecycle.workersStopped++; this.resolveResult(result); });
	}
}

/**
 * Runs JavaScript in a QuickJS VM (a separate wasm instance) inside a worker
 * thread. The script sees `tools.<name>(args)` for every registered tool, `ALL_TOOLS`,
 * the output helpers `text`, `image`, `exit`, and `console.*`, `store`/`load`, and the
 * bounded `setTimeout`/`clearTimeout` and configured globals; no `fetch`, `process`, `require` or modules.
 *
 * Each `execute()` gets a fresh VM. Optional Worker reuse is bounded to one
 * slot per sandbox; `close()` aborts execution and disposes the retained Worker.
 */
export class CodemodeSandbox {
	private readonly toolsByName = new Map<string, CodemodeTool>();
	private readonly globalsByName = new Map<string, CodemodeTool>();
	private readonly timeoutMs: number;
	private readonly pauseTimeoutWhileWaiting: boolean;
	private readonly memoryLimitBytes: number | undefined;
	private readonly wasm: CodemodeWasmModule | Promise<CodemodeWasmModule> | undefined;
	private readonly workerUrl: string | URL;
	private readonly running = new Set<Execution>();
	private closed = false;
	private toolSnapshot: ReadonlyMap<string, CodemodeTool> | undefined;
	private toolCatalog: WorkerData["tools"] = [];
	private readonly globalCatalog: WorkerData["globals"] = [];
	private readonly lifecycle = { workersStarted: 0, workersStopped: 0 };
	private readonly pool: WorkerPool | undefined;
	/** Diagnostic snapshot, allocated only on explicit inspection. */
	get stats() { return { activeExecutions: this.running.size, ...this.lifecycle }; }

	constructor(options: CodemodeSandboxOptions = {}) {
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.pauseTimeoutWhileWaiting = options.timeoutMode === "active";
		this.memoryLimitBytes = options.memoryLimitBytes ?? DEFAULT_MEMORY_BYTES;
		if (!Number.isSafeInteger(this.memoryLimitBytes) || this.memoryLimitBytes < 1024 * 1024 || this.memoryLimitBytes > DEFAULT_MEMORY_BYTES) throw new RangeError("Invalid Codemode memory limit");
		this.wasm = options.wasm;
		this.workerUrl = options.workerUrl ?? defaultWorkerUrl();
		this.pool = options.reuseWorker ? new WorkerPool(this.workerUrl, this.lifecycle) : undefined;
		for (const tool of options.tools ?? []) this.registerTool(tool);
		const namespaces = new Set<string>();
		for (const global of options.globals ?? []) {
			const parts = global.name.split(".");
			if (parts.length > 2 || !parts.every((part) => IDENTIFIER.test(part))) {
				throw new Error(`Invalid global name "${global.name}"`);
			}
			if (RESERVED_GLOBALS.has(parts[0])) throw new Error(`Global "${global.name}" conflicts with a reserved VM global "${parts[0]}"`);
			if (this.globalsByName.has(global.name)) throw new Error(`Global "${global.name}" is already registered`);
			if (parts.length === 2) namespaces.add(parts[0]);
			this.globalsByName.set(global.name, global);
			this.globalCatalog.push({ name: global.name, spread: global.spread === true });
		}
		for (const name of namespaces) {
			if (this.globalsByName.has(name)) throw new Error(`Global "${name}" conflicts with the namespace "${name}"`);
		}
	}

	/** Throws if a tool with the same name is already registered. */
	registerTool(tool: CodemodeTool): void {
		if (this.closed) throw new Error("Sandbox is closed");
		if (tool.name.length > 1024 || this.toolsByName.size >= MAX_TOOLS) throw new RangeError("Codemode tool catalog exceeds limits");
		if (this.toolsByName.has(tool.name)) throw new Error(`Tool "${tool.name}" is already registered`);
		this.toolsByName.set(tool.name, tool);
		this.toolSnapshot = undefined;
	}

	unregisterTool(name: string): boolean {
		this.toolSnapshot = undefined;
		return this.toolsByName.delete(name);
	}

	get tools(): CodemodeTool[] {
		return [...this.toolsByName.values()];
	}

	get globals(): CodemodeTool[] {
		return [...this.globalsByName.values()];
	}

	/**
	 * `code` is an async function body: `return` and top-level `await` work.
	 * Never rejects for script failures; those come back as `{ ok: false }`.
	 * The script can use `store(key, value)` and `load(key)` on `options.store`.
	 */
	async execute(code: string, options: CodemodeExecuteOptions = {}): Promise<CodemodeResult> {
		if (this.closed) return Promise.reject(new Error("Sandbox is closed"));
		if (this.running.size !== 0) throw new Error("Codemode sandbox already has an active execution");
		const timeoutMs = options.timeoutMs ?? this.timeoutMs;
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) throw new RangeError("Codemode timeout must be 1..300000 ms");
		if (!this.toolSnapshot) {
			this.toolCatalog = [];
			const identifiers = assignCodemodeIdentifiers(this.toolsByName.keys());
			let chars = 0;
			for (const tool of this.toolsByName.values()) {
				const description = tool.description ?? "";
				chars += tool.name.length * 2 + description.length;
				if (chars > MAX_CATALOG_CHARS) throw new RangeError("Codemode catalog text exceeds its limit");
				this.toolCatalog.push({ name: tool.name, jsName: identifiers.get(tool.name)!, description });
			}
			this.toolSnapshot = new Map(this.toolsByName);
		}
		const pending = options.pendingNamespaces;
		if (pending?.length) {
			if (pending.length > MAX_TOOLS) throw new RangeError("Too many pending namespaces");
			let chars = 0;
			for (const name of pending) {
				if (typeof name !== "string" || !name) throw new TypeError("Expected a namespace name");
				chars += name.length;
				if (chars > MAX_CATALOG_CHARS) throw new RangeError("Pending namespace text exceeds its limit");
			}
		}
		const execution = new Execution({
			pendingNamespaces: pending?.slice(),
			code,
			tools: this.toolSnapshot,
			globals: this.globalsByName,
			toolCatalog: this.toolCatalog,
			globalCatalog: this.globalCatalog,
			timeoutMs,
			pauseTimeoutWhileWaiting: this.pauseTimeoutWhileWaiting,
			signal: options.signal,
			memoryLimitBytes: this.memoryLimitBytes,
			store: serializeStore(options.store),
			wasm: this.wasm === undefined ? loadQuickJSWasm() : Promise.resolve(this.wasm),
			workerUrl: this.workerUrl,
			lifecycle: this.lifecycle,
			pool: this.pool,
		});
		this.running.add(execution);
		try { return await execution.promise; }
		finally { this.running.delete(execution); }
	}

	/** Aborts in-flight executions (they resolve with `kind: "aborted"`) and rejects new ones. */
	async close(): Promise<void> {
		this.closed = true;
		await Promise.all([...this.running].map((execution) => execution.abort("Sandbox closed")));
		await this.pool?.close();
		this.toolsByName.clear();
		this.globalsByName.clear();
		this.toolSnapshot = undefined;
		this.toolCatalog.length = 0;
		this.globalCatalog.length = 0;
	}
}
