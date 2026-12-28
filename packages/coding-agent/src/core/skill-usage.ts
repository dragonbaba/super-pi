import { resolve } from "node:path";
import { extractFrontmatter } from "../utils/frontmatter.ts";
import { SKILL_BLOCK_PATTERN } from "./agent-session-regex.ts";
import type { CodemodeChildDisplay } from "./codemode-display.ts";
import type { SessionEntry } from "./session-manager.ts";
import type { Skill } from "./skills.ts";
import { resolveToCwd } from "./tools/path-utils.ts";

// A limited read can end exactly at the closing fence, followed by a tool
// continuation notice. Only count visible text following a complete header.
const READ_NOTICE = /^\[(?:\d+ more lines in file\.|Showing lines |Read through line |Line \d+ is partial|Binary NUL detected)/u;

function hasBodyPreview(text: string): boolean {
	if (text.startsWith("[Showing lines ") || text.startsWith("[Read through line ") || text.startsWith("[Line ")) {
		const end = text.indexOf("\n");
		if (end >= 0) text = text.slice(end + 1);
	}
	const { yamlString, body } = extractFrontmatter(text);
	return yamlString !== null && body.length > 0 && !READ_NOTICE.test(body);
}

function pathKey(path: string): string {
	return process.platform === "win32" ? path.toLowerCase() : path;
}

function matchesSkill(paths: ReadonlyMap<string, string>, input: unknown, cwd: string): boolean {
	if (typeof input !== "string" || !input || input.endsWith("…")) return false;
	try {
		return paths.has(pathKey(resolveToCwd(input, cwd)));
	} catch {
		return false;
	}
}

// Compute on /session only. Counts describe existing records on this branch,
// never authorization, proof of a complete read, or whether instructions were followed.
export function collectSkillUsage(branch: readonly SessionEntry[], skills: readonly Skill[], cwd: string) {
	const usage = { expandedBlocks: 0, readCalls: 0, bodyPreviews: 0 };
	if (!skills.length) return usage;
	const paths = new Map<string, string>();
	for (const skill of skills) paths.set(pathKey(resolve(cwd, skill.filePath)), skill.name);
	const pendingReads = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") {
			const first = typeof message.content === "string" ? message.content : message.content[0];
			const text = typeof first === "string" ? first : first?.type === "text" ? first.text : undefined;
			const block = text?.startsWith("<skill ") ? SKILL_BLOCK_PATTERN.exec(text) : null;
			if (block && paths.get(pathKey(resolve(cwd, block[2]))) === block[1]) usage.expandedBlocks++;
		} else if (message.role === "assistant") {
			pendingReads.clear();
			for (const block of message.content) {
				if (block.type === "toolCall" && block.name === "read" && matchesSkill(paths, block.arguments?.path, cwd)) {
					pendingReads.add(block.id);
				}
			}
		} else if (message.role === "toolResult" && message.toolName === "read") {
			if (!pendingReads.delete(message.toolCallId) || message.isError) continue;
			usage.readCalls++;
			const first = message.content[0];
			if (first?.type === "text" && hasBodyPreview(first.text)) usage.bodyPreviews++;
		} else if (message.role === "toolResult" && message.toolName === "codemode") {
			const calls = (message.details as { codemode?: { calls?: CodemodeChildDisplay[] } } | undefined)?.codemode?.calls;
			if (!Array.isArray(calls)) continue;
			for (const call of calls) {
				if (call?.toolName !== "read" || call.isError !== false || call.systemFailure || call.executed !== true ||
					!matchesSkill(paths, call.inputSummary, cwd)) continue;
				usage.readCalls++;
				if (typeof call.preview === "string" && hasBodyPreview(call.preview)) usage.bodyPreviews++;
			}
		}
	}
	return usage;
}
