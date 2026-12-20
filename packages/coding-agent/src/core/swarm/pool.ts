import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { type Api, type Model, type ModelThinkingLevel, getSupportedThinkingLevels } from "@super-pi/ai";
import { getConfigDir } from "../../config.ts";
import { writeTextFileAtomically } from "../../utils/atomic-file.ts";
import { HARD_MAX_CONCURRENT, HARD_MAX_TASKS } from "../tasks/limits.ts";
import { MAX_ADDRESS_CHARS } from "../tasks/assignment-limits.ts";
import type { Capability } from "./members.ts";
import { routeKey, type SwarmRoute } from "./routes.ts";

const CONFIG_BYTES = 64 * 1024;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const HASH = /^[0-9a-f]{64}$/;
export const CAPABILITIES = ["observer", "observer-shell", "verifier", "implementer"] as const;
export const WORKER_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface RouteChoice {
	readonly id: string;
	readonly identity: string;
	readonly allowedUses: readonly Capability[];
	readonly allowedThinking: readonly ModelThinkingLevel[];
	readonly maxConcurrent: number;
	readonly family?: string;
	readonly costTier?: string;
	readonly strengths?: readonly string[];
}

// No transport URL, headers or credential material is copied into the settings file.
export function modelIdentity(model: Model<Api>): string {
	return createHash("sha256").update(routeKey(model)).digest("hex");
}

function validId(value: unknown): value is string {
	return typeof value === "string" && value.length <= MAX_ADDRESS_CHARS && ID.test(value);
}
function selection<T extends string>(values: unknown, valid: readonly T[]): readonly T[] {
	if (!Array.isArray(values) || !values.length || values.length > valid.length) throw Error("Invalid Swarm route selection");
	const result = new Set<T>();
	for (const item of values) {
		if (!valid.includes(item) || result.has(item)) throw Error("Invalid Swarm route selection");
		result.add(item);
	}
	return Object.freeze([...result]);
}

function validatePool(value: unknown): readonly RouteChoice[] {
	if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1 ||
		!("routes" in value) || !Array.isArray(value.routes) || value.routes.length > HARD_MAX_TASKS)
		throw Error("Invalid Swarm model pool");
	const ids = new Set<string>(), identities = new Set<string>(), routes: RouteChoice[] = [];
	for (const raw of value.routes) {
		if (!raw || !validId(raw.id) || ids.has(raw.id) || typeof raw.identity !== "string" || !HASH.test(raw.identity) ||
			identities.has(raw.identity) || !Number.isSafeInteger(raw.maxConcurrent) || raw.maxConcurrent < 1 ||
			raw.maxConcurrent > HARD_MAX_CONCURRENT || raw.family !== undefined && !validId(raw.family) ||
			raw.costTier !== undefined && !validId(raw.costTier) ||
			raw.strengths !== undefined && (!Array.isArray(raw.strengths) || !raw.strengths.every(validId)))
			throw Error("Invalid or duplicate Swarm route");
		ids.add(raw.id);
		identities.add(raw.identity);
		routes.push(Object.freeze({ id: raw.id, identity: raw.identity, family: raw.family, maxConcurrent: raw.maxConcurrent,
			costTier: raw.costTier, strengths: raw.strengths && Object.freeze([...new Set<string>(raw.strengths)]),
			allowedUses: selection(raw.allowedUses, CAPABILITIES), allowedThinking: selection(raw.allowedThinking, WORKER_LEVELS) }));
	}
	return Object.freeze(routes);
}

function file(agentDir: string) { return join(getConfigDir(agentDir), "swarm-models.json"); }

/** Host settings only. No model-facing action can persist grants. An explicit empty pool disables all routes. */
export function saveSwarmPool(agentDir: string, routes: readonly RouteChoice[]): void {
	const json = JSON.stringify({ version: 1, routes: validatePool({ version: 1, routes }) }) + "\n";
	if (Buffer.byteLength(json) > CONFIG_BYTES) throw Error("Swarm model pool exceeds 64 KiB");
	writeTextFileAtomically(file(agentDir), json);
}

export function loadSwarmPool(agentDir: string): readonly RouteChoice[] | undefined {
	let fd: number;
	try { fd = openSync(file(agentDir), "r"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > CONFIG_BYTES) throw Error("Invalid Swarm model pool file");
		const bytes = Buffer.alloc(info.size + 1);
		if (readSync(fd, bytes, 0, bytes.length, 0) !== info.size) throw Error("Swarm model pool changed while reading");
		return validatePool(JSON.parse(bytes.toString("utf8", 0, info.size)));
	} finally { closeSync(fd); }
}

export function bindPool(primary: Model<Api>, available: readonly Model<Api>[], choices: readonly RouteChoice[] | undefined,
	maxConcurrent: number): readonly SwarmRoute[] {
	if (!choices) {
		const key = routeKey(primary);
		let current: Model<Api> | undefined;
		for (const model of available) {
			if (routeKey(model) !== key) continue;
			if (current && current !== model) throw Error("Ambiguous catalog route");
			current = model;
		}
		if (!current) throw Error("Current model is unavailable for Swarm");
		return [{ id: "primary", model: current, allowedThinking: getSupportedThinkingLevels(current),
			allowedUses: CAPABILITIES, maxConcurrent, active: 0 }];
	}
	const index = new Map<string, Model<Api>>();
	for (const model of available) {
		const key = modelIdentity(model);
		if (index.has(key) && index.get(key) !== model) throw Error("Ambiguous catalog route");
		index.set(key, model);
	}
	const routes: SwarmRoute[] = [];
	for (const choice of choices) {
		const model = index.get(choice.identity);
		if (model) routes.push({ ...choice, model, maxConcurrent: Math.min(choice.maxConcurrent, maxConcurrent), active: 0 });
	}
	return routes;
}
