import { createHash, randomUUID } from "node:crypto";
import type { SessionExecutionBoundary } from "../execution-boundary.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { CODEMODE_NAME } from "../codemode-constants.ts";
import { isFileMutationOperation } from "../files/file-mutation-input.ts";
import { primaryDelegationRoot } from "../files/native-delegation.ts";
import { allowsDelegatedTool } from "../files/subagent-execution.ts";
import { assertPermissionMode, type SessionPermissionMode } from "../permission-mode.ts";
import { addressKey, assignMemberNames, parseSpawn, type MemberAddresses, type SwarmMember } from "./members.ts";
import { checkRoutes, type SwarmRoutes, visibleModels } from "./routes.ts";

/** Supplied by the host, never deserialized from a tool call. Replace policy on any change
 * to branch, permission, approved routes, provider configuration or registration. */
export interface SwarmHostView extends SwarmRoutes {
	readonly build?: boolean;
	readonly definition: ToolDefinition;
	readonly policy: object;
	readonly signal?: AbortSignal;
	readonly teamId: string;
	readonly cwd: string;
	readonly mode: SessionPermissionMode;
	readonly names: readonly string[];
	readonly addresses?: MemberAddresses;
	readonly completedShared?: (name: string) => boolean;
	/** A live lookup returns the receipt, or throws if the original window is sealed. */
	readonly lookupSpawn?: (requestId: string) => { readonly digest: string } | undefined;
	readonly remaining: number;
	readonly tools: readonly string[];
}

function planMembers(view: SwarmHostView, members: readonly SwarmMember[], preparing = false) {
	if (!Number.isSafeInteger(view.remaining) || members.length > view.remaining) throw Error("Swarm team capacity exceeded");
	let names = view.addresses;
	if (!names) {
		const keys = new Set<string>();
		for (const name of view.names) keys.add(addressKey(name));
		names = keys;
	}
	if (preparing) members = assignMemberNames(members, names, view.completedShared);
	const bindings = checkRoutes(view, members);
	const result = [];
	for (let i = 0; i < members.length; i++) {
		const member = members[i], key = addressKey(member.name);
		if (!preparing && names.rotated && !key.includes("~")) throw Error("Swarm addresses changed during admission. Nothing started.");
		if (!preparing && member.requestedName) {
			const original = addressKey(member.requestedName);
			if (names.claimed?.(original) || (!names.rotated || names.has(original)) && !view.completedShared?.(member.requestedName))
				throw Error(`Swarm duplicate member name "${member.requestedName}" during admission. Check status. Nothing started.`);
		}
		if (names.has(key)) throw Error(`Swarm duplicate member name "${member.name}" during admission. Check status. Nothing started.`);
		const investigation = member.capability !== "implementer";
		const writable = bindings[i].canImplement && view.mode !== "read-only";
		if (!investigation && !writable) throw Error("Swarm write access denied");
		const tools: string[] = [];
		let writes = false, shell = false;
		for (const name of view.tools) {
			// Only mutations create pageable journals. SubagentExecution verifies the exact owner on every page.
			if (tools.includes(name) || (name !== CODEMODE_NAME &&
				!allowsDelegatedTool(name, view.mode, writable, investigation))) continue;
			if (isFileMutationOperation(name)) writes = true;
			if (name === "bash" || name === "powershell") shell = true;
			tools.push(name);
		}
		if (!investigation && !writes) throw Error("No authorized write tools");
		const commands = shell ? "parent-policy" : member.capability === "verifier" ? "parent-request" : "none";
		result.push(Object.freeze({ ...member, thinkingLevel: bindings[i].thinking, tools: Object.freeze(tools), commands }));
	}
	return { members: Object.freeze(result), bindings };
}

type Root = Awaited<ReturnType<typeof primaryDelegationRoot>>;
interface Prepared {
	build?: boolean;
	callId: string;
	signal: AbortSignal;
	teamId: string;
	policy: object;
	mode: SessionPermissionMode;
	root: Root;
	plan: ReturnType<typeof planMembers>;
}

export interface SpawnTicket {
	readonly continueTurn: boolean;
	readonly retry?: { readonly requestId: string; readonly digest: string };
}

interface Registration {
	definition: ToolDefinition;
	execute: ToolDefinition["execute"];
	read(): SwarmHostView;
	tickets: WeakMap<object, Prepared>;
}

/** One instance per trusted registration and execution generation. This preflight does not
 * dispatch tools, acquire a write lease, reserve paid capacity or confer TUI suppression. */
export class SwarmAdmission {
	readonly #boundary: SessionExecutionBoundary;
	readonly #generation: number;
	readonly #signal: AbortSignal;
	#registration?: Registration;

	constructor(boundary: SessionExecutionBoundary, definition: ToolDefinition, read: () => SwarmHostView) {
		boundary.assertCurrent();
		this.#boundary = boundary;
		this.#generation = boundary.generation;
		this.#signal = boundary.signal;
		this.#registration = { definition, execute: definition.execute, read, tickets: new WeakMap() };
		this.#signal.addEventListener("abort", this.dispose, { once: true });
	}

	readonly dispose = (): void => {
		this.#registration = undefined;
		this.#signal.removeEventListener("abort", this.dispose);
	};

	#view(definition: ToolDefinition) {
		this.#boundary.assertCurrent(this.#generation);
		if (this.#boundary.getToolSelectionMode() === "plan") throw Error("Swarm unavailable during Plan mode");
		const registration = this.#registration;
		if (!registration || definition !== registration.definition ||
			definition.name !== "swarm" || definition.execute !== registration.execute) throw Error("Stale Swarm registration");
		const view = registration.read();
		if (view.definition !== definition) throw Error("Stale Swarm registration");
		assertPermissionMode(view.mode);
		return view;
	}

	models(definition: ToolDefinition) {
		return visibleModels(this.#view(definition));
	}

	async #inspect(cwd: string) {
		this.#boundary.beginPreparation();
		try { return Object.freeze(await primaryDelegationRoot(cwd)); }
		finally { this.#boundary.endPreparation(); }
	}

	async prepare(definition: ToolDefinition, callId: string, input: unknown, signal: AbortSignal): Promise<SpawnTicket> {
		signal.throwIfAborted();
		const { cwd, mode, policy, teamId, build, queues, lookupSpawn } = this.#view(definition);
		if (!callId) throw Error("Missing Swarm invocation");
		const { members, dispatch, continueTurn, requestId } = parseSpawn(input);
		// A retained result has no dispatch authority. Only a new batch must fit the current phase.
		// The scheduler's dispatch order always leads with authors when present.
		const prior = requestId !== undefined && lookupSpawn?.(requestId);
		if (!prior && (!build || queues !== true) && dispatch.length > 1 && dispatch[0].capability === "implementer")
			throw Error("Use one exclusive implementer in this mode. Review in the next phase.");
		// Fingerprint only validated, normalized fields. No assignment text is retained in the receipt.
		const retry = requestId === undefined ? undefined : Object.freeze({ requestId,
			digest: createHash("sha256").update(JSON.stringify([continueTurn, members])).digest("hex") });
		const ticket = Object.freeze({ continueTurn, retry });
		if (prior) return ticket;
		const root = await this.#inspect(cwd);
		const view = this.#view(definition);
		signal.throwIfAborted();
		if (view.policy !== policy || view.teamId !== teamId || view.mode !== mode || view.cwd !== cwd ||
			view.build !== build || build && !view.queues)
			throw Error("Swarm policy changed");
		if (retry && view.lookupSpawn?.(retry.requestId)) return ticket;
		const plan = planMembers(view, dispatch, true);
		this.#registration!.tickets.set(ticket, { callId, signal, teamId, policy, mode, root, plan, build });
		return ticket;
	}

	async consume(definition: ToolDefinition, callId: string, ticket: SpawnTicket) {
		const tickets = this.#registration?.tickets;
		const prepared = tickets?.get(ticket);
		tickets?.delete(ticket);
		if (!prepared || prepared.callId !== callId) throw Error("Swarm ticket invalid or expired");
		prepared.signal.throwIfAborted();
		const { cwd } = this.#view(definition);
		const root = await this.#inspect(cwd);
		const view = this.#view(definition);
		prepared.signal.throwIfAborted();
		if (view.policy !== prepared.policy || view.mode !== prepared.mode || view.teamId !== prepared.teamId || view.cwd !== cwd ||
			view.build !== prepared.build || prepared.build && !view.queues)
			throw Error("Swarm policy changed");
		if (root.canonical !== prepared.root.canonical || root.device !== prepared.root.device || root.inode !== prepared.root.inode)
			throw Error("Swarm workspace changed");
		// A sibling can commit during the root check. It owns the names and the sole dispatch.
		if (ticket.retry && view.lookupSpawn?.(ticket.retry.requestId)) return;
		const next = planMembers(view, prepared.plan.members);
		const members = [];
		for (let i = 0; i < next.members.length; i++) {
			const current = next.members[i], previous = prepared.plan.members[i];
			const route = next.bindings[i], original = prepared.plan.bindings[i];
			if (route.model !== original.model || route.key !== original.key || route.canImplement !== original.canImplement)
				throw Error("Swarm route changed");
			for (const name of current.tools) if (!previous.tools.includes(name)) throw Error("Swarm tools changed");
			members.push(Object.freeze({ ...current, workerId: randomUUID() }));
		}
		const batch = { teamId: view.teamId, generation: this.#generation, signal: view.signal ?? this.#boundary.signal,
			root, members: Object.freeze(members), bindings: next.bindings };
		Object.defineProperty(batch, "bindings", { enumerable: false });
		return Object.freeze(batch);
	}
}
