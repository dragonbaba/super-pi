// Cold invocation binding: execution uses the path the native policy actually checked.
import type { SearchToolScope } from "../../utils/tools-manager.ts";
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
// Bounded cold out-of-band exclusions (max 256); owners release in finally, consumers delete synchronously on entry.
const MAX_SEARCH_EXCLUSIONS = 256;
const searchExclusions = new Map<string, SearchExclusionBinding>();
export interface SearchExclusionBinding {
    readonly first: string;
    readonly second?: string;
}
export function bindSearchExclusions(toolCallId: string, first: string, second?: string): void {
    if (typeof toolCallId !== "string" || !toolCallId || typeof first !== "string" || !first
        || second !== undefined && (typeof second !== "string" || !second))
        throw new Error("[POLICY_BLOCKED] Invalid search exclusion binding");
    if (searchExclusions.has(toolCallId)) throw new Error("[POLICY_BLOCKED] Duplicate search exclusion binding");
    if (searchExclusions.size >= MAX_SEARCH_EXCLUSIONS) throw new Error("[POLICY_BLOCKED] Search exclusion binding capacity reached");
    searchExclusions.set(toolCallId, Object.freeze(second === undefined ? { first } : { first, second }));
}
export function consumeSearchExclusions(toolCallId: string): SearchExclusionBinding | undefined {
    const binding = searchExclusions.get(toolCallId);
    if (binding !== undefined) searchExclusions.delete(toolCallId);
    return binding;
}
export function releaseSearchExclusions(toolCallId: string): void {
    searchExclusions.delete(toolCallId);
}
