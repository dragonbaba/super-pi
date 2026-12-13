import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, parse } from "node:path";
import { bundledExtensionSources } from "./bundled-extension-sources.ts";
import { portableTransform, transformDigest, transformDirectory, transformFile } from "../packages/coding-agent/dist/core/extensions/bundled-transforms.js";

// Use the agent's transformer without importing or running extension code.
const agent = new URL("../packages/coding-agent/package.json", import.meta.url);
const { createJiti } = createRequire(agent)("jiti");
const { transform } = createJiti(agent.href, { fsCache: false }).options;
mkdirSync(transformDirectory, { recursive: true });
let count = 0;
for (const file of bundledExtensionSources().visited) {
	if (file.endsWith(".d.ts")) continue;
	const filename = file.replaceAll("\\", "/");
	const source = readFileSync(file, "utf8");
	const options = { filename, source, ts: true, async: true, jsx: false, interopDefault: true, babel: {} };
	const { code, error } = transform(options);
	if (error) throw error;
	// Compile a second time without reading or writing this synthetic filename.
	const other = join(parse(filename).root, "super-pi relocation probe", "alternate.ts").replaceAll("\\", "/");
	const alternate = transform({ ...options, filename: other, babel: {} });
	const template = alternate.error ? undefined : portableTransform(filename, code, other, alternate.code);
	if (template === undefined) {
		// Invalidate any older template for this exact module on incremental builds.
		writeFileSync(transformFile(filename), "[]");
		continue;
	}
	writeFileSync(transformFile(filename), JSON.stringify([transformDigest(filename, source, template), template]));
	count++;
}
console.log(`Precompiled ${count} bundled extension modules`);
