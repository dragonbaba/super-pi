import type { ToolResultMessage } from "@super-pi/ai";
import { BoundedJson } from "@super-pi/codemode/bounded-json";
import { MAX_VALUE_CHARS } from "@super-pi/codemode/limits";
import { MAX_CODEMODE_RETAINED_CHARS, MAX_CODEMODE_RETAINED_RESULTS } from "./codemode-constants.ts";
import { MCP_SOURCE_BYTES, serializeMcpStructured, verifiedMcpSource, type McpTypedSource } from "./tool-result-source.ts";
import { capturedOutput, readCapturedOutput, readVerifiedFile, type CapturedOutput } from "./tools/captured-output.ts";
import { OutputAccumulator } from "./tools/output-accumulator.ts";
import { readShellExecution } from "./tools/shell-execution.ts";

export interface OutputReference { ref: string; format: "text" | "json"; complete: boolean | "unknown"; }
type FieldPath = (string | number)[];
interface OutputRecord { source: CapturedOutput; reference: OutputReference; chars: number; }
interface JsonPageCache { record: OutputRecord; root: unknown; scratch?: Buffer; }
const MAX_PAGE_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_PAGE_CACHE_ENTRIES = 64 * 1024;

// For valid JSON, commas and opening delimiters bound element, key and
// container counts. Punctuation inside strings can only turn a hit into a miss.
function fitsPageCache(text: string): boolean {
	let entries = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if ((code === 44 || code === 91 || code === 123) && ++entries > MAX_PAGE_CACHE_ENTRIES) return false;
	}
	return true;
}

const OUTPUT_CHUNK_CHARS = 16 * 1024;
const STRUCTURED_CAPTURE_OPTIONS = Object.freeze({ maxBytes: 1, maxLines: 1, maxSpillBytes: MCP_SOURCE_BYTES, captureData: true });

/** One live session branch owns bounded historical output, independent of staged store writes.
 * Only producer captures/verified structuredContent enter this map. No display-text inference.
 * Clear on branch restore/reload/disposal. Files retain the existing private temp lifetime.
 */
export class CodemodeOutputs {
	private readonly records = new Map<string, OutputRecord>();
	private readonly serializer = new BoundedJson();
	private chars = 0;
	private generation = 0;
	private closed = false;
	/** One disk/JSON buffer at a time, even when scripts request parallel data pages. */
	private reading: Promise<void> | undefined;
	private pageCache?: JsonPageCache;

	clear(): void { this.generation++; this.pageCache = undefined; this.records.clear(); this.chars = 0; }
	close(): void { this.closed = true; this.clear(); }

	async capture(result: ToolResultMessage, ref: string): Promise<{ outputs: OutputReference[]; structured: Map<McpTypedSource, string> }> {
		if (this.closed) throw new Error("[OUTPUT_EXPIRED] Output owner is disposed");
		const generation = this.generation;
		const outputs: OutputReference[] = [], structured = new Map<McpTypedSource, string>();
		const native = capturedOutput(result.content);
		if (native) outputs.push(this.keep(ref + ":output:0", native, "text", readShellExecution(result.details)?.output.complete ?? "unknown"));
		for (const block of result.content) {
			const source = (block as { mcpSource?: McpTypedSource }).mcpSource;
			if (source?.kind !== "structured") continue;
			const json = serializeMcpStructured(verifiedMcpSource(source).value);
			structured.set(source, json);
			let capture: CapturedOutput = { kind: "text", text: json };
			if (json.length > MAX_CODEMODE_RETAINED_CHARS) {
				const output = new OutputAccumulator(STRUCTURED_CAPTURE_OPTIONS);
				try {
					for (let offset = 0; offset < json.length;) {
						let end = Math.min(json.length, offset + OUTPUT_CHUNK_CHARS);
						const last = json.charCodeAt(end - 1);
						if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
						output.append(Buffer.from(json.slice(offset, end), "utf8")); offset = end;
					}
					output.finish(); await output.closeTempFile(); capture = output.capture();
				} catch (error) { await output.discardTempFile(); throw error; }
			}
			if (generation !== this.generation) throw new Error("[OUTPUT_EXPIRED] Output owner changed during capture");
			outputs.push(this.keep(`${ref}:output:${outputs.length}`, capture, "json", capture.kind !== "file" || !capture.capped));
		}
		return { outputs, structured };
	}

	private keep(ref: string, source: CapturedOutput, format: OutputReference["format"], complete: OutputReference["complete"]): OutputReference {
		if (this.pageCache?.record.reference.ref === ref) this.pageCache = undefined;
		const chars = source.kind === "text" ? source.text.length : 0;
		while (this.records.size && (this.records.size >= MAX_CODEMODE_RETAINED_RESULTS || this.chars + chars > MAX_CODEMODE_RETAINED_CHARS)) {
			const key = this.records.keys().next().value!;
			const evicted = this.records.get(key)!;
			if (this.pageCache?.record === evicted) this.pageCache = undefined;
			this.chars -= evicted.chars; this.records.delete(key);
		}
		const reference = { ref, format, complete: source.kind === "file" && source.capped ? false : complete };
		this.records.set(ref, { source, reference, chars }); this.chars += chars;
		return reference;
	}

	async read(ref: unknown, input: unknown, signal?: AbortSignal): Promise<object> {
		const generation = this.generation;
		while (this.reading) {
			await this.reading; signal?.throwIfAborted();
			if (generation !== this.generation) throw new Error("[OUTPUT_EXPIRED] Output owner changed while waiting");
		}
		// One deferred for this explicit data operation, never per output chunk/progress.
		let release!: () => void;
		this.reading = new Promise<void>(resolve => { release = resolve; });
		const previous = this.pageCache;
		this.pageCache = undefined;
		try { return await this.readInner(ref, input, signal, previous); }
		finally { this.reading = undefined; release(); }
	}

	private async readInner(ref: unknown, input: unknown, signal: AbortSignal | undefined, previous?: JsonPageCache): Promise<object> {
		if (typeof ref !== "string" || !this.records.has(ref)) throw new Error("[OUTPUT_REF_UNAVAILABLE] Unknown output reference. Pass an entry from result.outputs as readOutput(entry.ref); show(result.ref) displays the result. For expired or missing output refs, use the recorded Output path if available. Do not rerun completed tools.");
		if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) throw new TypeError("readOutput options must be an object");
		const options = (input ?? {}) as { format?: string; path?: FieldPath; paths?: FieldPath[]; offset?: number; limit?: number };
		const record = this.records.get(ref)!, generation = this.generation;
		const format = options.format ?? record.reference.format;
		if (format !== "text" && format !== "json") throw new TypeError("readOutput format must be text or json");
		if (format === "json" && record.reference.complete !== true) throw new Error("[OUTPUT_INCOMPLETE] JSON requires a complete captured document; inspect execution facts and the saved output. Do not repeat completed commands.");
		if (options.paths !== undefined) {
			if (format !== "json" || options.path !== undefined || options.offset !== undefined || options.limit !== undefined)
				throw new TypeError("readOutput paths selects JSON fields; use path with offset/limit for a contiguous page");
			if (!Array.isArray(options.paths)) throw new TypeError("readOutput paths must be an array of field paths");
			for (const path of options.paths) validateFieldPath(path);
		} else if (options.path !== undefined) validateFieldPath(options.path);
		if (options.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0))
			throw new RangeError("readOutput offset must be a nonnegative safe integer");
		if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit <= 0))
			throw new RangeError("readOutput limit must be a positive safe integer");

		const cache = format === "json" && previous?.record === record ? previous : undefined;
		const source = record.source;
		let text = "";
		if (cache && source.kind === "file") {
			cache.scratch ??= Buffer.allocUnsafe(source.bytes + 1);
			await readVerifiedFile(source, signal, cache.scratch);
		} else {
			text = await readCapturedOutput(source, signal);
		}
		signal?.throwIfAborted();
		if (generation !== this.generation || this.records.get(ref) !== record) throw new Error("[OUTPUT_EXPIRED] Output owner changed during read");
		let root: unknown;
		try { root = cache ? cache.root : format === "json" ? JSON.parse(text) : text; }
		catch { throw new Error("[OUTPUT_INVALID_JSON] The original complete output is not JSON. Execution status is unchanged; do not rerun completed commands."); }
		let value = root;
		if (options.paths) {
			// Only references to the selected fields are staged. The existing encoder
			// bounds the entire reply, including repeated selections of a large value.
			const fields: unknown[] = [];
			for (const path of options.paths) fields.push(selectField(value, path));
			value = fields;
		} else if (options.path) value = selectField(value, options.path);
		let nextOffset: number | null = null;
		const paged = options.offset !== undefined || options.limit !== undefined;
		if (paged) {
			if (!Array.isArray(value) && typeof value !== "string") throw new TypeError("readOutput offset/limit requires an array or text field");
			const offset = options.offset ?? 0, end = Math.min(value.length, offset + (options.limit ?? value.length));
			nextOffset = end < value.length ? end : null; value = value.slice(offset, end);
		}
		const sourceComplete = record.reference.complete;
		try {
			const complete = nextOffset === null ? sourceComplete : false;
			const reply = this.serializer.encode({ data: value, complete, nextOffset, sourceComplete: paged ? sourceComplete : undefined }, MAX_VALUE_CHARS);
			// Only encoded data leaves this owner. Terminal pages and errors drop both
			// the parsed document and verification buffer instead of pinning results.
			if (nextOffset !== null && format === "json" && source.kind === "file" && source.bytes <= MAX_PAGE_CACHE_BYTES) {
				if (cache) this.pageCache = cache;
				else if (fitsPageCache(text)) this.pageCache = { record, root };
			}
			return reply;
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			// A large string trips the normal encoder's lower bound before emission.
			if (!paged && format === "text" && record.reference.format === "text" && sourceComplete === true && typeof value === "string") {
				const image = this.serializer.encodeCapturedImage(value);
				if (image) return image;
			}
			throw new Error("[OUTPUT_SELECTION_TOO_LARGE] Select a smaller path or offset/limit page. Continue until nextOffset is null. For large images read the saved image file. Do not rerun completed tools.");
		}
	}
}

function validateFieldPath(path: unknown): void {
	if (!Array.isArray(path)) throw new TypeError("readOutput field paths must be arrays");
	for (const key of path) {
		if (typeof key !== "string" && !(Number.isSafeInteger(key) && key >= 0))
			throw new TypeError("readOutput path must contain object keys or nonnegative array indexes");
	}
}

function selectField(value: unknown, path: FieldPath): unknown {
	for (const key of path) {
		if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) throw new Error("[OUTPUT_PATH_MISSING] Requested field is absent in the captured data");
		value = (value as Record<string | number, unknown>)[key];
	}
	return value;
}
