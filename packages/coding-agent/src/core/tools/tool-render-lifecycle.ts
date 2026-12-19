import type { ToolRenderers, ToolResultRenderer } from "../extensions/types.ts";

// Source-loaded extensions and the compiled host may use different module instances.
const BORROWED_RESULT = Symbol.for("pi.tool-render.borrowed-result.v1");

/** Opt in for this exact callback only. Read result and options synchronously,
 * without mutating or storing either wrapper. Context remains a snapshot. */
export function borrowResultInputs<TDetails = unknown, TState = any, TArgs = any>(
	renderer: ToolResultRenderer<TDetails, TState, TArgs>,
): ToolResultRenderer<TDetails, TState, TArgs> {
	Object.defineProperty(renderer, BORROWED_RESULT, { value: true });
	return renderer;
}

export function borrowsResultInputs(renderer: ToolRenderers["renderResult"]): boolean {
	return !!renderer && Object.hasOwn(renderer, BORROWED_RESULT);
}

/** Host-only generation used to reject asynchronous render work from a released tool owner. */
export const TOOL_RENDER_LIFECYCLE_GENERATION = Symbol("tool-render-lifecycle-generation");

/** Cache-only release hook shared with bundled renderers loaded in separate module scopes. */
export const RELEASE_TOOL_RENDER_DERIVED_STATE = Symbol.for("pi.tool-render.release-derived-state.v1");

export type ToolRenderLifecycleState = {
	[TOOL_RENDER_LIFECYCLE_GENERATION]?: number;
	[RELEASE_TOOL_RENDER_DERIVED_STATE]?: (state: unknown) => void;
};
