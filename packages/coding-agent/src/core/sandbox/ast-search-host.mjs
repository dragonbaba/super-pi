import { createRequire } from "node:module";
import { matchSource } from "./ast-search.mjs";
import { readStableFile } from "./mxc-file-worker.mjs";
import { FILE_LIMIT } from "./mxc-file-limits.mjs";

const [file, pattern] = process.argv.slice(2);
try {
	const bytes = readStableFile(file, FILE_LIMIT);
	const binding = createRequire(import.meta.url)("@ast-grep/napi");
	process.stdout.write(matchSource(binding, file, bytes, pattern));
} catch (error) {
	process.stderr.write(String(error.message).slice(0, 1024));
	process.exitCode = 1;
}
