import type { ExecutionEnv } from "../types.ts";
import { getOrThrow } from "../types.ts";
import { readPathSpellings } from "../../path-spellings.ts";

export async function resolveToolPath(env: ExecutionEnv, path: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	const absolute = await env.absolutePath(path, signal);
	signal?.throwIfAborted();
	return getOrThrow(absolute);
}

export async function resolveReadToolPath(env: ExecutionEnv, path: string, signal?: AbortSignal): Promise<string> {
	const written = await resolveToolPath(env, path, signal);
	const forms = readPathSpellings(path.startsWith("file://") ? written : path);
	if (typeof forms === "string") return written;
	for (let index = 0; index < forms.length; index++) {
		const candidate = index === 0 ? written : await resolveToolPath(env, forms[index], signal);
		forms[index] = candidate;
		if (forms.indexOf(candidate) !== index) continue;
		const result = await env.exists(candidate, signal);
		signal?.throwIfAborted();
		if (getOrThrow(result)) return candidate;
	}
	return written;
}
