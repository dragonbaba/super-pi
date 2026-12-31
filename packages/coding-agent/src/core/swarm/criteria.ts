import { MAX_ADDRESS_CHARS } from "../tasks/assignment-limits.ts";
import { BOARD_RECORDS, PAGE_BYTES } from "./protocol.ts";
import type { SwarmTeam } from "./team.ts";
import type { Criterion } from "./verification-schema.ts";

interface Entry extends Criterion {
	version: number;
	method?: string;
}

// Two address fields with worst-case JSON escaping, plus numeric fields and state.
const PAGE_ITEMS = Math.floor((PAGE_BYTES - 128) / (2 * MAX_ADDRESS_CHARS * 6 + 256));

/** Only explicit requirements. No evidence bodies, implicit reruns or authority to declare product acceptance. */
export class SwarmCriteria {
	readonly #sources = new Map<number, Map<string, Entry>>();
	#size = 0;
	revision = 0;

	track(team: SwarmTeam, input: Criterion) {
		const { name, sourceId, kind, evidenceId, version } = input;
		const sources = team.coordination.revisions;
		if (!name.trim() || !sources.requiredSource(sourceId)) throw Error("Use an active instruction sourceId and a short condition name.");
		let rows = this.#sources.get(sourceId);
		const prior = rows?.get(name);
		if (prior && prior.kind !== kind) throw Error("Cannot change a tracked condition's kind.");
		if (prior && (!evidenceId || prior.evidenceId === evidenceId)) return this.#detail(team, prior);
		if (version !== prior?.version) throw Error("Condition changed. Check read(criteriaOffset:0) before linking evidence.");
		const method = evidenceId ? team.criterionMethod(input, evidenceId) : undefined;
		if (prior?.method && prior.method !== method) throw Error("Changed verification method. Retain the original condition.");
		if (!prior && this.#size === BOARD_RECORDS) {
			for (const [id, entries] of this.#sources) {
				if (sources.requiredSource(id)) continue;
				this.#size -= entries.size;
				this.#sources.delete(id);
			}
			if (this.#size === BOARD_RECORDS) throw Error("Active condition index full. Report missing coverage.");
		}
		if (!rows) this.#sources.set(sourceId, rows = new Map());
		const entry = { sourceId, name, kind, evidenceId, method, version: (prior?.version ?? 0) + 1 };
		rows.set(name, entry);
		this.revision++;
		if (!prior) this.#size++;
		return this.#detail(team, entry);
	}

	#detail(team: SwarmTeam, row: Entry, state = team.criterionState(row)) {
		const { sourceId, name, kind, version, evidenceId } = row;
		return { sourceId, name, kind, version, evidenceId, state };
	}

	page(team: SwarmTeam, offset: number) {
		const items = [];
		let position = 0;
		for (const [id, rows] of this.#sources) {
			if (!team.coordination.revisions.requiredSource(id)) continue;
			for (const row of rows.values()) {
				if (position++ < offset) continue;
				if (items.length === PAGE_ITEMS) return { items, nextOffset: position - 1 };
				items.push(this.#detail(team, row));
			}
		}
		return { items };
	}

	summary(team: SwarmTeam) {
		const sources = team.coordination.revisions;
		let total = 0, covered = 0, unmappedSources = sources.required, firstGap;
		for (const [id, rows] of this.#sources) {
			if (!sources.requiredSource(id)) continue;
			unmappedSources--;
			total += rows.size;
			for (const row of rows.values()) {
				const state = team.criterionState(row);
				if (state === "covered") covered++;
				else firstGap ??= this.#detail(team, row, state);
			}
		}
		return { total, covered, unmappedSources, firstGap };
	}
}
