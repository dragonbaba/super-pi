import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { consumeToolPathBinding } from "../files/tool-path-authorization.ts";
import { FILE_PROTOCOL_LIMIT } from "../sandbox/mxc-file-limits.mjs";
import { resolveReadPathAsync } from "./path-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const run = promisify(execFile);
const worker = fileURLToPath(new URL("../sandbox/ast-search-host.mjs", import.meta.url));
export const astSearchParameters = Type.Object({
	path: Type.String({ minLength: 1, description: "One JS, TS, JSX, TSX, HTML or CSS source file" }),
	pattern: Type.String({ minLength: 1, description: "An ast-grep syntax pattern in the file's language" }),
});
export const astSearchDescription = "Find code shapes in one UTF-8 source file (up to 2 MiB). Return inclusive 1-based match lines and half-open capture ranges. Example: db.get($KEY) captures one argument, db.get($$$ARGS) captures any number. Large matches report omitted sequence ranges. Use find for paths, grep for text, lsp_navigate for symbol identity. Read-only.";

export function createAstSearchToolDefinition(cwd: string): ToolDefinition<typeof astSearchParameters> {
	return {
		name: "ast_search", label: "AST search", description: astSearchDescription, parameters: astSearchParameters,
		promptSnippet: "Match syntax in one source file and return line ranges and captures",
		async execute(id, args, signal) {
			const grant = consumeToolPathBinding(args, "ast_search", id);
			const file = grant?.canonical ?? await resolveReadPathAsync(args.path, cwd, signal);
			const { stdout } = await run(process.execPath, [worker, file, args.pattern], {
				signal, windowsHide: true, maxBuffer: FILE_PROTOCOL_LIMIT, encoding: "utf8",
			});
			grant?.assertCurrent();
			return { content: [{ type: "text", text: stdout }], details: {} };
		},
	};
}

export function createAstSearchTool(cwd: string) {
	return wrapToolDefinition(createAstSearchToolDefinition(cwd));
}
