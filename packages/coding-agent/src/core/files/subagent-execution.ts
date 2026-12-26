import type { ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import { isConcurrentNestedRead, MAX_NESTED_READ_CONCURRENCY, type Agent, type AgentEvent, type AgentTool, type NestedToolResultMessage } from "@super-pi/agent-core";
import type { ToolDefinition } from "../extensions/types.ts";
import { isHostPermissionMode, type SessionPermissionMode } from "../permission-mode.ts";
import type { WorkspaceSandboxTools } from "../sandbox/workspace-tools.ts";
import { resolveReadPathAsync, resolveToCwd } from "../tools/path-utils.ts";
import { getAgentDir, getConfigDir } from "../../config.ts";
import { canonicalizeProspectivePath } from "./protected-path-policy.ts";
import { fileMutationItem, fileMutationItemCount, fileMutationItemOperation, isFileMutationOperation } from "./file-mutation-input.ts";
import { bindSearchExclusions, releaseSearchExclusions } from "./tool-path-authorization.ts";
import { decode, encode, errorText, WORKSPACE_MESSAGE_PREFIX, WORKSPACE_TOOLS, type Descriptor, type SubagentExecutionProfile } from "./subagent-parent-client.ts";
export { SubagentParentClient, WORKSPACE_MESSAGE_PREFIX, type SubagentExecutionProfile } from "./subagent-parent-client.ts";
import { resolveToolPath } from "./file-path.ts";
import type { TSchema } from "typebox";
import { createHash, randomUUID } from "node:crypto";
import type { ReadonlySessionManager } from "../session-manager.ts";
import { parseFileResultReference } from "./file-result-protocol.ts";

import { INVESTIGATION_TOOLS } from "./investigation.ts";
export { INVESTIGATION_TOOLS };

const FILE_TOOLS = new Set([...INVESTIGATION_TOOLS, "write", "edit", "copy", "delete", "move", "file_batch"]);
const READ_TOOLS = new Set<string>(INVESTIGATION_TOOLS);
const SEARCH_TOOLS = new Set(["grep", "find", "ls"]);
// Matches NESTED_CANCEL_GRACE_MS in packages/agent/src/nested-tool-dispatch.ts.
const DISPOSE_CANCEL_GRACE_MS = 5_000;
const PARENT_EXECUTION_TOOL = Symbol.for("pi.parent-execution-tool.v1");
const AUTH_STORAGE_HIDDEN = "Pi authentication storage is hidden from subagents";
const ABANDONED_CLEANUP_FAILURE = "Delegated tool ignored cancellation; effects may still be running. Execution must remain closed.";

type AuthMatchMode = "exact" | "block-ancestor" | "exclude";
interface AuthInspection {
    readonly blocked: boolean;
    readonly aborted?: boolean;
    readonly exclude1?: string;
    readonly exclude2?: string;
}
interface AuthInspectionState {
    readonly signal: AbortSignal;
    readonly resolveRead: boolean;
    authCanonical?: string;
    exclude1?: string;
    exclude2?: string;
}
const AUTH_CLEAR: AuthInspection = Object.freeze({ blocked: false });
const AUTH_BLOCKED: AuthInspection = Object.freeze({ blocked: true });
const AUTH_ABORTED: AuthInspection = Object.freeze({ blocked: false, aborted: true });

function isRecord(value: unknown): value is Record<string, any> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function observeSettlement(): void {}
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise.then(() => true, () => true),
            new Promise<boolean>(resolve => { timer = setTimeout(resolve, ms, false); }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
function abortedToolResult(toolCallId: string, toolName: string): NestedToolResultMessage {
    return {
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: "Operation aborted" }],
        details: {},
        isError: true,
        executionStatus: "not_executed",
        timestamp: Date.now(),
    };
}

function normalizeAuthKey(target: string): string {
    const resolved = resolve(target).replaceAll("\\", "/");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
/** Compare normalized forward-slash paths; handles POSIX "/" and Windows "c:"/"c:/" roots. */
export function isSameOrAncestor(candidate: string, target: string): boolean {
    if (candidate.length === 0 || target.length === 0) return false;
    if (candidate === target) return true;
    if (candidate.endsWith("/")) return target.startsWith(candidate);
    return target.length > candidate.length && target.startsWith(candidate) && target.charCodeAt(candidate.length) === 47;
}
function isSubtreeMutation(operation: unknown): boolean {
    return operation === "copy" || operation === "move" || operation === "delete";
}
function matchesRawAuth(candidate: string, target: string, mode: AuthMatchMode): boolean {
    return candidate === target || (mode === "block-ancestor" && isSameOrAncestor(candidate, target));
}
function relativeDescendant(ancestor: string, target: string): string | undefined {
    if (ancestor.length === 0 || target.length <= ancestor.length || ancestor === target) return undefined;
    if (ancestor.endsWith("/")) return target.startsWith(ancestor) ? target.slice(ancestor.length) : undefined;
    return target.startsWith(ancestor) && target.charCodeAt(ancestor.length) === 47 ? target.slice(ancestor.length + 1) : undefined;
}
function addExclusion(state: AuthInspectionState, value: string | undefined): void {
    if (!value) return;
    if (state.exclude1 === undefined) state.exclude1 = value;
    else if (state.exclude1 !== value && state.exclude2 === undefined) state.exclude2 = value;
}
async function canonicalOrResolved(target: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    try {
        const canonical = await canonicalizeProspectivePath(target, signal);
        signal.throwIfAborted();
        return canonical;
    } catch (error) {
        if (signal.aborted) throw error;
        return resolve(target);
    }
}
async function resolveReadCandidate(target: string, cwd: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    try {
        const resolved = await resolveReadPathAsync(target, cwd, signal);
        signal.throwIfAborted();
        return resolved;
    } catch (error) {
        if (signal.aborted) throw error;
        return target;
    }
}

/** Marks the built-in orchestration definitions, not arbitrary tools with the same name. */
export function parentExecutionTool<T extends TSchema, D, S = any>(definition: ToolDefinition<T, D, S>): ToolDefinition<T, D, S> {
    Object.defineProperty(definition, PARENT_EXECUTION_TOOL, { value: true });
    return definition;
}
export function isParentExecutionTool(definition: ToolDefinition): boolean {
    return (definition.name === "subagent" || definition.name === "subagent_tasks")
        && (definition as any)[PARENT_EXECUTION_TOOL] === true;
}
type NestedToolDispatch = ReturnType<Agent["createDelegatedToolDispatch"]>;
export interface SubagentExecutionOptions {
    verification?: boolean;
    /** Swarm duty restricts file tools independently of the route's authority to run writable shells. */
    investigation?: boolean;
	/** Exact nested invocations already covered by a team workspace lease. */
	delegated?: { add(id: string): void; delete(id: string): void };
    profile: SubagentExecutionProfile;
    toolCallId: string;
    tools: readonly string[];
    signal: AbortSignal;
    assertCurrent(): void;
    agentDir?: string;
}
export type OpenSubagentExecution = (options: SubagentExecutionOptions) => SubagentExecution;

/** Shared upper bound for parent-routed tools. The parent still authorizes every actual invocation. */
export function allowsDelegatedTool(name: string, mode: SessionPermissionMode, writable: boolean, investigation = false): boolean {
    if (!WORKSPACE_TOOLS.has(name)) return false;
    if (name === "bash" || name === "powershell") {
        // Only a read-only MXC guest can run an investigation shell without write authority.
        if (mode === "read-only") return investigation && name === "powershell";
        return writable && (mode !== "sandbox-write" || name === "powershell");
    }
    return READ_TOOLS.has(name) || (!investigation && (writable || name === "file_result"));
}

function observeToolEvent(_event: AgentEvent): void { /* Completion is returned to the task, never to a parent provider turn. */ }

function delegatedDescriptor(name: string, definition: ToolDefinition): Descriptor {
    const { label, parameters } = definition;
    // Only project the managed shell. Sandbox tools already have their own schema and deadlines.
    if (name === "bash" || name === "powershell") {
        const properties = (parameters as TSchema & { properties?: Record<string, TSchema> }).properties;
        if (properties?.background) {
            const { background: _background, ...foreground } = properties;
            if (foreground.timeout) foreground.timeout = { ...foreground.timeout,
                description: "Optional deadline in seconds for the whole command. Omit by default." };
            return { name, label, parameters: { ...parameters, properties: foreground },
                description: "Run a foreground " + label + " command under parent policy. Use native workspace tools for file queries. " +
                    "Check details.shellExecution.exitCode and truncation before relying on the combined stdout/stderr. Ask the parent to manage long-running tasks." };
        }
    }
    return { name, label, description: name === "file_result"
        ? "Page only outcomes executed for this delegated task while its parent owner is active. Cannot query unrelated parent records, read files or restore file versions."
        : definition.description, parameters };
}

interface DelegatedRequest {
    scope: NestedToolDispatch;
    controller: AbortController;
    readGroup?: AbortSignal;
    pending?: Promise<NestedToolResultMessage>;
}

/** One IPC request at a time. Only the parent's script dispatcher can group native reads. */
export class SubagentExecution {
    private sandbox?: WorkspaceSandboxTools;
    private verifiedReply?: NestedToolResultMessage;
    /** Undefined selects the ordinary host-shell policy. A sandbox never falls back to it. */
    matchesSandboxReply(reply: NestedToolResultMessage): boolean | undefined {
        if (!this.sandbox) return undefined;
        const match = this.verifiedReply === reply;
        this.verifiedReply = undefined;
        return match;
    }
    private delegated?: SubagentExecutionOptions["delegated"];
    readonly profile: SubagentExecutionProfile;
    readonly descriptors: Descriptor[] = [];
    private agent?: Agent;
    private check?: () => void;
    private readonly requests = new Set<DelegatedRequest>();
    private readonly controller = new AbortController();
    private readonly parentSignal: AbortSignal;
    private readonly authPath: string;
    private readonly authRaw: string;
    private disposeGraceMs = DISPOSE_CANCEL_GRACE_MS;
    private delegationPrefix: string;
    private session?: ReadonlySessionManager;
    private readonly tools: AgentTool[] = [];
    private sequence = 0;
    private cleanupFailure?: string;
    private readonly revoke = (): void => {
        this.controller.abort();
        this.cancelRequest();
    };
    failureReason?: string;
    constructor(agent: Agent, definitions: ReadonlyMap<string, ToolDefinition>, tools: ReadonlyMap<string, AgentTool>, options: SubagentExecutionOptions, session?: ReadonlySessionManager, sandbox?: WorkspaceSandboxTools) {
        options.assertCurrent(); options.signal.throwIfAborted();
        this.sandbox = sandbox;
        this.delegated = options.delegated;
        this.agent = agent; this.check = options.assertCurrent; this.profile = options.profile;
        this.parentSignal = options.signal; this.session = session;
        this.authPath = join(getConfigDir(options.agentDir ?? getAgentDir()), "auth.json");
        this.authRaw = normalizeAuthKey(this.authPath);
        const parentId = options.toolCallId.length <= 128 ? options.toolCallId : createHash("sha256").update(options.toolCallId).digest("hex");
        this.delegationPrefix = `${parentId}:delegated:${randomUUID()}:`;
        for (const name of options.tools) {
            if (!allowsDelegatedTool(name, options.profile.mode, options.profile.writable, options.investigation)) continue;
            const definition = definitions.get(name);
            const tool = tools.get(name);
            if (!definition || !tool) throw new Error(`Parent tool is unavailable: ${name}`);
            this.tools.push(tool);
            this.descriptors.push(delegatedDescriptor(name, definition));
        }
        this.parentSignal.addEventListener("abort", this.revoke, { once: true });
    }
    concurrentReadPath(name: string): AgentTool["executionPath"] {
        if (this.sandbox || !isHostPermissionMode(this.profile.mode) || !READ_TOOLS.has(name)) return;
        for (const tool of this.tools) if (tool.name === name && isConcurrentNestedRead(tool)) return tool.executionPath;
    }
    execute(name: string, input: unknown, review = false, script?: AbortSignal): Promise<NestedToolResultMessage> {
        script?.throwIfAborted();
        const readGroup = script && this.concurrentReadPath(name) ? script : undefined;
        if (!this.agent || !this.check || this.requests.size && (!readGroup || this.requests.size >= MAX_NESTED_READ_CONCURRENCY ||
            this.requests.values().next().value?.readGroup !== readGroup)) {
            throw new Error("Subagent execution is closed or already busy");
        }
        this.check(); this.controller.signal.throwIfAborted();
        if (!this.descriptors.some(tool => tool.name === name)) throw new Error("Tool is outside the delegated profile: " + name);
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected tool arguments object");
        const args = { ...input } as Record<string, any>;
        // Only structured path fields change base. Shell source is passed through unchanged.
        if (name === "file_result") this.assertOwnResult(args.ref);
        else if (name === "bash" || name === "powershell") {
            // A stale model call is a recoverable input error. Throwing here tears down the whole IPC channel.
            if (args.background === true) return Promise.resolve({
                role: "toolResult", toolCallId: this.delegationPrefix + ++this.sequence + ":nested:1", toolName: name,
                content: [{ type: "text", text: "Not executed. Subagent shells require foreground execution. Omit background or ask the parent to manage the task." }],
                isError: true, executionStatus: "not_executed", details: {}, timestamp: Date.now(),
            });
            if (args.cwd !== undefined) args.cwd = resolve(this.profile.cwd, args.cwd);
            else if (this.profile.cwd !== this.profile.workspace) args.cwd = this.profile.cwd;
        }
        else if (name === "file_batch") {
            if (!Array.isArray(args.operations)) throw new Error("Expected file batch operations");
            const operations = [];
            for (const item of args.operations) operations.push(isRecord(item) ? this.rebase(item, typeof item.operation === "string" ? item.operation : "") : item);
            args.operations = operations;
        } else if (name === "copy" || name === "move" || name === "delete") {
            if (Array.isArray(args.items)) {
                const items = [];
                for (const item of args.items) items.push(isRecord(item) ? this.rebase(item, name) : item);
                args.items = items;
            }
            if (Array.isArray(args.paths)) {
                const paths = [];
                for (const path of args.paths) paths.push(typeof path === "string" ? resolve(this.profile.cwd, path) : path);
                args.paths = paths;
            }
            Object.assign(args, this.rebase(args, name));
        } else Object.assign(args, this.rebase(args, name));
        const parentCallId = `${this.delegationPrefix}${++this.sequence}`;
        const nestedToolCallId = `${parentCallId}:nested:1`;
        const scope = this.agent.createDelegatedToolDispatch(parentCallId, this.controller.signal, observeToolEvent, this.tools);
        const request: DelegatedRequest = { scope, controller: new AbortController(), readGroup };
        this.requests.add(request);
        return request.pending = this.run(name, args, request, nestedToolCallId, review);
    }
    /** No result cache or parent-history scan: only a trusted nested-call source
     * from this exact task owner may enter the parent's ordinary indexed reader. */
    private assertOwnResult(raw: unknown): void {
        const reference = parseFileResultReference(raw), entry = this.session?.getEntry(reference.callEntryId);
        const data = entry?.type === "custom" && entry.customType === "codemode-tool-call-v1" ? entry.data as any : undefined;
        const parent = data?.parentToolCallId;
        const sequence = typeof parent === "string" && parent.startsWith(this.delegationPrefix) ? parent.slice(this.delegationPrefix.length) : "";
        const index = Number(sequence);
        if (!sequence || String(index) !== sequence || !Number.isSafeInteger(index) || index < 1 || index > this.sequence
            || data.version !== 1 || data.call?.id !== reference.toolCallId || reference.toolCallId !== `${parent}:nested:1`)
            throw new Error("[FILE_RESULT_BRANCH] Result does not belong to this delegated task.");
    }
    private rebase(input: Record<string, unknown>, operation: string): Record<string, unknown> {
        const args = { ...input };
        if (typeof args.path === "string") args.path = READ_TOOLS.has(operation) ? resolveToCwd(args.path, this.profile.cwd)
            : operation === "write" || operation === "edit" ? resolveToolPath(this.profile.cwd, args.path) : resolve(this.profile.cwd, args.path);
        else if (args.path === undefined && SEARCH_TOOLS.has(operation)) args.path = this.profile.cwd;
        if (typeof args.destination === "string") args.destination = resolve(this.profile.cwd, args.destination);
        return args;
    }
    private async inspectCandidate(state: AuthInspectionState, value: unknown, mode: AuthMatchMode, rebaseToCwd: boolean): Promise<AuthInspection | undefined> {
        if (state.signal.aborted) return AUTH_ABORTED;
        if (typeof value !== "string" || value.length === 0) return undefined;
        const candidate = rebaseToCwd ? resolveToCwd(value, this.profile.cwd) : value;
        const raw = normalizeAuthKey(candidate);
        if (matchesRawAuth(raw, this.authRaw, mode)) return AUTH_BLOCKED;
        let target = candidate;
        if (state.resolveRead) {
            if (state.signal.aborted) return AUTH_ABORTED;
            target = await resolveReadCandidate(candidate, this.profile.cwd, state.signal);
            if (state.signal.aborted) return AUTH_ABORTED;
        }
        const resolved = target === candidate ? raw : normalizeAuthKey(target);
        if (resolved !== raw && matchesRawAuth(resolved, this.authRaw, mode)) return AUTH_BLOCKED;
        if (state.authCanonical === undefined) {
            if (state.signal.aborted) return AUTH_ABORTED;
            state.authCanonical = normalizeAuthKey(await canonicalOrResolved(this.authPath, state.signal));
            if (state.signal.aborted) return AUTH_ABORTED;
        }
        if (matchesRawAuth(resolved, state.authCanonical, mode)) return AUTH_BLOCKED;
        if (state.signal.aborted) return AUTH_ABORTED;
        const canonical = normalizeAuthKey(await canonicalOrResolved(target, state.signal));
        if (state.signal.aborted) return AUTH_ABORTED;
        if (matchesRawAuth(canonical, this.authRaw, mode) || matchesRawAuth(canonical, state.authCanonical, mode)) return AUTH_BLOCKED;
        if (mode === "exclude") {
            addExclusion(state, relativeDescendant(resolved, this.authRaw));
            addExclusion(state, relativeDescendant(canonical, state.authCanonical));
        }
        return undefined;
    }
    private async inspectRecordPaths(state: AuthInspectionState, record: Record<string, any>, pathMode: AuthMatchMode, includeDestination = true): Promise<AuthInspection | undefined> {
        const pathRes = await this.inspectCandidate(state, record.path, pathMode, false);
        if (pathRes) return pathRes;
        const filePathRes = await this.inspectCandidate(state, record.file_path, "exact", true);
        if (filePathRes) return filePathRes;
        if (includeDestination) {
            const destRes = await this.inspectCandidate(state, record.destination, "exact", false);
            if (destRes) return destRes;
        }
        return undefined;
    }
    private async inspectAuthStorage(name: string, args: Record<string, any>, signal: AbortSignal): Promise<AuthInspection> {
        if (!FILE_TOOLS.has(name)) return AUTH_CLEAR;
        if (signal.aborted) return AUTH_ABORTED;
        const isSandbox = this.profile.mode === "read-only" || this.profile.mode === "sandbox-write";
        const state: AuthInspectionState = { signal, resolveRead: !isSandbox && READ_TOOLS.has(name) };
        if (isFileMutationOperation(name)) {
            if (name === "file_batch") {
                const top = await this.inspectRecordPaths(state, args, "exact");
                if (top) return top;
                if (Array.isArray(args.operations)) {
                    const count = fileMutationItemCount(name, args);
                    for (let i = 0; i < count; i++) {
                        if (signal.aborted) return AUTH_ABORTED;
                        if (!isRecord(args.operations[i])) continue;
                        const item = fileMutationItem(name, args, i);
                        const op = fileMutationItemOperation(name, args, i);
                        const res = await this.inspectRecordPaths(state, item, isSubtreeMutation(op) ? "block-ancestor" : "exact");
                        if (res) return res;
                    }
                }
            } else if (isSubtreeMutation(name)) {
                const top = await this.inspectRecordPaths(state, args, "block-ancestor");
                if (top) return top;
                const hasPaths = Array.isArray(args.paths);
                const hasItems = Array.isArray(args.items);
                // Guard file-mutation-input helpers against non-array/mixed inputs where nativeItemCount/nativeItemInput read truthy paths first.
                if (hasPaths && args.items === undefined) {
                    const count = fileMutationItemCount(name, args);
                    for (let i = 0; i < count; i++) {
                        if (signal.aborted) return AUTH_ABORTED;
                        const item = fileMutationItem(name, args, i);
                        const res = await this.inspectRecordPaths(state, item, "block-ancestor", false);
                        if (res) return res;
                    }
                } else if (hasItems && args.paths === undefined) {
                    const count = fileMutationItemCount(name, args);
                    for (let i = 0; i < count; i++) {
                        if (signal.aborted) return AUTH_ABORTED;
                        const rawItem = args.items[i];
                        if (!isRecord(rawItem)) continue;
                        const item = fileMutationItem(name, args, i);
                        const res = await this.inspectRecordPaths(state, item, "block-ancestor");
                        if (res) return res;
                        if (rawItem.file_path !== undefined) {
                            const fp = await this.inspectCandidate(state, rawItem.file_path, "exact", true);
                            if (fp) return fp;
                        }
                    }
                } else {
                    if (hasPaths) {
                        for (let i = 0; i < args.paths.length; i++) {
                            if (signal.aborted) return AUTH_ABORTED;
                            const res = await this.inspectCandidate(state, args.paths[i], "block-ancestor", false);
                            if (res) return res;
                        }
                    }
                    if (hasItems) {
                        for (let i = 0; i < args.items.length; i++) {
                            if (signal.aborted) return AUTH_ABORTED;
                            const item = args.items[i];
                            if (!isRecord(item)) continue;
                            const res = await this.inspectRecordPaths(state, item, "block-ancestor");
                            if (res) return res;
                        }
                    }
                }
            } else {
                const res = await this.inspectRecordPaths(state, fileMutationItem(name, args, 0), "exact");
                if (res) return res;
            }
        } else {
            const pathRes = await this.inspectCandidate(state, args.path, name === "grep" ? "exclude" : "exact", false);
            if (pathRes) return pathRes;
            const filePathRes = await this.inspectCandidate(state, args.file_path, name === "grep" ? "block-ancestor" : "exact", true);
            if (filePathRes) return filePathRes;
            const destRes = await this.inspectCandidate(state, args.destination, "exact", false);
            if (destRes) return destRes;
        }
        if (signal.aborted) return AUTH_ABORTED;
        if (state.exclude1 === undefined) return AUTH_CLEAR;
        return { blocked: false, exclude1: state.exclude1, exclude2: state.exclude2 };
    }
    private async run(name: string, args: Record<string, unknown>, request: DelegatedRequest, toolCallId: string, review: boolean): Promise<NestedToolResultMessage> {
        const { scope, controller: requestController } = request;
        let exclusionBound = false;
        const sandbox = name === "powershell" ? this.sandbox : undefined;
        let verified: NestedToolResultMessage | undefined;
        this.verifiedReply = undefined;
        try {
            const signal = requestController.signal;
            let inspection: AuthInspection;
            try {
                inspection = await this.inspectAuthStorage(name, args as Record<string, any>, signal);
            } catch (error) {
                if (signal.aborted || this.controller.signal.aborted) return abortedToolResult(toolCallId, name);
                throw error;
            }
            if (signal.aborted || this.controller.signal.aborted || inspection.aborted) return abortedToolResult(toolCallId, name);
            if (!this.check) throw new Error("Subagent execution is closed");
            this.check();
            if (signal.aborted || this.controller.signal.aborted) return abortedToolResult(toolCallId, name);
            if (inspection.blocked) {
                return {
                    role: "toolResult",
                    toolCallId,
                    toolName: name,
                    content: [{ type: "text", text: AUTH_STORAGE_HIDDEN }],
                    details: undefined,
                    isError: true,
                    timestamp: Date.now(),
                    executionStatus: "not_executed",
                };
            }
            if (inspection.exclude1 !== undefined) {
                bindSearchExclusions(toolCallId, inspection.exclude1, inspection.exclude2);
                exclusionBound = true;
            }
            this.delegated?.add(toolCallId);
            sandbox?.beginVerification(toolCallId, args);
            const result = await scope.callTool(name, args, { allowFailure: true, review });
            if (sandbox) verified = result;
            if (result.isError) {
                for (const part of result.content) if (part.type === "text" &&
                    (part.text.includes("[EXTERNAL_FILE_WRITE_BLOCKED]") || part.text.includes("[APPROVAL_REQUIRED]"))) {
                    this.failureReason = part.text.slice(0, 4096); this.controller.abort();
                }
            }
            return result;
        } finally {
            if (sandbox?.endVerification(toolCallId, verified)) this.verifiedReply = verified;
            this.delegated?.delete(toolCallId);
            if (exclusionBound) releaseSearchExclusions(toolCallId);
            await scope.close();
            if (scope.abandonedCalls) this.cleanupFailure = ABANDONED_CLEANUP_FAILURE;
            this.requests.delete(request);
        }
    }
    cancelRequest(): void {
        for (const request of this.requests) {
            request.controller.abort();
            void request.scope.close();
        }
    }
    async dispose(): Promise<void> {
        const active = [...this.requests];
        this.parentSignal.removeEventListener("abort", this.revoke);
        this.revoke();
        if (active.length) {
            const pending: Promise<void>[] = [];
            for (const request of active) {
                if (request.pending) pending.push(request.pending.then(observeSettlement, observeSettlement));
                request.pending = undefined;
            }
            // Revocation has already started every close. Share a single preflight grace period.
            for (const { scope } of active) {
                await scope.close();
                if (scope.abandonedCalls) this.cleanupFailure = ABANDONED_CLEANUP_FAILURE;
            }
            if (!await settlesWithin(Promise.all(pending), this.disposeGraceMs)) this.cleanupFailure = ABANDONED_CLEANUP_FAILURE;
        }
        // Scope close and settlesWithin impose the bounded cancellation grace. An abandoned call is reported by that owner.
        this.requests.clear();
        this.agent = undefined; this.check = undefined; this.session = undefined; this.delegationPrefix = "";
        this.delegated = undefined;
        this.sandbox = this.verifiedReply = undefined;
        this.descriptors.length = 0;
        this.tools.length = 0;
        if (this.cleanupFailure) throw new Error(this.cleanupFailure);
    }
}

export type WorkspaceEndpoint = Pick<SubagentExecution, "profile" | "descriptors" | "execute" | "failureReason" | "cancelRequest" | "dispose">;

/** Exact ChildProcess IPC endpoint. No network channel and no messages for deltas/progress. */
export class SubagentExecutionServer {
    private proc?: ChildProcess;
    private owner?: WorkspaceEndpoint;
    private fail?: (reason: string) => void;
    private sequence = 0;
    private ready = false;
    private busy = false;
    private readonly message = (raw: unknown): void => {
        if (typeof raw !== "string" || !raw.startsWith(WORKSPACE_MESSAGE_PREFIX)) return;
        void this.handle(raw).catch(this.failed);
    };
    private readonly failed = (error: unknown): void => { this.fail?.("Subagent workspace channel stopped: " + errorText(error)); };
    private readonly sent = (error: Error | null): void => { if (error) this.failed(error); };
    constructor(owner: WorkspaceEndpoint) { this.owner = owner; }
    attach(proc: ChildProcess, fail: (reason: string) => void): void {
        if (this.proc || !this.owner) throw new Error("Workspace channel is already attached or closed");
        this.proc = proc; this.fail = fail; proc.on("message", this.message);
    }
    private async handle(raw: string): Promise<void> {
        const owner = this.owner, proc = this.proc;
        if (!owner || !proc) return;
        const packet = decode(raw);
        // Cancellation belongs to the current request, including a reply already in flight.
        if (packet.kind === "cancel" && this.ready && packet.id === this.sequence) {
            if (this.busy) owner.cancelRequest();
            return;
        }
        if (this.busy || packet.id !== ++this.sequence) throw new Error("Out-of-order workspace request");
        this.busy = true;
        try {
            if (packet.kind === "ready" && !this.ready) {
                this.ready = true;
                proc.send(encode({ id: packet.id, ok: true, profile: owner.profile, tools: owner.descriptors }), this.sent);
            } else if (packet.kind === "tool" && this.ready) {
                const result = await owner.execute(packet.name, packet.input);
                if (owner.failureReason) { this.fail?.(owner.failureReason); return; }
                if (this.proc !== proc || !proc.connected) return;
                let encoded: string;
                try { encoded = encode({ id: packet.id, ok: true, result }); }
                catch { encoded = encode({ id: packet.id, ok: false, reason: "Tool finished but its result could not be represented within the 2 MiB IPC limit. Effects may already exist; inspect state before any retry." }); }
                proc.send(encoded, this.sent);
            } else throw new Error("Unexpected workspace request");
        } finally { this.busy = false; }
    }
    async dispose(): Promise<void> {
        this.proc?.off("message", this.message); this.proc = undefined; this.fail = undefined;
        const owner = this.owner; this.owner = undefined; await owner?.dispose();
    }
}
