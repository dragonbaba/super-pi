import { attachMutationPath, mutationPathOf } from "./path-utils.ts";
import { getProtectedWriteExecute } from "./write.ts";
import type { AgentTool, AgentToolExecutionContext } from "@super-pi/agent-core";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";

/** Wrap a ToolDefinition into an AgentTool for the core runtime. */
export function wrapToolDefinition<TDetails = unknown>(
	definition: ToolDefinition<any, TDetails>,
	ctxFactory?: (signal?: AbortSignal) => ExtensionContext,
): AgentTool<any, TDetails> {
	const protectedExecute = getProtectedWriteExecute(definition);
	return attachMutationPath<AgentTool<any, TDetails>>({
		name: definition.name,
		label: definition.label,
		description: definition.description,
		fullDescription: definition.fullDescription,
		outputSchema: definition.outputSchema,
		parameters: definition.parameters,
		get supportsManagedBackground() { return definition.supportsManagedBackground; },
		constrainedSampling: definition.constrainedSampling,
		prepareArguments: definition.prepareArguments && ctxFactory
			? (args) => definition.prepareArguments!(args, ctxFactory())
			: definition.prepareArguments,
		validateInput: definition.validateInput,
		interactionBoundary: definition.interactionBoundary,
		orchestration: definition.orchestration,
		modelOnly: definition.modelOnly,
		modelExposure: definition.modelExposure,
		executionMode: definition.executionMode,
		execute: (toolCallId, params, signal, onUpdate, context?: AgentToolExecutionContext | ExtensionContext) => {
			const nested = context && "callTool" in context ? context : undefined;
			const ctx = context && !nested ? context as ExtensionContext : ctxFactory?.(signal) as ExtensionContext;
			return (protectedExecute ?? definition.execute).call(definition, toolCallId, params, signal, onUpdate, ctx, nested);
		},
	}, mutationPathOf(definition));
}

/** Wrap multiple ToolDefinitions into AgentTools for the core runtime. */
export function wrapToolDefinitions(
	definitions: ToolDefinition<any, any>[],
	ctxFactory?: (signal?: AbortSignal) => ExtensionContext,
): AgentTool<any>[] {
	return definitions.map((definition) => wrapToolDefinition(definition, ctxFactory));
}

/**
 * Synthesize a minimal ToolDefinition from an AgentTool.
 *
 * This keeps AgentSession's internal registry definition-first even when a caller
 * provides plain AgentTool overrides that do not include prompt metadata or renderers.
 */
export function createToolDefinitionFromAgentTool(tool: AgentTool<any>): ToolDefinition<any, unknown> {
	return attachMutationPath<ToolDefinition<any, unknown>>({
		name: tool.name,
		label: tool.label,
		description: tool.description,
		fullDescription: tool.fullDescription,
		outputSchema: tool.outputSchema,
		parameters: tool.parameters as any,
		get supportsManagedBackground() { return tool.supportsManagedBackground; },
		constrainedSampling: tool.constrainedSampling,
		prepareArguments: tool.prepareArguments,
		validateInput: tool.validateInput,
		interactionBoundary: tool.interactionBoundary,
		orchestration: tool.orchestration,
		modelOnly: tool.modelOnly,
		modelExposure: tool.modelExposure,
		executionMode: tool.executionMode,
		execute: async (toolCallId, params, signal, onUpdate, _ctx, executionContext) => tool.execute(toolCallId, params, signal, onUpdate, executionContext),
	}, mutationPathOf(tool));
}
