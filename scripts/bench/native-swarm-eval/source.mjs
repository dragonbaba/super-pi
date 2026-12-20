// Preloaded in the disposable scoring copy. Never resolve a workspace package to today's dist.
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const aliases = Object.entries(JSON.parse(readFileSync("tsconfig.json", "utf8")).compilerOptions.paths)
	.filter(([key]) => key.startsWith("@super-pi/")).sort(([a], [b]) => b.length - a.length);
registerHooks({
	resolve(specifier, context, next) {
		if (!specifier.startsWith("@super-pi/")) return next(specifier, context);
		for (const [key, paths] of aliases) {
			const wildcard = key.endsWith("*");
			if (wildcard ? !specifier.startsWith(key.slice(0, -1)) : specifier !== key) continue;
			for (const path of paths) {
				const file = resolve(path.replace("*", specifier.slice(key.length - 1)));
				if (existsSync(file)) return next(pathToFileURL(file).href, context);
			}
		}
		throw Error("Unmapped historical workspace import " + specifier);
	},
});
