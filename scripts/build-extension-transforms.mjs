import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, parse, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledExtensionSources } from "./bundled-extension-sources.ts";
import { portableTransform, transformDigest, transformDirectory, transformFile } from "../packages/coding-agent/dist/core/extensions/bundled-transforms.js";

// Use the agent's transformer without importing or running extension code.
const agent = new URL("../packages/coding-agent/package.json", import.meta.url);
const { createJiti } = createRequire(agent)("jiti");
const { transform } = createJiti(agent.href, { fsCache: false }).options;
// An imported helper may itself have resolved through a linked dist directory.
const directory = fileURLToPath(new URL("dist/core/extensions/bundled-transforms", agent));
if (relative(directory, fileURLToPath(transformDirectory)) !== "") throw Error("Unexpected transform output path");
mkdirSync(directory, { recursive: true });
if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync(directory)) !== "") {
	throw Error("Expected the bundled transform directory inside the build tree");
}
const generated = new Set();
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
	if (template === undefined) continue;
	const target = fileURLToPath(transformFile(filename));
	const existing = lstatSync(target, { throwIfNoEntry: false });
	if (existing && (!existing.isFile() || existing.nlink !== 1)) throw Error("Expected a regular bundled transform file");
	writeFileSync(target, JSON.stringify([transformDigest(filename, source, template), template]));
	generated.add(basename(target));
}

// Retire only recognized outputs after the full graph succeeds. Older builds used [] for nonportable modules.
const generatedName = /^[0-9a-f]{64}\.json$/;
const digest = /^[0-9a-f]{64}$/;

function isGeneratedRecord(contents) {
	let record;
	try { record = JSON.parse(contents); } catch { return false; }
	if (!Array.isArray(record)) return false;
	return record.length === 0 || (record.length === 2 && typeof record[0] === "string" &&
		digest.test(record[0]) && typeof record[1] === "string");
}

let retired = 0;
for (const entry of readdirSync(directory, { withFileTypes: true })) {
	if (!entry.isFile() || generated.has(entry.name) || !generatedName.test(entry.name)) continue;
	const file = join(directory, entry.name);
	if (!isGeneratedRecord(readFileSync(file, "utf8"))) continue;
	unlinkSync(file);
	retired++;
}
console.log(`Precompiled ${generated.size} bundled extension modules, retired ${retired} stale transforms`);
