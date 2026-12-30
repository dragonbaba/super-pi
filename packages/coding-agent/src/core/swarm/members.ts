import { randomUUID } from "node:crypto";
import type { ThinkingLevel } from "@super-pi/agent-core";
import { Value } from "typebox/value";
import { requestIdSchema } from "./verification-schema.ts";
import { HARD_MAX_TASKS } from "../tasks/limits.ts";
import { MAX_ADDRESS_CHARS, MAX_FIELD_CHARS, MAX_TASK_CHARS } from "../tasks/assignment-limits.ts";

export type Capability = "observer" | "observer-shell" | "verifier" | "implementer";
export interface SwarmMember {
	/** Set by admission only. The model cannot supply a second address. */
	readonly requestedName?: string;
	readonly addressChanges?: string;
	readonly name: string;
	readonly after?: string;
	readonly replaces?: string;
	readonly charter: string;
	readonly scope: string;
	readonly brief: string;
	readonly deliverable: string;
	readonly stopCondition: string;
	readonly capability: Capability;
	readonly route: string;
	readonly thinkingLevel?: ThinkingLevel;
	readonly visibility: "blind" | "shared";
	readonly blindGroup?: string;
}

const address = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_.-]*$/u;
const reserved = new Set(["coordinator", "system", "host", "all"]);
const controls = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u;
// Assignment prose permits tab, LF and CR. Names, routes and enum values remain single-line.
const proseControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Cs}\p{Bidi_Control}]/u;
const fields = new Set(["name", "charter", "scope", "brief", "deliverable", "stopCondition", "replaces",
	"capability", "after", "route", "thinkingLevel", "visibility", "blindGroup", "workspace", "context"]);

export function addressKey(name: string): string {
	return name.normalize("NFKC").toLowerCase();
}

/** Admission-only view of the board's current address index. */
export interface MemberAddresses {
	has(key: string): boolean;
	readonly rotated?: boolean;
	claimed?(key: string): boolean;
	nextSuffix?(key: string): number;
}

function suffixed(key: string, suffix: string): string {
	let stem = "";
	for (const letter of key) {
		if (stem.length + letter.length + suffix.length > MAX_ADDRESS_CHARS) break;
		stem += letter;
	}
	return stem + suffix;
}

export function assignMemberNames(members: readonly SwarmMember[], occupied: MemberAddresses,
	completed?: (name: string) => boolean): readonly SwarmMember[] {
	const submitted = new Set<string>();
	for (const member of members) {
		const key = addressKey(member.name);
		if (submitted.has(key)) throw Error(`Swarm duplicate member name "${member.name}" within this batch. Give each member a distinct name. Nothing started.`);
		submitted.add(key);
	}
	let renamed: Map<string, string> | undefined;
	for (const member of members) {
		const key = addressKey(member.name);
		const taken = occupied.has(key);
		if (!taken && !occupied.rotated) continue;
		if (occupied.claimed?.(key) || taken && (member.visibility !== "shared" || !completed?.(member.name)))
			throw Error(`Swarm duplicate member name "${member.name}". Check status before assigning more work. Use a fresh name for a new task. Nothing started.`);
		// After the first removal a free spelling could be an old address. "~" cannot occur in user names.
		for (let n = occupied.rotated ? 2 : occupied.nextSuffix?.(key) ?? 2; ; n++) {
			const name = suffixed(key, occupied.rotated ? "~" + randomUUID() : "-" + n);
			if (occupied.has(name) || submitted.has(name)) continue;
			submitted.add(name);
			(renamed ??= new Map()).set(key, name);
			break;
		}
	}
	if (!renamed) return members;
	// Do not rewrite names embedded in task prose. Give shared peers the authoritative mapping.
	let addressChanges = "Use these new addresses for this batch only:";
	for (const member of members) {
		if (member.visibility === "blind") continue;
		const previous = addressKey(member.name), current = renamed.get(previous);
		if (current) addressChanges += " " + previous + " -> " + current + ".";
	}
	const result: SwarmMember[] = [];
	let groups: Map<string, string> | undefined;
	for (const member of members) {
		const name = renamed.get(addressKey(member.name));
		if (member.visibility === "blind") {
			let blindGroup = member.blindGroup!;
			if (occupied.rotated) {
				// A retired group must never serve another group's continuation offset.
				groups ??= new Map();
				if (!groups.has(blindGroup)) groups.set(blindGroup, suffixed(blindGroup, "~" + randomUUID()));
				blindGroup = groups.get(blindGroup)!;
			}
			result.push(name ? Object.freeze({ ...member, name, blindGroup, requestedName: member.name }) : member);
			continue;
		}
		const after = member.after && (renamed.get(member.after) ?? member.after);
		result.push(Object.freeze({ ...member, addressChanges, after, ...(name ? { name, requestedName: member.name } : {}) }));
	}
	return result;
}

function record(input: unknown): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Invalid Swarm input");
	return input as Record<string, unknown>;
}

function text(input: Record<string, unknown>, key: string, max = MAX_FIELD_CHARS, forbidden = controls): string {
	const value = input[key];
	if (!Object.hasOwn(input, key) || typeof value !== "string" || value.length > max || !value.trim() || forbidden.test(value))
		throw Error("Invalid member " + key);
	return value;
}

// Diagnose invalid submissions only. Preserve submitted author order and the existing scheduler barrier.
function invalidDependency(name: string, key: string, members: readonly SwarmMember[]): never {
	const graph = new Map<string, SwarmMember>();
	for (const member of members) graph.set(addressKey(member.name), member);
	const path = [name];
	const seen = new Set<string>([addressKey(name)]);
	let next = key;
	while (true) {
		const item = graph.get(next);
		if (!item) throw Error("Missing earlier author " + JSON.stringify(next) + " for " + name);
		path.push(item.name);
		if (seen.has(next)) throw Error("Swarm dependency cycle: " + path.join(" -> "));
		if (item.capability !== "implementer" || !item.after) break;
		seen.add(next);
		next = addressKey(item.after);
	}
	throw Error(name + " requires an earlier author " + JSON.stringify(key) + ". Run serial reads directly.");
}

function dependency(name: string, value: string, capability: Capability, earlier: readonly SwarmMember[],
	members: readonly SwarmMember[]): string | undefined {
	const key = addressKey(value);
	if (capability === "verifier") {
		// Verifiers already wait for the whole batch. Only an exact restatement of
		// that barrier is redundant. The original field is bounded by MAX_ADDRESS_CHARS.
		const invalid = "Omit verifier after. Verification waits for all authors in this batch.";
		const authors = new Set<string>();
		for (const item of earlier) if (item.capability === "implementer") authors.add(addressKey(item.name));
		for (const name of key.split(",")) if (!authors.delete(name.trim())) throw Error(invalid);
		if (authors.size) throw Error(invalid);
		return undefined;
	}
	for (const item of earlier) if (item.capability === "implementer" && addressKey(item.name) === key) return key;
	invalidDependency(name, key, members);
}

function checkBudget(charter: string, scope: string, brief: string, deliverable: string, stop: string): void {
	if (charter.length + scope.length + brief.length + deliverable.length + stop.length > MAX_TASK_CHARS)
		throw Error("Swarm assignment exceeds task budget");
}

export function reviseScope<T extends SwarmMember>(current: T, scope: string): T {
	text({ scope }, "scope", MAX_FIELD_CHARS, proseControls);
	checkBudget(current.charter, scope, current.brief, current.deliverable, current.stopCondition);
	return Object.freeze({ ...current, scope });
}

function member(input: unknown) {
	const item = record(input);
	for (const key of Object.keys(item)) if (!fields.has(key)) throw Error("Unknown Swarm member field");
	if (item.workspace !== undefined && item.workspace !== "inherit" || item.context !== undefined && item.context !== "fresh")
		throw Error("Only fresh members in the inherited workspace are supported");
	const name = text(item, "name", MAX_ADDRESS_CHARS).normalize("NFKC");
	const key = addressKey(name);
	if (name.length > MAX_ADDRESS_CHARS || key.length > MAX_ADDRESS_CHARS || !address.test(name) || reserved.has(key))
		throw Error("Invalid Swarm member name");
	const capability = text(item, "capability");
	const visibility = Object.hasOwn(item, "visibility") ? text(item, "visibility") : "shared";
	if (capability !== "observer" && capability !== "observer-shell" && capability !== "verifier" && capability !== "implementer")
		throw Error("Invalid Swarm capability");
	if (visibility !== "blind" && visibility !== "shared") throw Error("Invalid Swarm visibility");
	if (visibility === "blind" && capability === "implementer") throw Error("Blind members cannot write to a shared workspace");
	const blindGroup = visibility === "blind" ? addressKey(text(item, "blindGroup", MAX_ADDRESS_CHARS)) : undefined;
	if (blindGroup ? blindGroup.length > MAX_ADDRESS_CHARS || !address.test(blindGroup) : item.blindGroup !== undefined)
		throw Error("Invalid Swarm blind group");
	// Thinking levels are checked against the actual approved route before any ticket is issued.
	const thinkingLevel = item.thinkingLevel === undefined ? undefined : text(item, "thinkingLevel") as ThinkingLevel;
	const charter = Object.hasOwn(item, "charter") ? text(item, "charter", MAX_FIELD_CHARS, proseControls) : name;
	const scope = text(item, "scope", MAX_FIELD_CHARS, proseControls);
	const brief = text(item, "brief", MAX_TASK_CHARS, proseControls);
	const deliverable = Object.hasOwn(item, "deliverable") ? text(item, "deliverable", MAX_FIELD_CHARS, proseControls)
		: "Report the result, evidence and remaining gaps.";
	const stopCondition = Object.hasOwn(item, "stopCondition") ? text(item, "stopCondition", MAX_FIELD_CHARS, proseControls)
		: "Stop when the brief is satisfied or blocked.";
	checkBudget(charter, scope, brief, deliverable, stopCondition);
	const after = item.after === undefined ? undefined : text(item, "after", MAX_ADDRESS_CHARS);
	const replaces = item.replaces === undefined ? undefined : text(item, "replaces", MAX_ADDRESS_CHARS);
	if (replaces && visibility !== "shared") throw Error("Only shared members can replace failed work");
	return { name, after, replaces, charter, scope, brief, deliverable, stopCondition,
		capability, route: text(item, "route", MAX_ADDRESS_CHARS), thinkingLevel, visibility, blindGroup } satisfies SwarmMember;
}

/** Copy only task data before any asynchronous lookup. Never accept an authority or model from the prompt. */
export function parseSpawn(input: unknown, build = false) {
	const request = record(input);
	if (!Object.hasOwn(request, "action") || request.action !== "spawn" ||
		!Object.hasOwn(request, "members") || !Array.isArray(request.members))
		throw Error("Use spawn with a non-empty members array.");
	for (const key of Object.keys(request)) {
		if (key !== "action" && key !== "members" && key !== "continueTurn" && key !== "requestId")
			throw Error("Use spawn with members and optional continueTurn and requestId only.");
	}
	const continued = Object.hasOwn(request, "continueTurn");
	if (continued && typeof request.continueTurn !== "boolean") throw Error("Use a boolean for spawn continueTurn.");
	let requestId: string | undefined;
	if (Object.hasOwn(request, "requestId")) {
		if (!Value.Check(requestIdSchema, request.requestId)) throw Error("Use a non-empty spawn requestId within the schema limit.");
		requestId = request.requestId;
	}
	if (!request.members.length || request.members.length > HARD_MAX_TASKS) throw Error("Invalid Swarm batch capacity");
	// Snapshot each input once. Keep the submitted order for requestId matching.
	const members = [];
	const authors: SwarmMember[] = [];
	for (const raw of request.members) members.push(member(raw));
	for (const spec of members) {
		if (spec.capability === "implementer") {
			if (!build && request.members.length !== 1)
				throw Error("Use one exclusive implementer in this mode. Review in the next phase.");
			// Preserve author order so a forward edge or cycle cannot become valid by sorting.
			if (spec.after) spec.after = dependency(spec.name, spec.after, spec.capability, authors, members);
			authors.push(spec);
		}
	}
	for (const spec of members) {
		if (authors.length && spec.visibility !== "shared")
			throw Error("Keep blind work separate. Authors and their reviewers must be shared");
		if (spec.capability !== "implementer" && spec.after) spec.after = dependency(spec.name, spec.after, spec.capability, authors, members);
		Object.freeze(spec);
	}
	// The scheduler uses the leading author to install the batch review barrier.
	// Preserve order within each role and leave pure reader batches untouched.
	let dispatch: readonly SwarmMember[] = members;
	if (authors.length && authors.length < members.length) {
		for (const spec of members) if (spec.capability === "observer" || spec.capability === "observer-shell") authors.push(spec);
		for (const spec of members) if (spec.capability === "verifier") authors.push(spec);
		dispatch = Object.freeze(authors);
	}
	return { members: Object.freeze(members), dispatch, continueTurn: continued && request.continueTurn === true, requestId };
}
