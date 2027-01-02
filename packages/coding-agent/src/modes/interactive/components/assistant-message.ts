import type { AssistantMessage } from "@super-pi/ai";
import { Container, Markdown, type MarkdownTheme, RELEASE_COMPONENT_RENDER_CACHE, Spacer, Text } from "@super-pi/tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, markdownItalic, theme } from "../theme/theme.ts";
import { MessageCodePaint, type CodePaintQueue } from "./code-paint.ts";
import { createMarkdownTransform, streamingTransformRevision } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const ORDINARY_ABORT_MESSAGE = /^(?:aborted|(?:this |the )?(?:operation|request) (?:was )?aborted|aborted after \d+ retry attempts?)\.?$/i;
const thinkingTextColor = (text: string): string => theme.fg("thinkingText", text);

function canPaintCompletion(message: AssistantMessage | undefined, streaming: boolean): boolean {
	return !streaming && !!message && message.stopReason !== "aborted" && message.stopReason !== "error";
}

// Keep the original block position and kind on the visible child itself.
// This adds no secondary collection or extra incremental render caches.
class AssistantMarkdown extends Markdown {
	streamingSlot = -1;
}

type StreamingMarkdownSlot = {
	markdown: AssistantMarkdown;
	theme: MarkdownTheme;
	transformers: readonly MarkdownTransformer[];
};

const EMPTY_STREAMING_MARKDOWN_SLOTS: ReadonlyMap<number, StreamingMarkdownSlot> = new Map();

export interface AssistantMessageAllocationMetrics {
	updateContentCalls: number;
	contentScans: number;
	slotRecordObjects: number;
	markdownInstances: number;
	spacerInstances: number;
	textInstances: number;
	currentSpacers: number;
	spacerHwm: number;
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastTransformRevision?: string;
	private lastMessage?: AssistantMessage;
	private hasToolCalls = false;
	private isStreaming = false;
	private retried = false;
	private codePaint?: MessageCodePaint;

	enableCodePaint(queue: CodePaintQueue, repaint: (owner: AssistantMessageComponent) => void): void {
		this.codePaint = new MessageCodePaint(queue, this.markdownTheme, this, repaint);
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.codePaint?.reset(canPaintCompletion(this.lastMessage, this.isStreaming), this.markdownTheme);
	}
	private streamingMarkdownSlots = new Map<number, StreamingMarkdownSlot>();
	private nextStreamingMarkdownSlots = new Map<number, StreamingMarkdownSlot>();
	private readonly maxStreamingMarkdownSlots = 4;
	private readonly streamingSpacers: Spacer[] = [];
	private nextStreamingSpacer = 0;
	private readonly allocationMetrics: AssistantMessageAllocationMetrics | undefined;
	readonly swarmThinking: boolean;

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		allocationMetrics?: AssistantMessageAllocationMetrics,
		swarmThinking = false,
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.allocationMetrics = allocationMetrics;
		this.swarmThinking = swarmThinking;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	markRetried(): void {
		if (this.retried || this.lastMessage?.stopReason !== "error") return;
		this.retried = true;
		this.updateContent(this.lastMessage, false);
	}

	override invalidate(): void {
		this.codePaint?.refreshGrammar();
		super.invalidate();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHideThinkingBlock(hide: boolean): void {
		if (hide !== this.hideThinkingBlock) {
			this.codePaint?.reset(canPaintCompletion(this.lastMessage, this.isStreaming), this.markdownTheme);
		}
		this.hideThinkingBlock = hide;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHiddenThinkingLabel(label: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setMarkdownTheme(markdownTheme: MarkdownTheme): void {
		if (this.markdownTheme === markdownTheme) return;
		this.markdownTheme = markdownTheme;
		this.codePaint?.reset(canPaintCompletion(this.lastMessage, this.isStreaming), markdownTheme);
		this.streamingMarkdownSlots.clear();
		this.nextStreamingMarkdownSlots.clear();
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	setMarkdownTransformers(markdownTransformers: readonly MarkdownTransformer[]): void {
		if (this.markdownTransformers === markdownTransformers) return;
		this.markdownTransformers = markdownTransformers;
		this.codePaint?.reset(canPaintCompletion(this.lastMessage, this.isStreaming), this.markdownTheme);
		this.streamingMarkdownSlots.clear();
		this.nextStreamingMarkdownSlots.clear();
		if (this.lastMessage) this.updateContent(this.lastMessage);
	}

	setOutputPad(padding: number): void {
		if (this.outputPad === padding) return;
		this.outputPad = padding;
		this.streamingMarkdownSlots.clear();
		this.nextStreamingMarkdownSlots.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	override render(width: number): string[] {
		const lines = super.render(width);
		this.codePaint?.finishRender();
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		lines[0] = OSC133_ZONE_START + lines[0];
		lines[lines.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + lines[lines.length - 1];
		return lines;
	}

	private updateVisibleBlocks(message: AssistantMessage, reuseUnchanged: boolean): boolean {
		const children = this.contentContainer.children;
		let childIndex = 0;
		let hasToolCalls = false;
		if (this.allocationMetrics) this.allocationMetrics.contentScans++;
		for (let i = 0; i < message.content.length; i++) {
			const block = message.content[i];
			// Tools own no rows here, but their presence controls OSC zones.
			if (block.type === "toolCall") {
				hasToolCalls = true;
				continue;
			}
			if (block.type !== "text" && (block.type !== "thinking" || this.hideThinkingBlock)) return false;
			if (children[childIndex] instanceof Spacer) childIndex++;
			const child = children[childIndex++];
			const slot = i * 2 + (block.type === "thinking" ? 1 : 0);
			if (!(child instanceof AssistantMarkdown) || child.streamingSlot !== slot) return false;
			const text = (block.type === "text" ? block.text : block.thinking).trim();
			if (!text) return false;
			child.setText(text, reuseUnchanged);
		}
		if (childIndex !== children.length) return false;
		this.hasToolCalls = hasToolCalls;
		return true;
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		if (this.codePaint && (isStreaming !== this.isStreaming || (!isStreaming && message !== this.lastMessage))) {
			this.codePaint.reset(canPaintCompletion(message, isStreaming), this.markdownTheme);
		}
		if (this.allocationMetrics) this.allocationMetrics.updateContentCalls++;
		const revision = isStreaming ? streamingTransformRevision(this.markdownTransformers) : undefined;
		const reuseUnchanged = revision !== undefined && revision === this.lastTransformRevision;
		this.lastTransformRevision = revision;
		if (
			isStreaming && this.isStreaming && this.streamingMarkdownSlots.size > 0 &&
			(message.stopReason === "stop" || message.stopReason === "pending") && this.updateVisibleBlocks(message, reuseUnchanged)
		) {
			this.lastMessage = message;
			return;
		}
		const reusableMarkdownSlots = isStreaming && this.isStreaming
			? this.streamingMarkdownSlots
			: EMPTY_STREAMING_MARKDOWN_SLOTS;
		const nextMarkdownSlots = this.nextStreamingMarkdownSlots;
		nextMarkdownSlots.clear();
		this.lastMessage = message;
		this.isStreaming = isStreaming;
		this.nextStreamingSpacer = 0;

		// Clear content container
		this.contentContainer.children.length = 0;

		let hasVisibleContent = false;
		let hasToolCalls = false;
		const suppressThinking = this.swarmThinking && this.hideThinkingBlock;
		if (this.allocationMetrics) this.allocationMetrics.contentScans++;
		let spacerBeforeNext = true;
		// Defer spacing until the next visible block. Hidden tools and whitespace
		// never require a look-ahead scan or a trailing blank line.
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "toolCall") {
				hasToolCalls = true;
			} else if (content.type === "text") {
				const text = content.text.trim();
				if (!text) continue;
				if (spacerBeforeNext) this.contentContainer.addChild(this.acquireStreamingSpacer());
				spacerBeforeNext = false;
				hasVisibleContent = true;
				const slot = i * 2;
				const reusable = reusableMarkdownSlots.get(slot);
				let markdown: AssistantMarkdown;
				if (reusable && reusable.theme === this.markdownTheme && reusable.transformers === this.markdownTransformers) {
					markdown = reusable.markdown;
					markdown.setText(text, reuseUnchanged);
				} else {
					if (this.allocationMetrics) this.allocationMetrics.markdownInstances++;
					markdown = new AssistantMarkdown(text, this.outputPad, 0, this.markdownTheme, undefined, {
						transform: createMarkdownTransform("assistant", this.isStreaming, this.markdownTransformers),
						highlightCode: this.codePaint?.highlight,
						incrementalRenderCache: this.isStreaming && nextMarkdownSlots.size < this.maxStreamingMarkdownSlots,
						resizeRenderCache: !this.isStreaming && nextMarkdownSlots.size < this.maxStreamingMarkdownSlots,
					});
				}
				if (nextMarkdownSlots.size < this.maxStreamingMarkdownSlots) {
					if (reusable) nextMarkdownSlots.set(slot, reusable);
					else {
						if (this.allocationMetrics) this.allocationMetrics.slotRecordObjects++;
						nextMarkdownSlots.set(slot, {
							markdown,
							theme: this.markdownTheme,
							transformers: this.markdownTransformers,
						});
					}
				}
				markdown.streamingSlot = slot;
				this.contentContainer.addChild(markdown);
			} else if (!suppressThinking && content.type === "thinking") {
				let thinkingText = "";
				for (; i < message.content.length; i++) {
					const thinkingContent = message.content[i];
					if (thinkingContent.type !== "thinking") {
						break;
					}
					const thinking = thinkingContent.thinking.trim();
					if (thinking) {
						if (thinkingText) thinkingText += "\n\n";
						thinkingText += thinking;
					}
				}
				i--;

				if (!thinkingText) {
					continue;
				}

				if (spacerBeforeNext) this.contentContainer.addChild(this.acquireStreamingSpacer());
				spacerBeforeNext = true;
				hasVisibleContent = true;
				if (this.hideThinkingBlock) {
					// Show one static label for each run of thinking blocks when hidden.
					if (this.allocationMetrics) this.allocationMetrics.textInstances++;
					this.contentContainer.addChild(
						new Text(theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel)), this.outputPad, 0),
					);
				} else {
					// Render each run of thinking blocks as one Markdown section.
					const slot = i * 2 + 1;
					const reusable = reusableMarkdownSlots.get(slot);
					let markdown: AssistantMarkdown;
					if (reusable && reusable.theme === this.markdownTheme && reusable.transformers === this.markdownTransformers) {
						markdown = reusable.markdown;
						markdown.setText(thinkingText, reuseUnchanged);
					} else {
						if (this.allocationMetrics) this.allocationMetrics.markdownInstances++;
						markdown = new AssistantMarkdown(
							thinkingText,
							this.outputPad,
							0,
							this.markdownTheme,
							{
								color: thinkingTextColor,
								italic: true,
								stableAnsi: this.markdownTheme.italic === markdownItalic,
							},
							{
								transform: createMarkdownTransform(
									"assistant-thinking",
									this.isStreaming,
									this.markdownTransformers,
								),
								highlightCode: this.codePaint?.highlight,
								incrementalRenderCache: this.isStreaming && nextMarkdownSlots.size < this.maxStreamingMarkdownSlots,
								resizeRenderCache: !this.isStreaming && nextMarkdownSlots.size < this.maxStreamingMarkdownSlots,
							},
						);
					}
					if (nextMarkdownSlots.size < this.maxStreamingMarkdownSlots) {
						if (reusable) nextMarkdownSlots.set(slot, reusable);
						else {
							if (this.allocationMetrics) this.allocationMetrics.slotRecordObjects++;
							nextMarkdownSlots.set(slot, {
								markdown,
								theme: this.markdownTheme,
								transformers: this.markdownTransformers,
							});
						}
					}
					markdown.streamingSlot = slot;
					this.contentContainer.addChild(markdown);
				}
			}
		}

		// Check if incomplete/failed - show after partial content.
		// Tool cards own execution failures. The assistant owns the turn's stop notice.
		// Length stops can happen before a tool call is complete, so surface them here too.
		if (isStreaming) {
			const previousSlots = this.streamingMarkdownSlots;
			this.streamingMarkdownSlots = nextMarkdownSlots;
			this.nextStreamingMarkdownSlots = previousSlots;
			this.nextStreamingMarkdownSlots.clear();
		} else {
			this.streamingMarkdownSlots.clear();
			this.nextStreamingMarkdownSlots.clear();
		}
		this.hasToolCalls = hasToolCalls;
		if (message.stopReason === "length") {
			if (this.allocationMetrics) {
				this.allocationMetrics.textInstances++;
			}
			this.contentContainer.addChild(this.acquireStreamingSpacer());
			this.contentContainer.addChild(
				new Text(theme.fg("error", "Response was truncated before completion."), this.outputPad, 0),
			);
		} else if (message.stopReason === "aborted") {
			if (this.allocationMetrics) {
				this.allocationMetrics.textInstances++;
			}
			this.contentContainer.addChild(this.acquireStreamingSpacer());
			const reason = message.errorMessage;
			let notice = theme.fg("muted", "Operation aborted");
			if (reason && !ORDINARY_ABORT_MESSAGE.test(reason)) notice += "\n" + theme.fg("error", reason);
			this.contentContainer.addChild(new Text(notice, this.outputPad, 0));
		} else if (message.stopReason === "error" && (!this.retried || hasVisibleContent)) {
			const errorMsg = message.errorMessage || "Unknown error";
			if (this.allocationMetrics) {
				this.allocationMetrics.textInstances++;
			}
			this.contentContainer.addChild(this.acquireStreamingSpacer());
			const notice = this.retried ? theme.fg("muted", "Interrupted response") : theme.fg("error", `Error: ${errorMsg}`);
			this.contentContainer.addChild(new Text(notice, this.outputPad, 0));
		}
		this.streamingSpacers.length = this.nextStreamingSpacer;
		if (this.allocationMetrics) this.allocationMetrics.currentSpacers = this.nextStreamingSpacer;
	}

	private acquireStreamingSpacer(): Spacer {
		const index = this.nextStreamingSpacer++;
		let spacer = this.streamingSpacers[index];
		if (!spacer) {
			spacer = new Spacer(1);
			this.streamingSpacers[index] = spacer;
			if (this.allocationMetrics) this.allocationMetrics.spacerInstances++;
		}
		if (this.allocationMetrics && this.nextStreamingSpacer > this.allocationMetrics.spacerHwm) {
			this.allocationMetrics.spacerHwm = this.nextStreamingSpacer;
		}
		return spacer;
	}
}
