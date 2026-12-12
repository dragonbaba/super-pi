import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));

function json(path: string) {
  return JSON.parse(readFileSync(path, "utf8"));
}

// Follow the same source-only packages and relative imports checked by the import regression.
export function bundledExtensionSources() {
  const sourcePackages = new Map<string, string>();
  for (const name of readdirSync(join(root, "packages"))) {
    const manifestPath = join(root, "packages", name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = json(manifestPath);
    if (typeof manifest.main === "string" && manifest.main.endsWith(".ts")) sourcePackages.set(manifest.name, resolve(root, "packages", name, manifest.main));
  }
  const pending: string[] = [];
  for (const packagePath of json(join(root, ".sp/config/settings.json")).packages) {
    const packageRoot = resolve(root, ".sp/config", packagePath);
    for (const entry of json(join(packageRoot, "package.json")).pi?.extensions ?? []) if (entry.endsWith(".ts")) pending.push(resolve(packageRoot, entry));
  }
  for (const name of readdirSync(join(root, ".sp/extensions"))) if (name.endsWith(".ts")) pending.push(join(root, ".sp/extensions", name));
  const visited = new Set<string>();
  const mismatched: string[] = [];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    const real = realpathSync(file);
    if (!real.startsWith(join(root, "packages") + sep) && !real.startsWith(join(root, ".sp/extensions") + sep)) continue;
    visited.add(file);
    for (const { fileName: specifier } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      if (!specifier.startsWith(".")) {
        const source = sourcePackages.get(specifier);
        if (source) pending.push(source);
        continue;
      }
      const target = resolve(file, "..", specifier);
      if (existsSync(target)) {
        if (target.endsWith(".ts")) pending.push(target);
      } else if (specifier.endsWith(".js") && existsSync(`${target.slice(0, -3)}.ts`)) {
        mismatched.push(`${file.slice(root.length)} imports "${specifier}"`);
        pending.push(`${target.slice(0, -3)}.ts`);
      }
    }
  }
  return { visited, mismatched };
}
