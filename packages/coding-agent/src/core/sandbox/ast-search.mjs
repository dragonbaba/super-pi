import { isUtf8 } from "node:buffer";
import { createRequire } from "node:module";
import { extname } from "node:path";
import { SEARCH_ROWS, TEXT_LIMIT } from "./mxc-file-limits.mjs";

const languages = new Map([
	[".ts", "TypeScript"], [".cts", "TypeScript"], [".mts", "TypeScript"], [".tsx", "Tsx"],
	[".js", "JavaScript"], [".cjs", "JavaScript"], [".mjs", "JavaScript"], [".jsx", "JavaScript"],
	[".html", "Html"], [".css", "Css"],
]);

const loadBinding = createRequire(import.meta.url);
const captureNames = /([$]{1,3})([A-Z][A-Z0-9_]*)/g;

export function matchSandboxSource(file, bytes, pattern) {
	return matchSource(loadBinding("./ast-parser.node"), file, bytes, pattern);
}

// Keep native match arrays local to small subtrees. A broad query can stop at
// the display boundary without boxing every match in a multi-megabyte file.
function* matchingNodes(root, query) {
	let node = root;
	while (node) {
		const range = node.range();
		if (range.end.index - range.start.index <= TEXT_LIMIT) {
			yield* node.findAll(query);
		} else {
			if (node.matches(query)) yield node.find(query);
			const first = node.child(0);
			if (first) {
				node = first;
				continue;
			}
		}
		let next;
		while (node && !(next = node.next())) node = node.parent();
		node = next;
	}
}

export function matchSource(binding, file, bytes, pattern) {
	const language = languages.get(extname(file).toLowerCase());
	if (!language) throw new Error("Supported sources: JavaScript, TypeScript, JSX/TSX, HTML and CSS");
	if (!isUtf8(bytes) || bytes.includes(0)) throw new Error("Expected UTF-8 source text");
	if (typeof pattern !== "string" || !pattern.trim()) throw new Error("Expected a nonempty AST pattern");
	const tree = binding.parse(language, bytes.toString("utf8")).root();
	const query = { rule: { pattern } };
	const variables = new Map();
	for (const token of pattern.matchAll(captureNames)) variables.set(token[2], token[1].length === 3);
	const partialSource = tree.find({ rule: { kind: "ERROR" } }) !== null;
	const header = ` in ${file}. Lines are 1-based, inclusive.`;
	const notice = partialSource ? " Source has syntax errors; results may be incomplete." : "";
	const lines = [];
	let length = header.length + notice.length + 80;
	let truncated = false;
	let returned = 0;
	for (const match of matchingNodes(tree, query)) {
		if (returned === SEARCH_ROWS) {
			truncated = true;
			break;
		}
		const range = match.range();
		let line = `${range.start.line + 1}-${range.end.line + (range.end.column > 0 ? 1 : 0)}`;
		for (const [name, sequence] of variables) {
			if (sequence && range.end.index - range.start.index > TEXT_LIMIT) {
				line += ` ${name}=(sequence range omitted for large match)`;
			} else {
				const nodes = sequence ? match.getMultipleMatches(name) : undefined;
				const first = nodes ? nodes[0] : match.getMatch(name);
				if (!first) continue;
				const firstRange = first.range();
				const end = nodes?.length > 1 ? nodes[nodes.length - 1].range().end : firstRange.end;
				line += ` ${name}=[${firstRange.start.line + 1}:${firstRange.start.column + 1},${end.line + 1}:${end.column + 1})`;
			}
			if (length + line.length + 1 > TEXT_LIMIT) break;
		}
		if (length + line.length + 1 > TEXT_LIMIT) { truncated = true; break; }
		lines.push(line);
		length += line.length + 1;
		returned++;
	}
	const count = truncated ? `Showing ${returned} matches; more omitted` : `${returned} match(es)`;
	return count + header + notice + (lines.length ? "\n" + lines.join("\n") : "");
}
