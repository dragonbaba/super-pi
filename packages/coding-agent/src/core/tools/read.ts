import { borrowResultInputs } from "./tool-render-lifecycle.ts";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, relative, resolve as resolvePath, sep } from "node:path";
import { formatReadImageHeader, formatReadPathNotice } from "@super-pi/agent-core/path-spellings";
import type { AgentTool } from "@super-pi/agent-core";
import type { Api, ImageContent, InputContent, Model, TextContent } from "@super-pi/ai";
import { Text } from "@super-pi/tui";
import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile } from "fs/promises";
import { type Static, Type } from "typebox";
import { getReadmePath } from "../../config.ts";
import { keyHint, keyText } from "../../modes/interactive/components/keybinding-hints.ts";
import { getLanguageFromPath, highlightCode, type Theme } from "../../modes/interactive/theme/theme.ts";
import { processImage } from "../../utils/image-process.ts";
import { processedImage } from "../../utils/processed-image.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import { formatPathRelativeToCwdOrAbsolute } from "../../utils/paths.ts";
import type { ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { checkPathSignal, probeToolPath, resolveReadPathAsync, resolveToCwd } from "./path-utils.ts";
import { previewWindow, truncatedReadNotice, windowReadNotice } from "../files/read-range.ts";
import { fingerprintRead, READ_SMALL_FILE_BYTES, READ_WINDOW_BYTES } from "./read-window.ts";
import { consumeToolPathBinding } from "../files/tool-path-authorization.ts";
import { ReadCursorError, readSmallFileIfStable, rejectBinaryTextRead, readWindow, formatReadWindowText, type ReadWindowResult } from "./read-window.ts";
import { READ_EVIDENCE_CAPTURE, MUTATION_READ_SOURCE, attachReadIdentity, createValidatedReadIdentity, type ValidatedReadIdentity } from "./read-window.ts";
import { getTextOutput, renderToolPath, replaceTabs, str } from "./render-utils.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";

const readSchema = Type.Object({
	preview: Type.Optional(Type.Boolean({ description: "Check the planned range only, without content or edit evidence." })),
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
	cursor: Type.Optional(Type.String({ description: "Large-file continuation cursor returned by read; reuse the same path, omit offset" })),
});

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
	guidelines: ["Use read for reliable source text and the file revision needed by edits. Read small files whole and enough contiguous context in large files. Shell is suitable for searches, counts or several snippets; it does not issue native revisions. Reuse unchanged reads and your own clean committed versions; reread after conflict, eviction or unavailable continuation."],
} as const;

export type ReadToolInput = Static<typeof readSchema>;

export interface ReadToolDetails {
	notice?: string;
	preview?: boolean;
	verificationDigest?: string;
	truncation?: TruncationResult;
	window?: Omit<ReadWindowResult, "text">;
}

interface CompactReadClassification {
	kind: "docs" | "resource" | "skill";
	label: string;
}

const COMPACT_RESOURCE_FILE_NAMES = new Set(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 */
export interface ReadOperations {
	/** Read file contents as a Buffer */
	readFile: (absolutePath: string) => Promise<Buffer>;
	/** Check if file is readable (throw if not) */
	access: (absolutePath: string) => Promise<void>;
	/** Detect image MIME type, return null or undefined for non-images */
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
}

const defaultReadOperations: ReadOperations = {
	readFile: (path) => fsReadFile(path),
	access: (path) => fsAccess(path, constants.R_OK),
	detectImageMimeType: detectSupportedImageMimeTypeFromFile,
};

export interface ReadToolOptions {
	/** Only the host can identify its verification dispatch. */
	isVerification?: (id: string) => boolean;
	/** Whether to auto-resize images to 2000x2000 max. Default: true */
	autoResizeImages?: boolean;
	/** Custom operations for file reading. Default: local filesystem */
	operations?: ReadOperations;
}

type ReadRenderArgs = { path?: string; file_path?: string; offset?: number; limit?: number; preview?: boolean };

function formatReadLineRange(args: ReadRenderArgs | undefined, theme: Theme): string {
	const preview = args?.preview ? theme.fg("muted", " (range only)") : "";
	if (args?.offset === undefined && args?.limit === undefined) return preview;
	const startLine = args.offset ?? 1;
	const endLine = args.limit !== undefined ? startLine + args.limit - 1 : "";
	const overflow = args.limit !== undefined && args.limit > DEFAULT_MAX_LINES
		? ` (lines ${startLine + DEFAULT_MAX_LINES}-${endLine} exceed one page)` : "";
	return theme.fg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}${overflow}`) + preview;
}

function formatReadCall(args: ReadRenderArgs | undefined, theme: Theme, cwd: string): string {
	const pathDisplay = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	return `${theme.fg("toolTitle", theme.bold("read"))} ${pathDisplay}${formatReadLineRange(args, theme)}`;
}

function trimTrailingEmptyLines(lines: string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") {
		end--;
	}
	return lines.slice(0, end);
}

function getNonVisionImageNote(model: Model<Api> | undefined): string | undefined {
	if (!model || model.input.includes("image")) {
		return undefined;
	}
	return "[Current model does not support images. The image will be omitted from this request.]";
}

function toPosixPath(filePath: string): string {
	return filePath.split(sep).join("/");
}

function getPiDocsClassification(absolutePath: string): CompactReadClassification | undefined {
	const packageRoot = dirname(getReadmePath());
	const relativePath = relative(resolvePath(packageRoot), resolvePath(absolutePath));
	if (
		relativePath === "" ||
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	) {
		return undefined;
	}

	const label = toPosixPath(relativePath);
	if (label === "README.md" || label.startsWith("docs/") || label.startsWith("examples/")) {
		return { kind: "docs", label };
	}
	return undefined;
}

function getCompactReadClassification(
	args: ReadRenderArgs | undefined,
	cwd: string,
): CompactReadClassification | undefined {
	const rawPath = str(args?.file_path ?? args?.path);
	if (!rawPath) return undefined;

	const absolutePath = resolveToCwd(rawPath, cwd);
	const fileName = basename(absolutePath);
	if (fileName === "SKILL.md") {
		return { kind: "skill", label: basename(dirname(absolutePath)) || fileName };
	}

	const docsClassification = getPiDocsClassification(absolutePath);
	if (docsClassification) return docsClassification;

	if (COMPACT_RESOURCE_FILE_NAMES.has(fileName)) {
		return { kind: "resource", label: formatPathRelativeToCwdOrAbsolute(absolutePath, cwd) };
	}

	return undefined;
}

function formatCompactReadCall(
	classification: CompactReadClassification,
	args: ReadRenderArgs | undefined,
	theme: Theme,
): string {
	const expandHint = theme.fg("dim", ` (${keyText("app.tools.expand")} to expand)`);
	if (classification.kind === "skill") {
		return (
			theme.fg("customMessageLabel", `\x1b[1m[skill]\x1b[22m `) +
			theme.fg("customMessageText", classification.label) +
			formatReadLineRange(args, theme) +
			expandHint
		);
	}

	return (
		theme.fg("toolTitle", theme.bold(`read ${classification.kind}`)) +
		" " +
		theme.fg("accent", classification.label) +
		formatReadLineRange(args, theme) +
		expandHint
	);
}

function formatReadResult(
	args: ReadRenderArgs | undefined,
	result: { content: InputContent[]; details?: ReadToolDetails },
	options: ToolRenderResultOptions,
	theme: Theme,
	showImages: boolean,
	_cwd: string,
	isError: boolean,
): string {
	if (!options.expanded && !isError) {
		const notice = result.details?.notice;
		return notice ? "\n" + theme.fg(result.details?.preview ? "muted" : "warning", notice) : "";
	}

	const rawPath = str(args?.file_path ?? args?.path);
	const output = getTextOutput(result, showImages);
	const lang = !isError && rawPath ? getLanguageFromPath(rawPath) : undefined;
	const renderedLines = lang ? highlightCode(replaceTabs(output), lang) : output.split("\n");
	const lines = trimTrailingEmptyLines(renderedLines);
	const maxLines = options.expanded ? lines.length : 10;
	const displayLines = lines.slice(0, maxLines);
	const remaining = lines.length - maxLines;
	let text = `\n${displayLines.map((line) => (lang ? replaceTabs(line) : theme.fg("toolOutput", replaceTabs(line)))).join("\n")}`;
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}

	const truncation = result.details?.notice ? undefined : result.details?.truncation;
	if (truncation?.truncated) {
		if (truncation.firstLineExceedsLimit) {
			text += `\n${theme.fg("warning", `[First line exceeds ${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit]`)}`;
		} else if (truncation.truncatedBy === "lines") {
			text += `\n${theme.fg("warning", `[Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${truncation.maxLines ?? DEFAULT_MAX_LINES} line limit)]`)}`;
		} else {
			text += `\n${theme.fg("warning", `[Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)]`)}`;
		}
	}
	return text;
}

function attachMutationReadSource<T extends { content: object[] }>(result: T, identity: ValidatedReadIdentity | undefined, spelling: string | undefined): T {
	if (spelling !== undefined) {
		const text = formatReadPathNotice(spelling);
		result.content.push({ type: "text", text });
		if (identity?.mutationSource) identity.mutationSource.spellingNotice = text;
	}
	if (identity?.mutationSource) {
		Object.defineProperty(result.content, MUTATION_READ_SOURCE, { value: identity.mutationSource });
	}
	return result;
}

function previewResult(notice: string) {
	return { content: [{ type: "text" as const, text: notice }], details: { notice, preview: true } };
}

export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const ops = options?.operations ?? defaultReadOperations;
	const instanceScope = randomUUID();
	const definition: ToolDefinition<typeof readSchema, ReadToolDetails | undefined> & { [READ_EVIDENCE_CAPTURE]?: () => boolean } = {
		name: "read",
		label: "read",
		description: `Read text or images (jpg, png, gif, webp, bmp). Images include the path. Audio/video report format and size only. Use tool_search for read_media. Text pages stop at ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024} KiB. Local files above ${READ_SMALL_FILE_BYTES / 1024} KiB use ${READ_WINDOW_BYTES / 1024} KiB windows. Optional preview:true checks the range without returning content. Follow the indicated offset or same-path cursor for more, including partial lines.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		parameters: readSchema,
		async execute(
			_toolCallId,
			input: ReadToolInput,
			signal?: AbortSignal,
			_onUpdate?,
			ctx?,
		) {
			const { path, offset, limit, cursor, preview } = input;
			const verifying = ops === defaultReadOperations && options?.isVerification?.(_toolCallId);
			const grant = consumeToolPathBinding(input, "read", _toolCallId);
			let spelling = grant?.spelling;
			const evidenceIdentity = ops === defaultReadOperations && !preview && !verifying ? createValidatedReadIdentity(true) : undefined;
			const ledgerCapture = definition[READ_EVIDENCE_CAPTURE]?.() === true;
			let resolvedLocalPath: string | undefined;
			let localTextBuffer: Buffer | undefined;
			let localMime: string | null | undefined;
			if (cursor !== undefined && ops !== defaultReadOperations) throw new ReadCursorError("invalid-cursor");
			if (ops === defaultReadOperations) {
				if (signal?.aborted) throw new Error("Operation aborted");
				const selected = grant?.canonical ?? await resolveReadPathAsync(path, cwd, signal, true);
				const absolutePath = typeof selected === "string" ? selected : selected.path;
				if (typeof selected !== "string") spelling = selected.spelling;
				checkPathSignal(signal);
				resolvedLocalPath = absolutePath;
				if (verifying && (preview || cursor !== undefined || offset !== undefined || limit !== undefined))
					throw Error("Verification requires an entire input");
				if (cursor === undefined) {
					await ops.access(absolutePath);
					checkPathSignal(signal);
					localMime = await detectSupportedImageMimeTypeFromFile(absolutePath);
					checkPathSignal(signal);
					if (verifying) {
						const verificationDigest = localMime ? "unsupported" : await fingerprintRead(absolutePath, signal);
						return { content: [], details: { verificationDigest } };
					}
					if (!localMime) localTextBuffer = await readSmallFileIfStable(absolutePath, signal, evidenceIdentity, evidenceIdentity ? cwd : undefined,
						!preview && (offset ?? 1) === 1 && limit === undefined ? _onUpdate : undefined);
				}
				if (cursor !== undefined || (!localMime && localTextBuffer === undefined)) {
					const window = await readWindow(absolutePath, cwd, ctx?.sessionManager?.getSessionId() || instanceScope, { offset, limit, cursor }, signal, undefined, evidenceIdentity);
					if (preview) return previewResult(previewWindow(window));
					const notice = window.cursor ? windowReadNotice(window) : undefined;
					const output = formatReadWindowText(window.text, window, notice);
					const { text: _text, ...details } = window;
					return attachMutationReadSource(attachReadIdentity({ content: [{ type: "text" as const, text: output }], details: { window: details, notice } }, ledgerCapture ? evidenceIdentity : undefined), evidenceIdentity, spelling);
				}
			}
			return new Promise<{ content: (TextContent | ImageContent)[]; details: ReadToolDetails | undefined }>(
				(resolve, reject) => {
					if (signal?.aborted) {
						reject(new Error("Operation aborted"));
						return;
					}
					let aborted = false;
					const onAbort = () => {
						aborted = true;
						reject(new Error("Operation aborted"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });

					(async () => {
						try {
							let absolutePath = resolvedLocalPath;
							if (absolutePath === undefined) {
								const selected = await probeToolPath(path, cwd, signal, grant?.canonical, ops, ops.access, "access");
								absolutePath = selected.path;
								spelling ??= selected.spelling;
							}
							if (aborted) return;
							const mimeType = ops === defaultReadOperations ? localMime : ops.detectImageMimeType ? await ops.detectImageMimeType(absolutePath) : undefined;
							if (aborted) return;
							let content: (TextContent | ImageContent)[];
							let details: ReadToolDetails | undefined;
							const nonVisionImageNote = getNonVisionImageNote(ctx?.model);
							if (mimeType) {
								if (preview) { resolve(previewResult(`[Preview: ${mimeType} image, no line range.]`)); return; }
								// Read image as binary.
								const buffer = await ops.readFile(absolutePath);
								const processed = await processImage(buffer, mimeType, { autoResizeImages });
								if (!processed.ok) {
									let textNote = `${formatReadImageHeader(path, mimeType)}\n${processed.message}`;
									if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
									content = [{ type: "text", text: textNote }];
								} else {
									let textNote = formatReadImageHeader(path, processed.mimeType);
									if (processed.hints.length > 0) textNote += `\n${processed.hints.join("\n")}`;
									if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
									content = [
										{ type: "text", text: textNote },
										processedImage(processed.data, processed.mimeType, autoResizeImages),
									];
								}
							} else {
								// Read text content.
								const buffer = localTextBuffer ?? await ops.readFile(absolutePath);
								if (!localTextBuffer) rejectBinaryTextRead(buffer);
								const textContent = buffer.toString("utf-8");
								if (evidenceIdentity && textContent.includes("\0")) evidenceIdentity.precise = false;
								const allLines = textContent.split("\n");
								const totalFileLines = allLines.length;
								// Apply offset if specified. Convert from 1-indexed input to 0-indexed array access.
								const startLine = offset ? Math.max(0, offset - 1) : 0;
								const startLineDisplay = startLine + 1;
								// Check if offset is out of bounds.
								if (startLine >= allLines.length) {
									throw new Error(`Offset ${offset} is beyond end of file (${allLines.length} lines total)`);
								}
								let selectedContent: string;
								let userLimitedLines: number | undefined;
								// If limit is specified by the user, honor it first. Otherwise truncateHead decides.
								if (limit !== undefined) {
									const endLine = Math.min(startLine + limit, allLines.length);
									selectedContent = allLines.slice(startLine, endLine).join("\n");
									userLimitedLines = endLine - startLine;
								} else {
									selectedContent = allLines.slice(startLine).join("\n");
								}
								// Apply truncation, respecting both line and byte limits.
								const truncation = truncateHead(selectedContent);
								const last = startLine + truncation.outputLines;
								const missing = truncation.truncated && truncation.outputLines > 0
									? truncatedReadNotice(startLineDisplay, last, totalFileLines, truncation.truncatedBy!) : undefined;
								if (preview) {
									if (missing) { resolve(previewResult("[Preview] " + missing)); return; }
									const note = truncation.firstLineExceedsLimit
										? `Line ${startLineDisplay} exceeds ${DEFAULT_MAX_BYTES} B. Lines ${startLineDisplay}-${totalFileLines} omitted.`
										: `Lines ${startLineDisplay}-${last} of ${totalFileLines} (${truncation.outputBytes} B).` +
											(last < totalFileLines ? ` Lines ${last + 1}-${totalFileLines} remain. Continue with offset=${last + 1}.` : " End of file.");
									resolve(previewResult(`[Preview: ${note}]`));
									return;
								}
								let outputText: string;
								if (truncation.firstLineExceedsLimit) {
									const firstLineSize = Buffer.byteLength(allLines[startLine], "utf-8");
									const notice = `[Line ${startLineDisplay} is ${firstLineSize} B, exceeds ${DEFAULT_MAX_BYTES} B. Lines ${startLineDisplay}-${totalFileLines} omitted.]`;
									outputText = notice + " Use a bounded byte range for this line." +
										(startLineDisplay < totalFileLines ? ` Use offset=${startLineDisplay + 1} to skip it.` : "");
									details = { truncation, notice };
								} else if (missing) {
									// Byte overflow at offset 1 was already announced from the open descriptor.
									if (_onUpdate && (!localTextBuffer || startLine || limit !== undefined || buffer.length <= DEFAULT_MAX_BYTES))
										_onUpdate({ content: [{ type: "text", text: missing }], details: { notice: missing } });
									outputText = missing + "\n" + truncation.content;
									details = { truncation, notice: missing };
								} else if (userLimitedLines !== undefined && startLine + userLimitedLines < allLines.length) {
									// User-specified limit stopped early, but the file still has more content.
									const remaining = allLines.length - (startLine + userLimitedLines);
									const nextOffset = startLine + userLimitedLines + 1;
									outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
								} else {
									// No truncation and no remaining user-limited content.
									outputText = truncation.content;
								}
								content = [{ type: "text", text: outputText }];
								if (evidenceIdentity) evidenceIdentity.location = `lines ${startLineDisplay}-${startLineDisplay + truncation.outputLines - 1}; line policy v1`;
							}

							if (aborted) return;
							resolve(attachMutationReadSource(attachReadIdentity({ content, details }, ledgerCapture ? evidenceIdentity : undefined), evidenceIdentity, spelling));
						} catch (error: any) {
							if (!aborted) reject(error);
						} finally {
							signal?.removeEventListener("abort", onAbort);
						}
					})();
				},
			);
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const classification = !context.expanded ? getCompactReadClassification(args, context.cwd) : undefined;
			text.setText(
				classification
					? formatCompactReadCall(classification, args, theme)
					: formatReadCall(args, theme, context.cwd),
			);
			return text;
		},
		renderResult: borrowResultInputs(function (result, options, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(
				formatReadResult(context.args, result, options, theme, context.showImages, context.cwd, context.isError),
			);
			return text;
		}),
	};
	return definition;
}

export function createReadTool(cwd: string, options?: ReadToolOptions): AgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
