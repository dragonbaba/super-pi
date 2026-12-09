import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readModelDataProviderIds } from "./model-data.ts";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const generatedDir = process.argv[2];
if (!generatedDir) throw new Error("Expected the output directory of generate-models.ts --json-only");

const shippedDir = join(packageRoot, "src/providers/data");
const table = ["| Provider | Bundled | Generated | Added IDs | Removed IDs |", "| --- | ---: | ---: | --- | --- |"];
const affected: string[] = [];

function cells(ids: string[]): string {
	const shown = ids.slice(0, 10).map((id) => `\`${id.replaceAll("|", "&#124;").replaceAll("`", "&#96;")}\``).join(", ");
	return shown + (ids.length > 10 ? ` and ${ids.length - 10} more` : "");
}

for (const provider of readModelDataProviderIds(packageRoot)) {
	const bundled = JSON.parse(readFileSync(join(shippedDir, `${provider}.json`), "utf8")) as Record<string, Record<string, unknown>>;
	const published = JSON.parse(readFileSync(join(generatedDir, "providers", `${provider}.json`), "utf8")) as Record<string, unknown>;
	const before = new Set(Object.values(bundled).flatMap(Object.keys));
	const after = new Set(Object.keys(published));
	if (after.size === 0) throw new Error(`Generated catalog for ${provider} is empty`);
	const added = [...after].filter((id) => !before.has(id)).sort();
	const removed = [...before].filter((id) => !after.has(id)).sort();
	if (added.length === 0 && removed.length === 0) continue;
	affected.push(provider);
	table.push(`| ${provider} | ${before.size} | ${after.size} | ${cells(added)} | ${cells(removed)} |`);
}

console.log("# Model catalog freshness\n");
if (affected.length === 0) {
	console.log("All bundled provider model IDs match the generated catalog.");
} else {
	console.log("These providers differ from live generator inputs. Review the candidate catalogs before publishing changes.\n");
	console.log(table.join("\n"));
	process.exitCode = 1;
}
