import type { ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import type { Agent, AgentEvent, AgentTool, NestedToolResultMessage } from "@super-pi/agent-core";
import type { ToolDefinition } from "../extensions/types.ts";
import type { SessionPermissionMode } from "../permission-mode.ts";
import { assertPermissionMode } from "../permission-mode.ts";
import { resolveReadPathAsync, resolveToCwd } from "../tools/path-utils.ts";
import { getAgentDir, getConfigDir } from "../../config.ts";
import { canonicalizeProspectivePath } from "./protected-path-policy.ts";
import { fileMutationItem, fileMutationItemCount, fileMutationItemOperation, isFileMutationOperation } from "./file-mutation-input.ts";
import { bindSearchExclusions, releaseSearchExclusions } from "./tool-path-authorization.ts";
import { assertCheckpointJson } from "../tasks/checkpoints.ts";
import { resolveToolPath } from "./file-path.ts";
import type { TSchema } from "typebox";
import { createHash, randomUUID } from "node:crypto";
import type { ReadonlySessionManager } from "../session-manager.ts";
import { parseFileResultReference } from "./file-result-protocol.ts";

export const WORKSPACE_MESSAGE_PREFIX = "sp-workspace-v1:";
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
const WORKSPACE_TOOLS = new Set(["read", "ast_search", "grep", "find", "ls", "write", "edit", "copy", "delete", "move", "file_batch", "file_result", "bash", "powershell"]);
const FILE_TOOLS = new Set(["read", "ast_search", "grep", "find", "ls", "write", "edit", "copy", "delete", "move", "file_batch"]);
const READ_TOOLS = new Set(["read", "ast_search", "grep", "find", "ls"]);
const SEARCH_TOOLS = new Set(["grep", "find", "ls"]);
const READY_TIMEOUT_MS = 30_000;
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
function observeRejection(): void {}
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
interface Descriptor { name: string; label: string; description: string; parameters: ToolDefinition["parameters"]; }
export interface SubagentExecutionProfile {
    mode: SessionPermissionMode;
    workspace: string;
    directories: readonly string[];
    generation: number;
    cwd: string;
    writable: boolean;
}
export interface SubagentExecutionOptions {
    profile: SubagentExecutionProfile;
    toolCallId: string;
    tools: readonly string[];
    signal: AbortSignal;
    assertCurrent(): void;
    agentDir?: string;
}
export type OpenSubagentExecution = (options: SubagentExecutionOptions) => SubagentExecution;

/** Shared upper bound for parent-routed tools. The parent still authorizes every actual invocation. */
export function allowsDelegatedTool(name: string, mode: SessionPermissionMode, writable: boolean): boolean {
    if (!WORKSPACE_TOOLS.has(name) || !writable && !READ_TOOLS.has(name) && name !== "file_result") return false;
    return name !== "bash" || mode !== "read-only" && mode !== "sandbox-write";
}

function encode(packet: unknown): string {
    assertCheckpointJson(packet, MAX_MESSAGE_BYTES, true);
    const json = JSON.stringify(packet);
    if (Buffer.byteLength(json) > MAX_MESSAGE_BYTES) throw new Error("Subagent workspace message exceeds 2 MiB");
    return WORKSPACE_MESSAGE_PREFIX + json;
}
function decode(raw: string): any {
    if (Buffer.byteLength(raw) > MAX_MESSAGE_BYTES + WORKSPACE_MESSAGE_PREFIX.length) throw new Error("Oversized subagent workspace message");
    const packet = JSON.parse(raw.slice(WORKSPACE_MESSAGE_PREFIX.length));
    if (!packet || !Number.isSafeInteger(packet.id) || packet.id < 1) throw new Error("Invalid subagent workspace sequence");
    return packet;
}
function errorText(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 4096); }
function observeToolEvent(_event: AgentEvent): void { /* Completion is returned to the task, never to a parent provider turn. */ }

/** One task owns one active request. Every request reuses the native dispatcher and releases its scope. */
export class SubagentExecution {
    readonly profile: SubagentExecutionProfile;
    readonly descriptors: Descriptor[] = [];
    private agent?: Agent;
    private check?: () => void;
    private scope?: NestedToolDispatch;
    private pending?: Promise<NestedToolResultMessage>;
    private requestController?: AbortController;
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
        const requestController = this.requestController;
        this.requestController = undefined;
        requestController?.abort();
        void this.scope?.close();
    };
    failureReason?: string;
    constructor(agent: Agent, definitions: ReadonlyMap<string, ToolDefinition>, tools: ReadonlyMap<string, AgentTool>, options: SubagentExecutionOptions, session?: ReadonlySessionManager) {
        options.assertCurrent(); options.signal.throwIfAborted();
        this.agent = agent; this.check = options.assertCurrent; this.profile = options.profile;
        this.parentSignal = options.signal; this.session = session;
        this.authPath = join(getConfigDir(options.agentDir ?? getAgentDir()), "auth.json");
        this.authRaw = normalizeAuthKey(this.authPath);
        const parentId = options.toolCallId.length <= 128 ? options.toolCallId : createHash("sha256").update(options.toolCallId).digest("hex");
        this.delegationPrefix = `${parentId}:delegated:${randomUUID()}:`;
        for (const name of options.tools) {
            if (!allowsDelegatedTool(name, options.profile.mode, options.profile.writable)) continue;
            const definition = definitions.get(name);
            const tool = tools.get(name);
            if (!definition || !tool) throw new Error(`Parent tool is unavailable: ${name}`);
            this.tools.push(tool);
            this.descriptors.push({ name, label: definition.label, description: name === "file_result"
                ? "Page only outcomes executed for this delegated task while its parent owner is active. Cannot query unrelated parent records, read files or restore file versions."
                : definition.description, parameters: definition.parameters });
        }
        this.parentSignal.addEventListener("abort", this.revoke, { once: true });
    }
    execute(name: string, input: unknown): Promise<NestedToolResultMessage> {
        if (!this.agent || !this.check || this.pending) throw new Error("Subagent execution is closed or already busy");
        this.check(); this.controller.signal.throwIfAborted();
        if (!this.descriptors.some(tool => tool.name === name)) throw new Error("Tool is outside the delegated profile: " + name);
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected tool arguments object");
        const args = { ...input } as Record<string, any>;
        // Only structured path fields change base. Shell source is passed through unchanged.
        if (name === "file_result") this.assertOwnResult(args.ref);
        else if (name === "bash" || name === "powershell") {
            // Child profiles do not expose tasks controls. Preserve that existing background admission rule.
            if (args.background === true) throw new Error("Subagent shells require foreground execution; the child has no shell task-management tools");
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
        const requestController = new AbortController();
        const scope = this.agent.createDelegatedToolDispatch(parentCallId, this.controller.signal, observeToolEvent, this.tools);
        this.requestController = requestController;
        this.scope = scope;
        this.pending = this.run(name, args, scope, nestedToolCallId, requestController);
        return this.pending;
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
    private async run(name: string, args: Record<string, unknown>, scope: NestedToolDispatch, toolCallId: string, requestController: AbortController): Promise<NestedToolResultMessage> {
        let exclusionBound = false;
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
            const result = await scope.callTool(name, args, { allowFailure: true });
            if (result.isError) {
                for (const part of result.content) if (part.type === "text" &&
                    (part.text.includes("[EXTERNAL_FILE_WRITE_BLOCKED]") || part.text.includes("[APPROVAL_REQUIRED]"))) {
                    this.failureReason = part.text.slice(0, 4096); this.controller.abort();
                }
            }
            return result;
        } finally {
            if (exclusionBound) releaseSearchExclusions(toolCallId);
            await scope.close();
            if (scope.abandonedCalls) this.cleanupFailure = ABANDONED_CLEANUP_FAILURE;
            if (this.scope === scope) {
                this.scope = undefined;
                this.pending = undefined;
            }
            if (this.requestController === requestController) this.requestController = undefined;
        }
    }
    cancelRequest(): void {
        this.requestController?.abort();
        void this.scope?.close();
    }
    async dispose(): Promise<void> {
        const pending = this.pending;
        const scope = this.scope;
        this.parentSignal.removeEventListener("abort", this.revoke);
        this.revoke();
        await scope?.close();
        if (scope?.abandonedCalls) this.cleanupFailure = ABANDONED_CLEANUP_FAILURE;
        if (pending && !(await settlesWithin(pending, this.disposeGraceMs))) {
            void pending.catch(observeRejection);
            this.cleanupFailure ??= ABANDONED_CLEANUP_FAILURE;
        }
        // Scope close and settlesWithin impose the bounded cancellation grace. An abandoned call is reported by that owner.
        this.requestController = undefined;
        this.agent = undefined; this.check = undefined; this.scope = undefined; this.pending = undefined; this.session = undefined; this.delegationPrefix = "";
        this.descriptors.length = 0;
        this.tools.length = 0;
        if (this.cleanupFailure) throw new Error(this.cleanupFailure);
    }
}

/** Exact ChildProcess IPC endpoint. No network channel and no messages for deltas/progress. */
export class SubagentExecutionServer {
    private proc?: ChildProcess;
    private owner?: SubagentExecution;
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
    constructor(owner: SubagentExecution) { this.owner = owner; }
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

/** Child runtime installs these proxies instead of local files, tasks or another isolation owner. */
export class SubagentParentClient {
    profile!: SubagentExecutionProfile;
    private descriptors: Descriptor[] = [];
    private sequence = 0;
    private resolve?: (packet: any) => void;
    private reject?: (error: Error) => void;
    private timer?: ReturnType<typeof setTimeout>;
    private failure?: Error;
    private signal?: AbortSignal;
    private cancelling = false;
    private readonly message = (raw: unknown): void => {
        if (typeof raw !== "string" || !raw.startsWith(WORKSPACE_MESSAGE_PREFIX)) return;
        try {
            const packet = decode(raw);
            if (!this.resolve || packet.id !== this.sequence || typeof packet.ok !== "boolean") throw new Error("Invalid parent workspace reply");
            const resolve = this.resolve, reject = this.reject!; this.clear();
            // Native completion/interrupt receipts remain authoritative even after cancellation.
            if (packet.ok) resolve(packet); else reject(new Error(packet.reason));
        } catch (error) { this.stop(new Error(errorText(error))); }
    };
    private readonly disconnected = (): void => { this.stop(new Error("Parent workspace channel disconnected; local execution is unavailable")); };
    private readonly aborted = (): void => {
        if (!this.resolve || this.cancelling) return;
        this.cancelling = true;
        try {
            if (!process.connected || !process.send) throw new Error("Parent workspace channel is unavailable");
            process.send(encode({ id: this.sequence, kind: "cancel" }), this.sent);
        } catch (error) { this.stop(new Error(errorText(error))); }
        // Keep the pending result until the parent has joined the bounded native cleanup.
    };
    private readonly sent = (error: Error | null): void => { if (error) this.stop(error); };
    constructor() { process.on("message", this.message); process.on("disconnect", this.disconnected); }
    async initialize(): Promise<void> {
        const packet = await this.request("ready");
        assertPermissionMode(packet.profile?.mode);
        if (!Array.isArray(packet.tools) || packet.tools.length > WORKSPACE_TOOLS.size || typeof packet.profile.cwd !== "string") throw new Error("Invalid parent execution profile");
        this.profile = packet.profile; this.descriptors = packet.tools;
    }
    definitions(): Record<string, ToolDefinition> {
        const output: Record<string, ToolDefinition> = {};
        for (const descriptor of this.descriptors) {
            const name = descriptor.name;
            if (!WORKSPACE_TOOLS.has(name)) throw new Error("Unexpected delegated tool: " + name);
            output[name] = { ...descriptor, execute: async (_id, args, signal) => {
                const packet = await this.request("tool", { name, input: args }, signal);
                const result = packet.result as NestedToolResultMessage;
                return { content: result.content, details: result.details, isError: result.isError };
            } };
        }
        return output;
    }
    private request(kind: "ready" | "tool", fields?: object, signal?: AbortSignal): Promise<any> {
        if (this.failure) return Promise.reject(this.failure);
        if (this.resolve) return Promise.reject(new Error("A delegated workspace request is already pending"));
        signal?.throwIfAborted();
        const encoded = encode({ id: this.sequence + 1, kind, ...fields });
        this.sequence++;
        return new Promise((resolve, reject) => {
            this.resolve = resolve; this.reject = reject; this.signal = signal;
            signal?.addEventListener("abort", this.aborted, { once: true });
            // Only initialization has a client deadline; tool requests await the parent's decision.
            if (kind === "ready") this.timer = setTimeout(SubagentParentClient.timeout, READY_TIMEOUT_MS, this);
            try {
                if (!process.connected || !process.send) throw new Error("Parent workspace channel is unavailable");
                process.send(encoded, this.sent);
            } catch (error) { this.stop(new Error(errorText(error))); }
        });
    }
    private static timeout(client: SubagentParentClient): void { client.stop(new Error("Parent execution initialization timed out")); }
    private clear(): void {
        if (this.timer) clearTimeout(this.timer); this.timer = undefined;
        this.signal?.removeEventListener("abort", this.aborted); this.signal = undefined;
        this.cancelling = false;
        this.resolve = undefined; this.reject = undefined;
    }
    private stop(error: Error): void { this.failure ??= error; const reject = this.reject; this.clear(); reject?.(this.failure); }
    dispose(): void {
        this.stop(new Error("Parent execution client closed"));
        process.off("message", this.message); process.off("disconnect", this.disconnected); this.descriptors.length = 0;
    }
}
