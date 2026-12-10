import type { BigIntStats } from "node:fs";
import type { SessionInfo } from "./session-manager.ts";

const MAX_ROWS = 256;
const MAX_ROW_CHARS = 16 * 1024;

export function sameSessionFile(a: BigIntStats, b: BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Owned by the resume UI. Each lookup follows a fresh open and fstat. */
export class SessionListCache {
	private readonly rows = new Map<string, { stats: BigIntStats; info: SessionInfo }>();

	get(path: string, stats: BigIntStats): SessionInfo | undefined {
		const row = this.rows.get(path);
		if (!row || !sameSessionFile(row.stats, stats)) return undefined;
		return { ...row.info, created: new Date(row.info.created), modified: new Date(row.info.modified) };
	}

	store(info: SessionInfo, stats: BigIntStats): void {
		let chars = 0;
		for (const value of [info.path, info.id, info.cwd, info.name, info.parentSessionPath, info.firstMessage]) {
			if (value === undefined) continue;
			if (typeof value !== "string") return;
			chars += value.length;
		}
		if (chars > MAX_ROW_CHARS) return;
		this.rows.delete(info.path);
		if (this.rows.size === MAX_ROWS) this.rows.delete(this.rows.keys().next().value!);
		// Detach sliced previews from large parsed messages and isolate mutable dates.
		this.rows.set(info.path, { stats, info: structuredClone(info) });
	}
}
