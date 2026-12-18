// Cold invocation binding: execution uses the path the native policy actually checked.
import type { SearchToolScope } from "../../utils/tools-manager.ts";
import { MAX_SEARCH_EXCLUSIONS_PER_CALL } from "../sandbox/mxc-file-limits.mjs";
const AUTHORIZED_PATH = Symbol.for("pi.native-permission.tool-path.v1");
const CONSUMED: PropertyDescriptor = Object.freeze({ configurable: true, enumerable: false, writable: false, value: undefined });
export interface AuthorizedPath {
    tool: string; id: string; raw: unknown; canonical: string; assertCurrent(): void;
    scope?: Readonly<SearchToolScope>;
    spelling?: string;
}
export function attachToolPath(input: object & { path?: unknown }, tool: string, id: string, canonical: string, assertCurrent: () => void, scope?: SearchToolScope, spelling?: string): void {
    Object.defineProperty(input, AUTHORIZED_PATH, { configurable: true, enumerable: false, writable: false,
        value: Object.freeze({ tool, id, raw: input.path, canonical, assertCurrent, spelling, scope: scope ? Object.freeze(scope) : undefined }) });
}
export function consumeToolPath(input: object & { path?: unknown }, tool: string, id: string): string | undefined {
    return consumeToolPathBinding(input, tool, id)?.canonical;
}
export function consumeToolPathBinding(input: object & { path?: unknown }, tool: string, id: string): AuthorizedPath | undefined {
    return checkedPath(input, tool, id, true);
}
// Ledger lookup must use the same target, leaving the grant for execution on a miss.
export function peekToolPathBinding(input: object & { path?: unknown }, tool: string, id: string): AuthorizedPath | undefined {
    return checkedPath(input, tool, id, false);
}
function checkedPath(input: object & { path?: unknown }, tool: string, id: string, consume: boolean): AuthorizedPath | undefined {
    const grant = (input as { [AUTHORIZED_PATH]?: AuthorizedPath })[AUTHORIZED_PATH];
    if (!grant) return undefined;
    if (consume) Object.defineProperty(input, AUTHORIZED_PATH, CONSUMED);
    grant.assertCurrent();
    if (grant.tool !== tool || grant.id !== id || grant.raw !== input.path) throw new Error("[POLICY_BLOCKED] Authorized tool path changed");
    return grant;
}
// Bounded cold out-of-band exclusions: id-scoped (max 256) for subagent relay, WeakMap-scoped for policy grants.
const MAX_SEARCH_EXCLUSIONS = 256;
const IGNORE_EXCLUSION_CASE = process.platform === "win32";
const idExclusions = new Map<string, readonly string[]>();
interface PolicySearchExclusions {
    readonly toolCallId: string;
    readonly paths: readonly string[];
    assertCurrent(): void;
}
const policyExclusions = new WeakMap<object, PolicySearchExclusions>();
export function bindSearchExclusions(toolCallId: string, first: string, second?: string): void {
    if (typeof toolCallId !== "string" || !toolCallId || typeof first !== "string" || !first || first.includes("\0")
        || second !== undefined && (typeof second !== "string" || !second || second.includes("\0")))
        throw new Error("[POLICY_BLOCKED] Invalid search exclusion binding");
    if (idExclusions.has(toolCallId)) throw new Error("[POLICY_BLOCKED] Duplicate search exclusion binding");
    if (idExclusions.size >= MAX_SEARCH_EXCLUSIONS) throw new Error("[POLICY_BLOCKED] Search exclusion binding capacity reached");
    idExclusions.set(toolCallId, Object.freeze(second === undefined ? [first] : [first, second]));
}
export function attachSearchExclusions(input: object, toolCallId: string, paths: readonly string[], assertCurrent: () => void): void {
    if (paths.length === 0) {
        policyExclusions.delete(input);
        return;
    }
    if (typeof toolCallId !== "string" || !toolCallId || paths.length > MAX_SEARCH_EXCLUSIONS_PER_CALL || typeof assertCurrent !== "function")
        throw new Error("[POLICY_BLOCKED] Invalid search exclusion binding");
    for (let index = 0; index < paths.length; index++) {
        const entry = paths[index];
        if (typeof entry !== "string" || !entry || entry.includes("\0"))
            throw new Error("[POLICY_BLOCKED] Invalid search exclusion binding");
    }
    policyExclusions.set(input, Object.freeze({ toolCallId, paths: Object.freeze(paths.slice()), assertCurrent }));
}
export function consumeSearchExclusions(toolCallId: string, input?: object): readonly string[] | undefined {
    const bound = idExclusions.get(toolCallId);
    if (bound !== undefined) idExclusions.delete(toolCallId);
    let attached: PolicySearchExclusions | undefined;
    if (input !== undefined && input !== null && typeof input === "object") {
        attached = policyExclusions.get(input);
        if (attached !== undefined) {
            policyExclusions.delete(input);
            if (attached.toolCallId !== toolCallId) throw new Error("[POLICY_BLOCKED] Authorized search exclusions changed");
            attached.assertCurrent();
        }
    }
    if (bound === undefined) return attached?.paths;
    if (attached === undefined) return bound;
    const merged: string[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < bound.length; index++) {
        const entry = bound[index]!;
        const key = IGNORE_EXCLUSION_CASE ? entry.toLowerCase() : entry;
        if (!seen.has(key)) { seen.add(key); merged.push(entry); }
    }
    for (let index = 0; index < attached.paths.length; index++) {
        const entry = attached.paths[index]!;
        const key = IGNORE_EXCLUSION_CASE ? entry.toLowerCase() : entry;
        if (!seen.has(key)) {
            if (merged.length >= MAX_SEARCH_EXCLUSIONS_PER_CALL) throw new Error("[POLICY_BLOCKED] Search exclusion binding capacity reached");
            seen.add(key); merged.push(entry);
        }
    }
    return Object.freeze(merged);
}
export function releaseSearchExclusions(toolCallId: string): void {
    idExclusions.delete(toolCallId);
}
