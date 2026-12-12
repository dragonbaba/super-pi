import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Jiti, TransformOptions } from "jiti";

export const transformDirectory = new URL("./bundled-transforms/", import.meta.url);
const root = fileURLToPath(new URL("../../../../../", import.meta.url)).replaceAll("\\", "/");

export function transformFile(filename: string): URL {
	const key = createHash("sha256").update(filename).digest("hex");
	return new URL(key + ".json", transformDirectory);
}

// The transform can embed an absolute import.meta.url. Never reuse it after a checkout moves.
export function transformDigest(filename: string, source: string, code: string): string {
	const { version } = createRequire(import.meta.url)("jiti/package.json");
	return createHash("sha256").update(version).update("\0").update(filename).update("\0")
		.update(String(source.length)).update("\0").update(source).update(code).digest("hex");
}

function readTransform(options: TransformOptions): string | undefined {
	const { filename, source } = options;
	if (!filename || !filename.endsWith(".ts") ||
		!(filename.startsWith(root + "packages/") || filename.startsWith(root + ".sp/extensions/")) ||
		!options.ts || !options.async || !options.interopDefault || options.jsx || options.retainLines ||
		(options.babel && Object.keys(options.babel).length)) return;
	try {
		const [digest, code] = JSON.parse(readFileSync(transformFile(filename), "utf8"));
		if (typeof code === "string" && digest === transformDigest(filename, source, code)) return code;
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
