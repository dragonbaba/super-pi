/**
 * JavaScript evaluated inside the QuickJS VM before the script runs.
 *
 * The VM is its own wasm instance, so nothing here guards a realm boundary.
 * The prelude keeps the host bridge in a closure so the script cannot call it
 * directly, and builds `tools`, `ALL_TOOLS`, the output helpers (`text`, `image`,
 * `exit`, `console`), and globals on top of it. Tool arguments and results cross
 * as JSON strings and are parsed on this side.
 *
 * Output helpers: `text(value)` appends a text item (non-strings are
 * JSON-stringified), `image(urlOrItem)` appends an image from a base64 `data:` URL, an
 * `{ image_url }` object, or an MCP `ImageContent` block, and `exit()` ends the script
 * successfully. `console.*` appends text items like `text()`.
 *
 * `store(key, value)` and `load(key)` are synchronous: they work on a snapshot of
 * JSON text passed in as `storeJson`, and the keys the script wrote are reported
 * with a successful "done".
 *
 * Evaluates to a function `(bridge, toolsJson, globalsJson, storeJson, pendingJson) => { compile, settle, run, stalled }`.
 * `toolsJson` lists `{ name, jsName, description }`: `tools[jsName]` and `tools[name]` call the
 * tool, and `ALL_TOOLS` lists `{ name: jsName, toolName: name, description }`.
 * `stalled()` reports a script that has neither pending host calls nor timers.
 * `globalsJson` lists `{ name, spread }`; `a.b` names are grouped into a frozen `a` object.
 * `bridge(kind, a, b, c)` with kind "call" or "global" (id, name, argsJson),
 * "output" ("text", text) or ("image", data, mimeType), or "done" (ok, valueJsonOrErrorJson, writesJson).
 */
import {
	MAX_ARGUMENT_CHARS, MAX_BRIDGE_CHARS, MAX_CALLS, MAX_TIMERS, MAX_TIMEOUT_MS, MAX_ERROR_CHARS, MAX_OUTPUT_CHARS, MAX_OUTPUT_ITEMS,
	DEFAULT_STORE_INFO_LIMIT, MAX_STORE_KEY_CHARS, MAX_STORE_KEYS, MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS, MAX_VALUE_CHARS,
} from "../limits.ts";

const IMAGE_HELPER_EXPECTS =
	"image expects a non-empty image URL string, an object with image_url, or a raw MCP image block";

export const PRELUDE_SOURCE: string = `(function (bridge, toolsJson, globalsJson, storeJson, pendingJson) {
	"use strict";
	// The script shares these intrinsics with the bridge. Capturing JSON.stringify
	// alone does not protect its own records/arrays from an inherited toJSON patch.
	// Freeze once at VM startup, including prototypes reached only through instances.
	(function lockdown() {
		const overridable = new Set(["constructor", "name", "message", "toString", "toLocaleString", "valueOf", "toJSON"]);
		const seen = new Set([globalThis]);
		const queue = [];
		function add(value) {
			if ((typeof value === "object" && value !== null) || typeof value === "function") {
				if (!seen.has(value)) { seen.add(value); queue.push(value); }
			}
		}
		// Frozen prototype data properties also block assignment on instances.
		// Accessors preserve common overrides (e.g. this.name in an Error subclass).
		function allowOverride(object, key, value, enumerable) {
			// Method accessors have no prototype.constructor to visit recursively.
			const { get, set } = Object.getOwnPropertyDescriptor({
				get accessor() { return value; },
				set accessor(next) {
					if (this === object) throw new TypeError("Cannot assign to read only property '" + String(key) + "' of a built-in");
					if ((typeof this !== "object" || this === null) && typeof this !== "function") return;
					Object.defineProperty(this, key, { value: next, writable: true, enumerable: true, configurable: true });
				},
			}, "accessor");
			Object.defineProperty(object, key, { get, set, enumerable, configurable: false });
			add(get); add(set);
		}
		for (const key of Reflect.ownKeys(globalThis)) {
			const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
			add(descriptor.value); add(descriptor.get); add(descriptor.set);
			if ("value" in descriptor && descriptor.configurable) {
				Object.defineProperty(globalThis, key, { writable: false, configurable: false });
			}
		}
		add(Object.getPrototypeOf(function* () {}));
		add(Object.getPrototypeOf(async function () {}));
		add(Object.getPrototypeOf(async function* () {}));
		add(Object.getPrototypeOf(Int8Array));
		add(Object.getPrototypeOf([][Symbol.iterator]()));
		add(Object.getPrototypeOf(new Map()[Symbol.iterator]()));
		add(Object.getPrototypeOf(new Set()[Symbol.iterator]()));
		add(Object.getPrototypeOf(""[Symbol.iterator]()));
		add(Object.getPrototypeOf(/a/[Symbol.matchAll]("")));
		if (typeof Iterator === "function") {
			if (typeof Iterator.prototype.map === "function") add(Object.getPrototypeOf([].values().map((x) => x)));
			if (typeof Iterator.from === "function") add(Object.getPrototypeOf(Iterator.from({ next() {} })));
		}
		while (queue.length > 0) {
			const object = queue.pop();
			add(Object.getPrototypeOf(object));
			const descriptors = Object.getOwnPropertyDescriptors(object);
			for (const key of Reflect.ownKeys(descriptors)) {
				const descriptor = descriptors[key];
				if ("value" in descriptor) {
					add(descriptor.value);
					if (descriptor.writable && descriptor.configurable && (object === Object.prototype || overridable.has(key))) {
						allowOverride(object, key, descriptor.value, descriptor.enumerable);
					}
				} else { add(descriptor.get); add(descriptor.set); }
			}
			Object.freeze(object);
		}
	})();
	const stringify = JSON.stringify;
	const parse = JSON.parse;
	const promiseThen = Promise.prototype.then;
	const AsyncFunctionCtor = (async function () {}).constructor;
	const ErrorCtor = Error;
	const TypeErrorCtor = TypeError;
	const pending = new Map();
	// Host rejections stay alive only within this VM, at most MAX_CALLS entries.
	// Otherwise caught errors can be freed and their engine identities reused.
	let rejectedErrors;
	let timers;
	let nextTimerId = 1;
	let nextId = 1;
	let finished = false;
	let outputChars = 0;
	let imageChars = 0;
	let outputItems = 0;
	// Thrown by exit() to unwind the script after it already reported success.
	const EXIT = Object.freeze({});

	function done(ok, payload, writes) {
		if (finished) return;
		if (payload !== undefined && payload.length > ${MAX_VALUE_CHARS}) {
			ok = false;
			payload = '{"name":"RangeError","message":"Codemode return value exceeds its limit"}';
			writes = undefined;
		}
		finished = true;
		bridge("done", ok, payload, writes);
	}
	function limit(message) {
		done(false, stringify({ name: "RangeError", message }));
		throw EXIT;
	}
	function output(kind, data, mimeType) {
		if (finished) return;
		if (++outputItems > ${MAX_OUTPUT_ITEMS}) limit("Codemode output limit exceeded; emit fewer items");
		if (kind === "image") {
			imageChars += data.length + mimeType.length;
		} else {
			outputChars += data.length;
			if (outputChars > ${MAX_OUTPUT_CHARS}) limit("Codemode output limit exceeded; filter or summarize before text()");
		}
		if (outputChars + imageChars > ${MAX_BRIDGE_CHARS}) limit("Codemode image output limit exceeded. Use a smaller image or read the saved file. Do not rerun completed tools.");
		bridge("output", kind, data, mimeType);
	}

	function serialize(value) {
		return value === undefined ? undefined : stringify(value);
	}

	// QuickJS stacks list frames only. Prefix "Name: message" like V8 so the
	// text reads the same as a Node error, and drop this prelude's frames.
	function errorText(error) {
		const head = error.message ? error.name + ": " + error.message : error.name + "";
		const frames =
			typeof error.stack === "string"
				? error.stack.split("\\n").filter((line) => line.trim() && !line.includes("codemode-prelude.js"))
				: [];
		return [head, ...frames].join("\\n");
	}

	function format(value) {
		if (typeof value === "string") return value;
		if (value instanceof ErrorCtor) return errorText(value);
		try {
			const json = stringify(value);
			return json === undefined ? value + "" : json;
		} catch {
			return "[unserializable value]";
		}
	}

	function describeError(error) {
		try {
			if (error instanceof ErrorCtor) {
				return stringify({ name: String(error.name).slice(0, ${MAX_ERROR_CHARS}), message: format(error.message).slice(0, ${MAX_ERROR_CHARS}), stack: errorText(error).slice(0, ${MAX_ERROR_CHARS}) });
			}
			return stringify({ message: format(error).slice(0, ${MAX_ERROR_CHARS}) });
		} catch {
			return '{"message":"The script threw a value that cannot be described"}';
		}
	}
	function fail(error) {
		if (finished) return;
		bridge("uncaught", error);
		done(false, describeError(error));
	}

	function caller(kind, name, spread) {
		return (...args) =>
			new Promise((resolve, reject) => {
				if (finished) { reject(new ErrorCtor("Codemode execution ended")); return; }
				if (nextId > ${MAX_CALLS}) limit("Codemode call limit exceeded (${MAX_CALLS})");
				let json;
				try {
					json = serialize(spread ? args : args[0]);
					if (json !== undefined && json.length > ${MAX_ARGUMENT_CHARS}) limit("Codemode argument limit exceeded");
				} catch (error) {
					reject(error);
					return;
				}
				const id = nextId++;
				pending.set(id, { resolve, reject });
				bridge(kind, id, name, json);
			});
	}

	const pendingNames = pendingJson ? parse(pendingJson) : undefined;
	const tools = Object.create(null);
	const allTools = [];
	for (const { name, jsName, description } of parse(toolsJson)) {
		const fn = caller("call", name);
		// The host assigns collision-free identifiers (assignCodemodeIdentifiers). Never hide a tool:
		// a duplicate means a malformed catalog and fails the execution instead.
		if (jsName in tools) throw new ErrorCtor("Codemode tool catalog has a duplicate identifier: " + jsName);
		tools[jsName] = fn;
		allTools.push(Object.freeze({ name: jsName, toolName: name, description }));
		if (!(name in tools)) tools[name] = fn;
	}
	Object.freeze(tools);
	Object.freeze(allTools);

	const punctuation = /\\p{P}/gu;
	const comparable = (name) => name.toLowerCase().replace(punctuation, "");
	// Built on the first non-exact tool lookup and released with this script's VM.
	let toolSpellings;
	function resolveToolSpelling(key) {
		if (!key) return;
		if (!toolSpellings) {
			toolSpellings = new Map();
			for (const tool of allTools) {
				const canonical = comparable(tool.toolName);
				toolSpellings.set(canonical, toolSpellings.has(canonical) ? null : tools[tool.name]);
				if (tool.name !== tool.toolName) {
					// A generated identifier may be lossy or have a collision suffix. Reserve
					// that spelling so it cannot resolve to a different registered tool.
					const identifier = comparable(tool.name);
					if (identifier !== canonical) toolSpellings.set(identifier, null);
				}
			}
		}
		return toolSpellings.get(key);
	}
	function guard(target, label, names, hint) {
		return new Proxy(target, {
			get(object, property, receiver) {
				if (typeof property !== "string" || property in object || property in Object.prototype || property === "then" || property === "toJSON") {
					return Reflect.get(object, property, receiver);
				}
				const wanted = comparable(property);
				if (object === tools) {
					// A qualified late name must not fall through to an unrelated
					// active tool that only matches after stripping punctuation.
					if (pendingNames && typeof batchCaller === "function") {
						const lower = property.toLowerCase();
						for (const ns of pendingNames) {
							const prefix = ns.toLowerCase() + "__";
							if (lower.startsWith(prefix) && lower.length > prefix.length) return batchCaller.bind(undefined, property);
						}
					}
					const match = resolveToolSpelling(wanted);
					if (match) return match;
				}
				const exact = names.filter((name) => comparable(name) === wanted);
				const close = exact.length > 0 ? exact : names.filter((name) => wanted && (comparable(name).includes(wanted) || wanted.includes(comparable(name))));
				let message = label + "." + property + " does not exist.";
				if (close.length > 0) message += " Did you mean " + close.slice(0, 5).map((name) => label + "." + name).join(", ") + "?";
				else if (label !== "tools" && names.length <= 20) message += " Available: " + names.join(", ") + ".";
				if (hint) message += " " + hint;
				throw new TypeErrorCtor(message);
			},
		});
	}
	const toolsProxy = guard(
		tools,
		"tools",
		allTools.map((tool) => tool.name),
		"tool_search" in tools
			? "Check ALL_TOOLS first. Look up an inactive name once with tools.tool_search({query: '<exact tool name>', exact: true}); read describeTools([name]), then use callTool(name,args) in this script. If no match is returned, choose a current tool instead of repeating a historical name."
			: "Filter ALL_TOOLS for available names. If provided, use await describeTools([names]) for schemas.",
	);

	const namespaces = new Map();
	for (const { name, spread } of parse(globalsJson)) {
		const fn = caller("global", name, spread);
		const dot = name.indexOf(".");
		if (dot === -1) {
			Object.defineProperty(globalThis, name, { value: fn, enumerable: true });
			continue;
		}
		const namespace = name.slice(0, dot);
		if (!namespaces.has(namespace)) namespaces.set(namespace, Object.create(null));
		namespaces.get(namespace)[name.slice(dot + 1)] = fn;
	}
	for (const [namespace, members] of namespaces) {
		Object.freeze(members);
		const value = guard(members, namespace, Object.keys(members));
		Object.defineProperty(globalThis, namespace, { value, enumerable: true });
	}

	// Explicit independent work only. Each item uses the ordinary bridge and its
	// existing call accounting; no host loop bypasses tool policy or scheduling.
	const batchCaller = globalThis.callTool;
	const batchOptions = Object.freeze({ allowFailure: true });
	const batchReviewOptions = Object.freeze({ allowFailure: true, review: true });
	async function batchItem(item, index) {
		const tool = item.tool;
		const result = await batchCaller(tool, item.args, item.review ? batchReviewOptions : batchOptions);
		if (result.isError && result.failureHandled !== true) throw new ErrorCtor("Independent batch stopped on an unhandled tool failure");
		return { index, tool, result };
	}
	async function batch(items) {
		if (!Array.isArray(items)) throw new TypeErrorCtor("batch expects an array of independent {tool,args,review?} calls");
		if (typeof batchCaller !== "function") throw new ErrorCtor("batch requires an owner-provided callTool bridge");
		// Check descriptor shape before dispatch, never inspect command/script text.
		for (const item of items) {
			if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.tool !== "string" || !item.tool
				|| !item.args || typeof item.args !== "object" || Array.isArray(item.args)
				|| item.review !== undefined && typeof item.review !== "boolean") throw new TypeErrorCtor("batch entries require {tool:string,args:object,review?:boolean}");
		}
		const pending = [];
		for (let index = 0; index < items.length; index++) pending.push(batchItem(items[index], index));
		// Ordinary failures return handled results. Fatal rejections retain normal
		// fail-fast/cancellation semantics; never turn them into successful work.
		const results = await Promise.all(pending), failures = [];
		let completed = 0;
		for (const item of results) {
			if (!item.result.isError) { completed++; continue; }
			failures.push({ index: item.index, tool: item.tool, ref: item.result.ref,
				error: item.result.failureReason || "Tool failed; inspect its recorded result" });
		}
		return { summary: { completed, failed: failures.length, failures }, results };
	}

	// key -> JSON text. Sizes count key and JSON characters.
	const stored = new Map(Object.entries(parse(storeJson)));
	const writes = new Map();
	let storedChars = 0;
	for (const [key, json] of stored) storedChars += key.length + json.length;

	const STORE_HINT =
		"Inspect keys and sizes with text(storeInfo()). Delete unneeded keys in a cleanup-only script with store(key, undefined). " +
		"Uncaught script errors do not commit store writes. Do not rerun completed tools. " +
		"Keep only small IDs, paths or summaries; show tool results directly instead of storing their full content.";

	function checkKey(name, key) {
		if (typeof key !== "string") throw new TypeError(name + "() key must be a string");
		if (key.length > ${MAX_STORE_KEY_CHARS}) throw new RangeError("Codemode store key too long");
	}

	function store(key, value) {
		checkKey("store", key);
		if (!writes.has(key) && writes.size >= ${MAX_STORE_KEYS}) limit("Codemode store write count exceeded");
		if (!stored.has(key) && value !== undefined && stored.size >= ${MAX_STORE_KEYS}) limit("Codemode store key count exceeded");
		const previous = stored.has(key) ? key.length + stored.get(key).length : 0;
		if (value === undefined) {
			stored.delete(key);
			storedChars -= previous;
			writes.set(key, undefined);
			return;
		}
		let json;
		try {
			json = stringify(value);
		} catch (error) {
			throw new TypeError("store(" + stringify(key) + ") value is not JSON-serializable: " + format(error));
		}
		if (json === undefined) {
			throw new TypeError("store(" + stringify(key) + ") value is not JSON-serializable");
		}
		if (json.length > ${MAX_STORE_VALUE_CHARS}) {
			throw new RangeError(
				"store(" + stringify(key) + ") value has " + json.length + " characters of JSON, more than the limit of ${MAX_STORE_VALUE_CHARS}. " +
					STORE_HINT,
			);
		}
		const next = storedChars - previous + key.length + json.length;
		if (next > ${MAX_STORE_TOTAL_CHARS}) {
			throw new RangeError(
				"store is full: " + storedChars + "/${MAX_STORE_TOTAL_CHARS} characters used; this write would use " + next + ". " +
					STORE_HINT,
			);
		}
		stored.set(key, json);
		storedChars = next;
		writes.set(key, json);
	}

	function load(key) {
		checkKey("load", key);
		const json = stored.get(key);
		return json === undefined ? undefined : parse(json);
	}

	// Explicit inspection only. Reuse serialized lengths, never parse/copy values.
	function storeInfo(options = {}) {
		if (!options || typeof options !== "object" || Array.isArray(options)) throw new TypeError("storeInfo() expects an options object");
		const offset = options.offset ?? 0;
		const limit = options.limit ?? ${DEFAULT_STORE_INFO_LIMIT};
		if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("storeInfo() offset must be a non-negative safe integer");
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > ${MAX_STORE_KEYS}) throw new RangeError("storeInfo() limit must be 1..${MAX_STORE_KEYS}");
		const entries = [];
		let index = 0;
		for (const key of stored.keys()) {
			if (index < offset) { index++; continue; }
			if (entries.length >= limit) break;
			entries.push({ key, chars: key.length + stored.get(key).length });
			index++;
		}
		return {
			usedChars: storedChars, maxChars: ${MAX_STORE_TOTAL_CHARS}, maxValueChars: ${MAX_STORE_VALUE_CHARS},
			keyCount: stored.size, entries, nextOffset: index < stored.size ? index : null,
		};
	}

	function serializeWrites() {
		const entries = [];
		for (const [key, json] of writes) entries.push(json === undefined ? [key] : [key, json]);
		return stringify(entries);
	}

	Object.defineProperty(globalThis, "store", { value: store, enumerable: true });
	Object.defineProperty(globalThis, "load", { value: load, enumerable: true });
	Object.defineProperty(globalThis, "storeInfo", { value: storeInfo, enumerable: true });

	// Primitives become their string form, everything else JSON.
	function outputText(value) {
		if (typeof value === "string") return value;
		if (value === undefined || value === null || typeof value !== "object" && typeof value !== "function") {
			return typeof value === "symbol" ? "[symbol]" : value + "";
		}
		const json = stringify(value);
		return json === undefined ? "[unserializable value]" : json;
	}

	function text(value) {
		let rendered;
		try {
			rendered = outputText(value);
		} catch (error) {
			throw new TypeErrorCtor(error instanceof ErrorCtor ? error.message : format(error));
		}
		output("text", rendered);
	}

	function imageUrl(value) {
		if (typeof value === "string") return value;
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
		}
		if (value.image_url !== undefined) {
			if (typeof value.image_url !== "string") throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
			return value.image_url;
		}
		if (typeof value.type !== "string") throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
		if (value.type !== "image") {
			throw new TypeErrorCtor('image only accepts MCP image blocks, got "' + value.type + '"');
		}
		if (typeof value.data !== "string" || value.data === "") throw new TypeErrorCtor("image expected MCP image data");
		if (value.data.slice(0, 5).toLowerCase() === "data:") return value.data;
		return "data:;base64," + value.data;
	}

	// Base64 of the signatures of the formats providers accept inline (PNG, JPEG except
	// JPEG-LS, GIF, "RIFF....WEBP"). Signatures start at byte 0, so their encodings are prefixes.
	const IMAGE_SIGNATURES = [
		["image/png", /^iVBORw0KGg/],
		["image/jpeg", /^[/]9j[/](?!9)/],
		["image/gif", /^R0lGOD[dl]h/],
		["image/webp", /^UklG.{8}RUJQ/],
	];

	function image(value) {
		const url = imageUrl(value);
		if (url.length > ${MAX_BRIDGE_CHARS} + 256) limit("Codemode image output limit exceeded. Use a smaller image or read the saved file. Do not rerun completed tools.");
		if (url === "") throw new TypeErrorCtor(${JSON.stringify(IMAGE_HELPER_EXPECTS)});
		const colon = url.indexOf(":");
		const scheme = colon < 0 || colon > 5 ? "" : url.slice(0, colon).toLowerCase();
		if (scheme === "http" || scheme === "https") {
			throw new TypeErrorCtor("remote image URLs are not supported in tool outputs. Pass a base64 data URI instead");
		}
		const comma = url.indexOf(",");
		if (scheme !== "data" || comma === -1 || !/;base64(?:;|$)/i.test(url.slice(colon + 1, comma))) {
			throw new TypeErrorCtor("invalid image output. Pass a base64 data URI instead");
		}
		// Providers reject the whole request on a bad image, and a persisted image block would be
		// resent on every later turn. Line breaks from wrapped base64 are dropped. The declared type
		// is ignored in favor of the detected one, as providers also reject mismatches.
		const data = url.slice(comma + 1).replace(/\\s+/g, "");
		if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
			throw new TypeErrorCtor("invalid image output. The image data is not valid base64 (truncated or corrupted?)");
		}
		const head = data.slice(0, 16);
		const signature = IMAGE_SIGNATURES.find(([, pattern]) => pattern.test(head));
		if (!signature) {
			throw new TypeErrorCtor("invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image");
		}
		output("image", data, signature[0]);
	}

	function exit() {
		let writesJson;
		try {
			writesJson = serializeWrites();
		} catch (error) {
			fail(error);
			throw EXIT;
		}
		done(true, undefined, writesJson);
		throw EXIT;
	}

	const console = {};
	for (const level of ["log", "info", "warn", "error", "debug"]) {
		console[level] = (...args) => {
			if (finished) return;
			let line = "";
			for (let index = 0; index < args.length; index++) {
				const part = format(args[index]);
				if (line.length + part.length + 1 > ${MAX_OUTPUT_CHARS} - outputChars) limit("Codemode console output limit exceeded");
				line += (index === 0 ? "" : " ") + part;
			}
			output("text", line);
		};
	}
	Object.freeze(console);

	function setTimeout(callback, delay = 0, ...args) {
		if (finished) return 0;
		if (typeof callback !== "function") throw new TypeErrorCtor("setTimeout requires a function callback; string evaluation is not supported");
		if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0 || delay > ${MAX_TIMEOUT_MS}) throw new RangeError("setTimeout delay must be 0..${MAX_TIMEOUT_MS} ms");
		if (nextTimerId > ${MAX_TIMERS}) limit("Codemode timer limit exceeded (${MAX_TIMERS} per script)");
		const id = nextTimerId++;
		if (!timers) timers = new Map();
		timers.set(id, { callback, args });
		bridge("timer", id, delay);
		return id;
	}
	function clearTimeout(id) {
		if (timers && timers.delete(id)) bridge("clearTimer", id);
	}

	Object.defineProperty(globalThis, "tools", { value: toolsProxy, enumerable: true });
	Object.defineProperty(globalThis, "ALL_TOOLS", { value: allTools, enumerable: true });
	Object.defineProperty(globalThis, "batch", { value: batch, enumerable: true });
	Object.defineProperty(globalThis, "console", { value: console, enumerable: true });
	Object.defineProperty(globalThis, "text", { value: text, enumerable: true });
	Object.defineProperty(globalThis, "image", { value: image, enumerable: true });
	Object.defineProperty(globalThis, "exit", { value: exit, enumerable: true });
	Object.defineProperty(globalThis, "setTimeout", { value: setTimeout, enumerable: true });
	Object.defineProperty(globalThis, "clearTimeout", { value: clearTimeout, enumerable: true });

	return {
		compile(source) {
			return AsyncFunctionCtor(source);
		},
		fireTimer(id) {
			const entry = timers && timers.get(id);
			if (finished || !entry) return;
			timers.delete(id);
			try { Reflect.apply(entry.callback, undefined, entry.args); }
			catch (error) { fail(error); }
		},
		settle(id, ok, payload) {
			const entry = pending.get(id);
			if (!entry) return;
			pending.delete(id);
			if (!ok) {
				const error = new ErrorCtor(payload);
				(rejectedErrors ??= new Map()).set(id, error);
				bridge("rejection", id, error);
				entry.reject(error);
				return;
			}
			let value;
			try {
				value = payload === undefined ? undefined : parse(payload);
			} catch (error) {
				entry.reject(error);
				return;
			}
			entry.resolve(value);
		},
		run(fn) {
			let promise;
			try {
				promise = fn.call(globalThis, toolsProxy, console);
			} catch (error) {
				fail(error);
				return;
			}
			promiseThen.call(
				promise,
				(value) => {
					let json;
					try {
						json = serialize(value);
					} catch (error) {
						fail(error);
						return;
					}
					done(true, json, serializeWrites());
				},
				(error) => {
					fail(error);
				},
			);
		},
		stalled() {
			if (finished || pending.size > 0 || (timers && timers.size > 0)) return false;
			done(
				false,
				stringify({
					name: "Error",
					message:
						"The script is waiting on a promise that can never settle: no tool call or timer is pending. Use await new Promise(resolve => setTimeout(resolve, ms)) for a bounded delay.",
				}),
			);
			return true;
		},
	};
})`;
