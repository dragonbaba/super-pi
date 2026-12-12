import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { bundledExtensionSources } from "./bundled-extension-sources.ts";
import { transformDigest, transformDirectory, transformFile } from "../packages/coding-agent/dist/core/extensions/bundled-transforms.js";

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
	const { code, error } = transform({ filename, source, ts: true, async: true, jsx: false, interopDefault: true, babel: {} });
	if (error) throw error;
	writeFileSync(transformFile(filename), JSON.stringify([transformDigest(filename, source, code), code]));
	count++;
}
console.log(`Precompiled ${count} bundled extension modules`);
