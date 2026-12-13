import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Jiti, TransformOptions } from "jiti";

export const transformDirectory = new URL("./bundled-transforms/", import.meta.url);
const root = fileURLToPath(new URL("../../../../../", import.meta.url)).replaceAll("\\", "/");
// Only the Windows drive letter is interchangeable. Preserve module path case and the caller's URL.
const driveRoot = process.platform === "win32" && /^[A-Za-z]:\//.test(root)
	? (root[0] === root[0].toUpperCase() ? root[0].toLowerCase() : root[0].toUpperCase()) + root.slice(1)
	: undefined;
const URL_SLOT = "\0super-pi:module-url\0";

function isBundledModule(filename: string): boolean {
	return (filename.startsWith(root) || (driveRoot !== undefined && filename.startsWith(driveRoot))) &&
		(filename.startsWith("packages/", root.length) || filename.startsWith(".sp/extensions/", root.length)) &&
		!filename.includes("/../") && !filename.includes("\\");
}

function moduleKey(filename: string): string {
	if (!isBundledModule(filename)) throw Error("Outside bundled module root");
	return filename.slice(root.length);
}

export function transformFile(filename: string): URL {
	const key = createHash("sha256").update(moduleKey(filename)).digest("hex");
	return new URL(key + ".json", transformDirectory);
}

// Hash the checked template before substituting the runtime URL.
export function transformDigest(filename: string, source: string, code: string): string {
	const { version } = createRequire(import.meta.url)("jiti/package.json");
	return createHash("sha256").update(version).update("\0").update(moduleKey(filename)).update("\0")
		.update(String(source.length)).update("\0").update(source).update(code).digest("hex");
}

function instantiate(code: string, filename: string): string {
	if (!code.includes(URL_SLOT)) return code;
	const url = JSON.stringify(pathToFileURL(filename).href);
	// A directory name may contain replacement patterns such as $&.
	return code.replaceAll(URL_SLOT, () => url);
}

/** Build only. Accept URL substitutions only if they reproduce both independent transforms exactly. */
export function portableTransform(filename: string, code: string, other: string, alternate: string): string | undefined {
	if (code.includes(URL_SLOT) || alternate.includes(URL_SLOT)) return;
	if (code === alternate) return code;
	const template = alternate.replaceAll(JSON.stringify(pathToFileURL(other).href), URL_SLOT);
	if (instantiate(template, filename) === code && instantiate(template, other) === alternate) return template;
	return;
}

function readTransform(options: TransformOptions): string | undefined {
	const { filename, source } = options;
	if (!filename || !filename.endsWith(".ts") ||
		!isBundledModule(filename) ||
		!options.ts || !options.async || !options.interopDefault || options.jsx || options.retainLines ||
		(options.babel && Object.keys(options.babel).length)) return;
	try {
		const [digest, code] = JSON.parse(readFileSync(transformFile(filename), "utf8"));
		if (typeof code === "string" && digest === transformDigest(filename, source, code)) return instantiate(code, filename);
	} catch {
		// Missing or interrupted builds keep jiti's normal source transformation.
	}
	return;
}

// Only consulted after jiti's own filesystem cache misses. Keep its resolver, module
// identity, reload semantics and evaluation path intact, including for nested imports.
export function useBundledTransforms(jiti: Jiti): void {
	const { transform, fsCache, rebuildFsCache, sourceMaps } = jiti.options;
	if (!transform || !fsCache || rebuildFsCache || sourceMaps) return;
	jiti.options.transform = (options) => {
		const code = readTransform(options);
		return code === undefined ? transform(options) : { code };
	};
}
