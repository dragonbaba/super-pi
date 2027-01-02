import type { MarkdownTransformContext, MarkdownTransformer } from "../../../core/extensions/types.ts";

// Only built-ins whose other inputs invalidate Markdown (width and theme)
// may opt in. Extension chains can consult arbitrary mutable state.
export const streamingRevision = Symbol("streamingRevision");
type VersionedTransformer = MarkdownTransformer & { [streamingRevision]?: () => string };

export function streamingTransformRevision(transformers: readonly MarkdownTransformer[]): string | undefined {
	if (transformers.length === 0) return "";
	if (transformers.length !== 1) return undefined;
	return (transformers[0] as VersionedTransformer)[streamingRevision]?.();
}

export function createMarkdownTransform(
	messageType: MarkdownTransformContext["messageType"],
	isStreaming: boolean,
	transformers: readonly MarkdownTransformer[],
): (markdown: string, availableWidth: number) => string {
	return (markdown, availableWidth) =>
		applyMarkdownTransformers(markdown, { messageType, isStreaming, availableWidth }, transformers);
}

function applyMarkdownTransformers(
	markdown: string,
	context: MarkdownTransformContext,
	transformers: readonly MarkdownTransformer[],
): string {
	let transformedMarkdown = markdown;
	for (const transformer of transformers) {
		try {
			const transformed = transformer(transformedMarkdown, context);
			if (typeof transformed === "string") {
				transformedMarkdown = transformed;
			}
		} catch {
			// Keep the current Markdown and continue with the next transformer.
		}
	}
	return transformedMarkdown;
}
