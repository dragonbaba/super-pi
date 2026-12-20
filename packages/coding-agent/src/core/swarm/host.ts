import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getConfigDir } from "../../config.ts";
import type { Api, AssistantMessage, Model, ModelAuth, ToolResultMessage, Usage } from "@super-pi/ai";
import { Type } from "typebox";
import type { SessionExecutionBoundary } from "../execution-boundary.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { OpenSubagentExecution, SubagentExecution } from "../files/subagent-execution.ts";
import { WORKSPACE_TOOLS } from "../files/subagent-parent-client.ts";
import { primaryDelegationRoot } from "../files/native-delegation.ts";
import type { ModelRuntime } from "../model-runtime.ts";
import type { SessionPermissionMode } from "../permission-mode.ts";
import { MAX_ADDRESS_CHARS, MAX_FIELD_CHARS, MAX_TASK_CHARS } from "../tasks/assignment-limits.ts";
import { HARD_MAX_TASKS, loadSubagentLimits, type SubagentLimits } from "../tasks/limits.ts";
import { SwarmAdmission } from "./admission.ts";
import { CAPABILITIES, WORKER_LEVELS, bindPool, loadSwarmPool } from "./pool.ts";
import { routeKey, type SwarmRoute } from "./routes.ts";

const address = Type.String({ minLength: 1, maxLength: MAX_ADDRESS_CHARS });
export function swarmLimits(agentDir: string) {
	return loadSubagentLimits(join(getConfigDir(agentDir), "subagent-limits.json"));
}
const field = Type.String({ minLength: 1, maxLength: MAX_FIELD_CHARS });
const memberSchema = Type.Object({
	name: address, charter: field, scope: field, brief: Type.String({ minLength: 1, maxLength: MAX_TASK_CHARS }),
	deliverable: field, stopCondition: field, capability: Type.Union(CAPABILITIES.map(value => Type.Literal(value))),
	route: address, thinkingLevel: Type.Optional(Type.Union(WORKER_LEVELS.map(value => Type.Literal(value)))),
	visibility: Type.Union([Type.Literal("blind"), Type.Literal("shared")]), blindGroup: Type.Optional(address),
	workspace: Type.Optional(Type.Literal("inherit")), context: Type.Optional(Type.Literal("fresh")),
}, { additionalProperties: false });
const parameters = Type.Object({
	action: Type.Union([Type.Literal("models"), Type.Literal("spawn")]),
	members: Type.Optional(Type.Array(memberSchema, { minItems: 1, maxItems: HARD_MAX_TASKS })),
}, { additionalProperties: false });

export type SwarmBatch = Awaited<ReturnType<SwarmAdmission["consume"]>>;
export interface WorkerGrant {
	readonly workerId: string;
	readonly model: Model<Api>;
	readonly signal: AbortSignal;
	readonly maxConcurrent: number;
	assertCurrent(): void;
	requestAuth(signal: AbortSignal): Promise<ModelAuth>;
	open(): Promise<SubagentExecution>;
	recordUsage(sequence: number, usage: Usage): void;
}
export interface SwarmScheduler {
	readonly queues?: boolean;
	assertLease?(workerId: string): void;
	enterParent?(tool: string, input: unknown): () => void;
	/** Commit all reservations synchronously, before any worker starts. Throw on capacity/lease conflict. */
	accept(batch: SwarmBatch, grants: readonly WorkerGrant[]): void;
	names(): readonly string[];
	active(route?: string): number;
	revoke(): void;
	drain(): Promise<void>;
}
export interface SwarmOptions {
	boundary: SessionExecutionBoundary;
	mode: SessionPermissionMode;
	runtime: ModelRuntime;
	primary: Model<Api>;
	cwd: string;
	agentDir: string;
	limits: SubagentLimits;
	scheduler: SwarmScheduler;
	definition(): ToolDefinition | undefined;
	tools(): string[];
	assertCurrent(): void;
	record(workerId: string, provider: string, model: string, usage: Usage): void;
}
interface Grant {
	id: string;
	ticket?: object;
	signal: AbortSignal;
	check(): void;
	open: OpenSubagentExecution;
}

/** Host-only controller. The model sees the schema and receipts, never the scheduler, grants or routes' transport fields. */
export class SwarmHost {
	readonly definition: ToolDefinition;
	readonly #options: SwarmOptions;
	readonly #team = randomUUID();
	readonly #admission: SwarmAdmission;
	readonly #identity = new WeakMap<ToolDefinition, ToolDefinition["execute"]>();
	readonly #routes: readonly SwarmRoute[];
	readonly #controller = new AbortController();
	#grants = new WeakMap<object, Grant>();
	readonly #success = new Map<string, string>();
	readonly #calls = new Set<string>();
	readonly #delegated = new Set<string>();
	readonly #identities = new Map<Model<Api>, { key: string; generation: number }>();
	#assistant?: string;
	#draining?: Promise<void>;

	constructor(options: SwarmOptions) {
		this.#options = options;
		this.#routes = bindPool(options.primary, options.runtime.getAvailableSnapshot(), loadSwarmPool(options.agentDir),
			options.limits.maxConcurrent);
		for (const { model } of this.#routes) this.#identities.set(model, {
			key: routeKey(model), generation: options.runtime.getCredentialGeneration(model.provider),
		});
		this.definition = Object.freeze({
			name: "swarm", label: "Swarm", description: "List approved routes with models or spawn an explicit batch of fresh members. Use a blind group for independent review.",
			parameters, modelOnly: true, executionMode: "sequential", execute: this.#execute,
		} satisfies ToolDefinition);
		this.#identity.set(this.definition, this.definition.execute);
		this.#admission = new SwarmAdmission(options.boundary, this.definition, () => {
			this.assertActive();
			for (const { model } of this.#routes) this.#checkBinding(model);
			const names = options.scheduler.names();
			return { definition: this.definition, policy: this, teamId: this.#team, cwd: options.cwd, mode: options.mode, queues: options.scheduler.queues,
				signal: this.#controller.signal, runtime: options.runtime, names, remaining: options.limits.maxTasks - names.length, tools: options.tools(),
				routes: this.#routes.map(route => ({ ...route, active: options.scheduler.active(route.id) })) };
		});
	}
	#checkBinding(model: Model<Api>): void {
		const identity = this.#identities.get(model);
		if (!identity || identity.key !== routeKey(model) ||
			identity.generation !== this.#options.runtime.getCredentialGeneration(model.provider))
			throw Error("Swarm model configuration changed");
	}
	owns(definition: ToolDefinition | undefined): boolean {
		return !!definition && this.#identity.has(definition) && this.#identity.get(definition) === definition.execute;
	}
	assertActive(): void {
		this.#controller.signal.throwIfAborted();
		const o = this.#options;
		o.boundary.assertCurrent();
		o.assertCurrent();
		if (!this.owns(o.definition()) || o.boundary.getToolSelectionMode() === "plan") throw Error("Stale Swarm owner");
	}

	async authorize(id: string, args: Record<string, unknown>, signal: AbortSignal, check: () => void, open: OpenSubagentExecution) {
		this.assertActive();
		let ticket: object | undefined;
		if (args.action === "spawn") ticket = await this.#admission.prepare(this.definition, id, args, signal);
		else if (args.action !== "models" || Object.keys(args).length !== 1) throw Error("Invalid Swarm control");
		check();
		const key = Object.freeze({});
		this.#grants.set(key, { id, ticket, signal, check, open });
		return key;
	}

	readonly #execute: ToolDefinition["execute"] = async (id, key, signal) => {
		if (!key || typeof key !== "object") throw Error("Missing Swarm invocation authority");
		const grant = this.#grants.get(key);
		this.#grants.delete(key);
		if (!grant || grant.id !== id) throw Error("Missing Swarm invocation authority");
		this.assertActive();
		grant.check();
		grant.signal.throwIfAborted();
		signal?.throwIfAborted();
		let text: string;
		if (grant.ticket) {
			const batch = await this.#admission.consume(this.definition, id, grant.ticket);
			grant.check();
			grant.signal.throwIfAborted();
			signal?.throwIfAborted();
			this.assertActive();
			const { scheduler, limits } = this.#options;
			if (!scheduler.queues && scheduler.active() + batch.members.length > limits.maxConcurrent) throw Error("Swarm concurrency exceeded");
			const grants = [];
			for (let i = 0; i < batch.members.length; i++) grants.push(this.#worker(batch, i, grant));
			scheduler.accept(batch, Object.freeze(grants));
			text = JSON.stringify({ accepted: batch.members.map(m => ({ name: m.name, workerId: m.workerId })) });
		} else text = JSON.stringify({ routes: this.#admission.models(this.definition) });
		this.#success.set(id, text);
		return { content: [{ type: "text", text }], details: undefined };
	};

	#worker(batch: SwarmBatch, index: number, grant: Grant): WorkerGrant {
		const member = batch.members[index], binding = batch.bindings[index];
		const { workerId, tools } = member;
		const { model } = binding;
		const { runtime, mode, record, scheduler } = this.#options;
		const delegated = this.#delegated;
		const { open, check, id } = grant;
		const { root, generation } = batch;
		const provider = model.provider, modelId = model.id;
		const credentials = runtime.credentialSignal?.(provider);
		const signal = credentials ? AbortSignal.any([this.#controller.signal, credentials]) : this.#controller.signal;
		let opened = false, recorded = 0;
		const assertCurrent = () => {
			signal.throwIfAborted();
			scheduler.assertLease?.(workerId);
			this.assertActive();
			check();
			this.#checkBinding(model);
			if (!runtime.getAvailableSnapshot().includes(model)) throw Error("Swarm model changed");
			const active = this.#options.tools();
			for (const name of tools) if (!active.includes(name)) throw Error("Swarm tool no longer available");
		};
		return Object.freeze({ workerId, model, signal, assertCurrent, maxConcurrent: binding.maxConcurrent,
			async requestAuth(request: AbortSignal) {
				request.throwIfAborted();
				assertCurrent();
				if (runtime.getRegisteredNativeProvider?.(provider) || runtime.getRegisteredProviderConfig?.(provider)?.streamSimple)
					throw Error("Custom provider transports cannot be delegated");
				const result = await runtime.getAuth(model, { signal: AbortSignal.any([signal, request]) });
				request.throwIfAborted();
				assertCurrent();
				const auth = result?.auth;
				if (!auth || (!auth.apiKey && !auth.headers) || (auth.baseUrl && auth.baseUrl !== model.baseUrl))
					throw Error("Swarm request needs a matching authorized endpoint");
				return { apiKey: auth.apiKey, headers: auth.headers };
			},
			async open() {
				if (opened) throw Error("Swarm workspace grant already used");
				opened = true;
				const actual = await primaryDelegationRoot(root.canonical);
				assertCurrent();
				if (root.canonical !== actual.canonical || root.device !== actual.device || root.inode !== actual.inode)
					throw Error("Swarm workspace changed");
				return open({ profile: { mode, workspace: root.canonical, cwd: root.canonical, directories: [],
					writable: member.capability === "implementer", generation }, signal, assertCurrent, toolCallId: id, tools, delegated });
			},
			recordUsage(sequence: number, usage: Usage) {
				if (sequence !== recorded + 1) throw Error("Duplicate or out-of-order Swarm usage");
				record(workerId, provider, modelId, usage);
				recorded = sequence;
			},
		});
	}

	enterParent(id: string | undefined, name: string, input: unknown): (() => void) | undefined {
		if (!WORKSPACE_TOOLS.has(name)) return;
		this.assertActive();
		if (id !== undefined && this.#delegated.has(id)) return;
		return this.#options.scheduler.enterParent?.(name, input);
	}

	observeAssistant(entryId: string, message: AssistantMessage): void {
		this.endTurn();
		if (message.stopReason === "aborted" || message.stopReason === "error") return;
		this.#assistant = entryId;
		for (const part of message.content) {
			if (part.type !== "toolCall" || part.name !== this.definition.name) continue;
			if (this.#calls.has(part.id)) { this.endTurn(); return; }
			this.#calls.add(part.id);
		}
	}
	receipt(message: ToolResultMessage): string | undefined {
		if (message.isError || message.toolName !== this.definition.name || message.details !== undefined ||
			message.content.length !== 1 || message.content[0].type !== "text") return;
		if (this.#calls.has(message.toolCallId) && this.#success.get(message.toolCallId) === message.content[0].text)
			return this.#assistant;
	}
	endTurn(): void { this.#assistant = undefined; this.#calls.clear(); this.#success.clear(); }

	assertPayload(payload: unknown): void {
		this.assertActive();
		if (!payload || typeof payload !== "object" || !("tools" in payload) || !Array.isArray(payload.tools)) return;
		for (const tool of payload.tools) {
			const name = tool?.function?.name ?? tool?.name;
			if (name === "subagent" || name === "subagent_tasks") throw Error("Swarm cannot expose ordinary delegation");
			if (Array.isArray(tool?.functionDeclarations)) {
				for (const fn of tool.functionDeclarations) if (fn?.name === "subagent" || fn?.name === "subagent_tasks")
					throw Error("Swarm cannot expose ordinary delegation");
			}
		}
	}

	revoke(): void {
		if (this.#controller.signal.aborted) return;
		this.#controller.abort();
		this.#identity.delete(this.definition);
		this.#grants = new WeakMap();
		this.#admission.dispose();
		this.endTurn();
		this.#options.scheduler.revoke();
	}
	drain(): Promise<void> { return this.#draining ??= this.#options.scheduler.drain(); }
}
