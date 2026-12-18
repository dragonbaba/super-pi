import { constants, lstatSync } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readPathSpellings, type ReadPathMatch } from "@super-pi/agent-core/path-spellings";
import { normalizePath, resolvePath } from "../../utils/paths.ts";

// SDK mutation definitions and their AgentTool adapters share one construction-time
// resolver. Native SessionFiles definitions have their own literal path contract.
const mutationPath = Symbol("mutationPath");
type MutationPath = (path: string) => string;
type PathOwner = { [mutationPath]?: MutationPath };

export function mutationPathOf(tool?: object): MutationPath | undefined {
	return (tool as PathOwner | undefined)?.[mutationPath];
}

export function attachMutationPath<T extends object>(tool: T, resolver?: MutationPath): T {
	if (resolver) (tool as PathOwner)[mutationPath] = resolver;
	return tool;
}

export async function pathExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

export function expandPath(filePath: string): string {
	return normalizePath(filePath);
}

/**
 * Resolve a path relative to the given cwd.
 * Handles ~ expansion and absolute paths.
 */
export function resolveToCwd(filePath: string, cwd: string): string {
	return resolvePath(filePath, cwd);
}

// Resolve the common single spelling directly. Otherwise place alternatives only as needed.
function readCandidates(filePath: string, cwd: string): string | string[] {
	const paths = readPathSpellings(filePath.startsWith("file://") ? normalizePath(filePath) : filePath);
	return typeof paths === "string" ? resolveToCwd(paths, cwd) : paths;
}

// Earlier slots now hold absolute paths. Deduplicate after placement (e.g. "directory/..").
function nextPath(paths: string[], index: number, cwd: string): string | undefined {
	const path = resolveToCwd(paths[index], cwd);
	paths[index] = path;
	return paths.indexOf(path) === index ? path : undefined;
}

function isAbsent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

export function checkPathSignal(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Operation aborted");
}

/** A worktree .git file is also a boundary. Inside Git, leave nested-repository
 * ignore semantics to rg/fd instead of forcing parent rules across them. */
export async function insideGitRepo(directory: string, signal?: AbortSignal): Promise<boolean> {
	checkPathSignal(signal);
	for (let current = directory; ; ) {
		const found = await pathExists(join(current, ".git"));
		checkPathSignal(signal);
		if (found) return true;
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

/** CLI attachment arguments have already consumed exactly one leading @. */
export function resolveReadPath(filePath: string, cwd: string): string {
	const paths = readCandidates(filePath, cwd);
	if (typeof paths === "string") return paths;
	for (let i = 0; i < paths.length; i++) {
		const path = nextPath(paths, i, cwd);
		if (path === undefined) continue;
		try {
			lstatSync(path);
			return path;
		} catch (error) {
			// Only absence allows a different spelling. Let the caller report other failures.
			if (!isAbsent(error)) return path;
		}
	}
	return paths[0];
}

/** The host must not try another spelling on denial, offline storage or a dangling link. */
export function resolveReadPathAsync(filePath: string, cwd: string, signal?: AbortSignal): Promise<string>;
export function resolveReadPathAsync(filePath: string, cwd: string, signal: AbortSignal | undefined, report: true): Promise<string | ReadPathMatch>;
export async function resolveReadPathAsync(filePath: string, cwd: string, signal?: AbortSignal, report = false): Promise<string | ReadPathMatch> {
	checkPathSignal(signal);
	const paths = readCandidates(filePath, cwd);
	if (typeof paths === "string") return paths;
	for (let i = 0; i < paths.length; i++) {
		const spelling = paths[i];
		const path = nextPath(paths, i, cwd);
		if (path === undefined) continue;
		try {
			await lstat(path);
		} catch (error) {
			checkPathSignal(signal);
			if (isAbsent(error)) continue;
			throw error;
		}
		checkPathSignal(signal);
		return report && i > 0 ? { path, spelling: editSpelling(spelling, path) } : path;
	}
	return paths[0];
}

// Native mutations do not expand ~, file URLs or Windows shell drive prefixes.
function editSpelling(candidate: string, absolute: string): string {
	return candidate.startsWith("~") || candidate.startsWith("/") ? absolute : candidate;
}

/** Preserve the backend receiver and reuse its answer. A bound path permits exactly one probe. */
export async function probeToolPath<T extends object, R extends void | boolean>(
	filePath: string, cwd: string, signal: AbortSignal | undefined, bound: string | undefined,
	ops: T, probe: (this: T, path: string) => R | Promise<R>, kind: "access" | "exists" | "isDirectory",
): Promise<{ path: string; answer: R; spelling?: string }> {
	checkPathSignal(signal);
	const paths = bound ?? readCandidates(filePath, cwd);
	const single = typeof paths === "string";
	let firstError: unknown;
	for (let i = 0; i < (single ? 1 : paths.length); i++) {
		const spelling = single ? paths : paths[i];
		const path = single ? paths : nextPath(paths, i, cwd);
		if (path === undefined) continue;
		let answer: R;
		try {
			answer = await probe.call(ops, path);
		} catch (error) {
			checkPathSignal(signal);
			if (!isAbsent(error)) throw error;
			if (i === 0) firstError = error;
			continue;
		}
		checkPathSignal(signal);
		if (kind !== "exists" || answer) return i > 0 ? { path, answer, spelling: editSpelling(spelling, path) } : { path, answer };
	}
	throw firstError ?? new Error(`Path not found: ${single ? paths : paths[0]}`);
}
