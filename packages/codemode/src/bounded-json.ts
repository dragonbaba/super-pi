import { MAX_BRIDGE_CHARS } from "./limits.ts";
import { isStringObject } from "node:util/types";

const isRawJSON = (JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean }).isRawJSON;
const ENCODED_JSON = Symbol.for("super-pi.codemode.encoded-json.v1");

const IMAGE_REPLY = Symbol.for("super-pi.codemode.encoded-image.v1");
// A complete raw shell capture may contain one Base64 image followed by a newline.
// Do not give arbitrary JSON selections, pages or mixed terminal output the image budget.
const IMAGE_CAPTURE = /^(?:data:image\/(?:png|jpeg|gif|webp);base64,)?(?:iVBORw0KGg|[/]9j[/](?!9)|R0lGOD[dl]h|UklG[A-Za-z0-9+/]{8}RUJQ)[A-Za-z0-9+/]*={0,2}[\r\n]*$/;

export function isEncodedImageReply(value: unknown): boolean {
	return !!value && typeof value === "object" && (value as Record<symbol, unknown>)[IMAGE_REPLY] === true;
}

/** Host-only envelope; the worker receives its JSON payload, never this marker. */
export function encodedJsonPayload(value: unknown): string | undefined {
	return value && typeof value === "object" ? (value as Record<symbol, string>)[ENCODED_JSON] : undefined;
}

/** Per-owner synchronous serializer. Bounds traversal and leaves before native encoding. */
export class BoundedJson {
	private remaining = 0;
	private visits = 0;
	private root = true;
	private active = false;
	private readonly count: (this: unknown, key: string, value: unknown) => unknown;
	constructor() {
		const owner = this;
		// One callback per serializer lifetime. JSON supplies the actual containing
		// object as `this`, so array indexes are never mistaken for encoded keys.
		this.count = function (key, value) { return owner.countValue(this, key, value); };
	}
	encode(value: unknown, limit: number): object {
		return Object.freeze({ [ENCODED_JSON]: this.stringify(value, limit) ?? "null" });
	}
	encodeCapturedImage(data: string): object | undefined {
		if (data.length > MAX_BRIDGE_CHARS || !IMAGE_CAPTURE.test(data)) return;
		try {
			const payload = this.stringify({ data, complete: true, nextOffset: null }, MAX_BRIDGE_CHARS);
			return Object.freeze({ [ENCODED_JSON]: payload, [IMAGE_REPLY]: true });
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			return;
		}
	}
	private countValue(holder: unknown, key: string, value: unknown): unknown {
		if (--this.visits < 0) throw new RangeError("Codemode JSON traversal exceeds its limit");
		const array = Array.isArray(holder);
		const omitted = value === undefined || typeof value === "function" || typeof value === "symbol";
		// Each non-root member includes a comma. Ignoring container delimiters
		// leaves at least one spare character per container, including the first member.
		let chars = this.root || (omitted && !array) ? 0 : array ? 1 : key.length + 4;
		this.root = false;
		switch (typeof value) {
			case "string": chars += value.length + 2; break;
			case "number": chars += 1; break;
			case "boolean": chars += value ? 4 : 5; break;
			case "object":
				if (value === null) chars += 4;
				else if (isStringObject(value)) {
					// Match native wrapper coercion once, including Symbol.toPrimitive.
					// The primitive is returned to JSON so a custom conversion is not repeated.
					const text = `${value}`;
					chars += text.length + 2; value = text;
				} else if (isRawJSON?.(value)) chars += (value as { rawJSON: string }).rawJSON.length;
				break;
			default: if (array && omitted) chars += 4; break;
		}
		this.remaining -= chars;
		if (this.remaining < 0) throw new RangeError("Codemode JSON value exceeds its limit");
		return value;
	}
	stringify(value: unknown, limit: number): string | undefined {
		if (this.active) throw new Error("Codemode JSON serializer cannot be reentered");
		if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid Codemode JSON limit");
		this.active = true;
		this.remaining = limit;
		this.visits = Math.max(1024, limit + 1);
		this.root = true;
		try {
			// A genuine lower bound; escaping and numeric formatting are checked
			// exactly after encoding. The separate visit bound also covers omitted values.
			const json = JSON.stringify(value, this.count);
			if (json !== undefined && json.length > limit) throw new RangeError("Codemode JSON value exceeds its limit");
			return json;
		} finally {
			this.remaining = 0;
			this.visits = 0;
			this.active = false;
		}
	}
}
