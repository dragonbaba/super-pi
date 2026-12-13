import type { Api, AudioContent, Model, ToolResultMessage } from "@super-pi/ai";
import { OutputAccumulator } from "./tools/output-accumulator.ts";
import { estimateToolOutputTokens } from "./tool-output-budget.ts";
import { acceptsAudio, audioNotice, MAX_AUDIO_SECONDS, type TextContent, type InputContent } from "@super-pi/ai";
import { decodedBase64Bytes, MCP_SOURCE_BYTES, serializeMcpStructured, verifiedMcpSource, type McpTypedSource } from "./tool-result-source.ts";
import { pcmAttachment } from "../utils/local-media.mjs";
import { BoundedJson } from "@super-pi/codemode/bounded-json";
import type { ToolResultPresentationContent } from "./tool-result-presentation.ts";
import { reclaimCodemodeImages, type CodemodeImageFiles } from "./codemode-images.ts";

const MAX_INLINE_CHARS = 128 * 1024;
const CHUNK_CHARS = 16 * 1024;
const OUTPUT_OPTIONS = Object.freeze({ maxBytes: 32 * 1024, maxLines: 400 });
const FORCE_SPILL_OPTIONS = Object.freeze({ maxBytes: 1, maxLines: 1 });
/** Images stay attachable blocks; base64 in a text spill file is useless to the model. */
export const MAX_KEPT_IMAGES = 16;
export const MAX_CODEMODE_IMAGE_CHARS = 16 * 1024 * 1024;
/** Separate host quotas for retained and shown audio, measured in Base64 characters. */
export const MAX_CODEMODE_AUDIO_CHARS = 16 * 1024 * 1024;

function appendText(output: OutputAccumulator, text: string): void {
	for (let offset = 0; offset < text.length;) {
		let end = Math.min(text.length, offset + CHUNK_CHARS);
		const last = text.charCodeAt(end - 1);
		if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
		output.append(Buffer.from(text.slice(offset, end), "utf8"));
		offset = end;
	}
}

/** Only a validated audio source can supply samples. Do not trust MIME, duration or paths from the server. */
function mcpAudio(source: McpTypedSource): AudioContent | undefined {
	const item = source.value as { type?: unknown; mimeType?: unknown; data?: unknown } | null;
	if (!source.requiresRecovery || item?.type !== "audio" || (item.mimeType !== "audio/wav" && item.mimeType !== "audio/x-wav") ||
		typeof item.data !== "string" || item.data.length > MCP_SOURCE_BYTES || !decodedBase64Bytes(item.data)) return;
	try {
		const clip = pcmAttachment(item.data, MAX_AUDIO_SECONDS);
		if (clip) return { type: "audio", mimeType: "audio/wav", source: "MCP", data: clip.data, durationSeconds: clip.durationSeconds };
	} catch { /* A signature alone may describe damaged or unsupported media. Keep the other result blocks. */ }
	return;
}

/**
 * Reuse the native capped spill/cleanup mechanism; never join a large result to make a preview.
 * Only text counts toward the inline bound: up to MAX_KEPT_IMAGES image blocks are kept as images.
 */
export async function boundCodemodeResult(result: ToolResultMessage, serializer: BoundedJson, structured?: ReadonlyMap<McpTypedSource, string>,
	model?: Model<Api>): Promise<ToolResultMessage> {
	let chars = 0, images = 0, audioChars = 0, needsRecovery = false;
	let detailsNeedRecovery = false;
	let details: unknown;
	if (result.details !== undefined) {
		try { const json = serializer.stringify(result.details, 64 * 1024); if (json !== undefined) details = JSON.parse(json); }
		catch { needsRecovery = true; detailsNeedRecovery = true; }
	}
	for (const block of result.content) {
		if (block.type === "text") chars += block.text.length;
		else if (block.type === "image") images++;
		else {
			if (typeof block.data !== "string" || !block.data.length || block.mimeType !== "audio/wav" ||
				!Number.isFinite(block.durationSeconds) || block.durationSeconds <= 0) {
				throw new Error("Invalid audio attachment. Supply a PCM WAV with its duration.");
			}
			audioChars += block.data.length;
		}
		if ((block as { mcpSource?: unknown }).mcpSource) needsRecovery = true;
	}
	if (audioChars && (audioChars > MAX_CODEMODE_AUDIO_CHARS || result.content.length > 128 || images > MAX_KEPT_IMAGES)) {
		throw new Error("Audio result exceeds the attachment budget. Request a shorter interval or fewer frames.");
	}
	if (!needsRecovery && chars <= MAX_INLINE_CHARS && images <= MAX_KEPT_IMAGES && result.content.length <= 128) return details === undefined ? result : { ...result, details };
	const imagesExceedGroup = images > MAX_KEPT_IMAGES;
	images = 0;
	const output = new OutputAccumulator(OUTPUT_OPTIONS);
	const content: InputContent[] = [{ type: "text", text: "" }];
	try {
		for (const block of result.content) {
			if (block.type === "text") {
				// A structured block's text is a preview of its source; writing both repeats the value.
				const typed = (block as { mcpSource?: McpTypedSource }).mcpSource;
				const source = typed && verifiedMcpSource(typed);
				if (source?.kind === "audio") {
					const supported = !result.isError && result.toolName.startsWith("mcp__") && model && acceptsAudio(model, "toolResult");
					const audio = supported ? mcpAudio(source) : undefined;
					if (audio) {
						audioChars += audio.data.length;
						if (audioChars > MAX_CODEMODE_AUDIO_CHARS || result.content.length > 128 || imagesExceedGroup)
							throw new Error("MCP audio group exceeds the attachment budget. Request a smaller result.");
						content.push(audio);
						appendText(output, "[MCP audio held by the host. PCM16 WAV, " + audio.durationSeconds + " seconds.]");
					} else appendText(output, supported ? "[MCP audio omitted. Expected a valid short mono or stereo PCM16 WAV.]"
						: "[MCP audio omitted. Requires a successful call and a route supporting tool audio.]");
				} else if (source?.kind === "metadata") {
					appendText(output, "[MCP server metadata omitted.]");
				} else if (source?.kind === "resource" && (source.value as { resource?: { blob?: unknown } })?.resource?.blob !== undefined) {
					appendText(output, "[MCP binary resource omitted.]");
				} else {
					if (source?.kind !== "structured") appendText(output, block.text);
					if (source) appendText(output, structured?.get(source) ?? serializeMcpStructured(source.value));
				}
			} else if (block.type === "audio") {
				content.push(block);
				appendText(output, "[Audio kept separately by the host. Text recovery omits the audio bytes.]");
			} else if (images++ < MAX_KEPT_IMAGES) {
				content.push(block);
				appendText(output, `[image ${block.mimeType} kept as attachment ${content.length - 1}]`);
			} else {
				appendText(output, `data:${block.mimeType};base64,`);
				appendText(output, block.data);
			}
			appendText(output, "\n");
		}
		if (detailsNeedRecovery) appendText(output, serializer.stringify(result.details, 8 * 1024 * 1024) ?? "");
		output.finish();
		const snapshot = output.snapshot({ persistIfTruncated: true });
		await output.closeTempFile();
		const recovery = snapshot.fullOutputPath
			? `${snapshot.spillFileCapped ? "Capped output (5 MiB; later data was not saved)" : "Full output"}: ${snapshot.fullOutputPath}`
			: "Display text is included below.";
		content[0] = { type: "text", text: `${snapshot.content}\n[Codemode bounded result. ${recovery}]` };
		return { ...result, content,
			details: { ...(detailsNeedRecovery ? {} : details as object), codemodeOutput: { path: snapshot.fullOutputPath, capped: snapshot.spillFileCapped } } };
	} catch (error) { await output.discardTempFile(); throw error; }
	finally { await output.closeTempFile(); }
}

function appendRecoveryBlock(output: OutputAccumulator, block: InputContent): void {
	if (block.type === "audio") appendText(output, audioNotice(block));
	else if (block.type === "text") appendText(output, block.text);
	else {
		appendText(output, `data:${block.mimeType};base64,`);
		appendText(output, block.data);
	}
	appendText(output, "\n");
}

/** A recovery artifact owns bytes on disk, never the source objects. Native spill cap is 5 MiB. */
export async function persistCodemodeResult(result: ToolResultMessage, serializer: BoundedJson): Promise<{ path: string; capped: boolean }> {
	const output = new OutputAccumulator(FORCE_SPILL_OPTIONS);
	try {
		appendText(output, `Tool: ${result.toolName}; call: ${result.toolCallId}; isError: ${result.isError}\n`);
		for (const block of result.content) appendRecoveryBlock(output, block);
		if (result.details !== undefined) appendText(output, "\nResult details: " + (serializer.stringify(result.details, 128 * 1024) ?? ""));
		output.finish();
		const snapshot = output.snapshot({ persistIfTruncated: true });
		await output.closeTempFile();
		if (!snapshot.fullOutputPath) throw new Error("Result recovery file was not created");
		return { path: snapshot.fullOutputPath, capped: snapshot.spillFileCapped };
	} catch (error) { await output.discardTempFile(); throw error; }
	finally { await output.closeTempFile(); }
}

/** One bounded scratch block/array per result, reused by synchronous estimation. */
export async function capCodemodeOutput(content: InputContent[], tokens: number, imageNotice?: string, imageFiles?: CodemodeImageFiles): Promise<InputContent[]> {
	if (estimateToolOutputTokens(content).estimatedTokens <= tokens) return content;
	const output = new OutputAccumulator(FORCE_SPILL_OPTIONS);
	let path: string | undefined;
	let capped = false;
	let recoveryFailed = false;
	let cleanupFailed = false;
	try {
		for (const block of content) appendRecoveryBlock(output, block);
		output.finish();
		const snapshot = output.snapshot({ persistIfTruncated: true });
		path = snapshot.fullOutputPath;
		capped = snapshot.spillFileCapped;
		await output.closeTempFile();
	} catch (error) {
		try { await output.discardTempFile(); }
		catch { cleanupFailed = true; }
		if (imageNotice && (error as NodeJS.ErrnoException).code === "ENOSPC" && imageFiles?.ownedFiles?.length) {
			const reclaimed = reclaimCodemodeImages(imageFiles);
			const summary = content[0];
			if (summary?.type === "text") summary.text = summary.text.replace(imageNotice, imageFiles.notice);
			imageNotice = imageFiles.notice;
			// Reclaim cleared the owned files. Keep the frame map for the retry.
			if (reclaimed) return capCodemodeOutput(content, tokens, imageNotice, imageFiles);
		}
		// This spill is for display recovery. A write failure does not change
		// the recorded script outcome or the original child capture.
		path = undefined;
		recoveryFailed = true;
	}
	finally { await output.closeTempFile(); }
	const notice: TextContent & { projectionPrefix?: number } = { type: "text", text: recoveryFailed
		? `[Codemode output truncated; text recovery file unavailable.${cleanupFailed ? " Incomplete spill cleanup failed." : ""} Do not repeat completed side effects.]${imageNotice ? "\n" + imageNotice : ""}`
		: `[Codemode output truncated. ${capped ? "Only the first 5 MiB was saved; later data is unavailable. " : ""}Recover the saved output with read: ${path ?? "unavailable"}. Do not repeat completed side effects.]${imageNotice ? "\n" + imageNotice : ""}` };
	const scratch: TextContent = { type: "text", text: "" };
	const sample: InputContent[] = [notice];
	let remaining = tokens - estimateToolOutputTokens(sample).estimatedTokens - 2;
	if (remaining < 0 && imageNotice) {
		// Temporary roots can be longer than the entire text budget. Omit paths
		// atomically; their complete image metadata remains on the saved result.
		notice.text = `[Text truncated; text recovery details omitted here. Do not repeat tools.]\n${imageNotice}`;
		remaining = tokens - estimateToolOutputTokens(sample).estimatedTokens - 2;
		if (remaining < 0) {
			notice.text = imageFiles?.timeline ? "[Text truncated. Paths in saved metadata.]\n" + imageFiles.timeline
				: "[Text truncated. File paths exceed this output budget; image paths remain in the saved result metadata. Images are attached. Do not repeat tools.]";
			remaining = tokens - estimateToolOutputTokens(sample).estimatedTokens - 2;
		}
	}
	if (remaining < 0) throw new Error("Codemode output budget cannot fit the recovery notice");
	// Keep the recovery notice atomic when the model applies a tighter budget.
	notice.projectionPrefix = notice.text.length;
	const projected: InputContent[] = [];
	let truncated = false;
	let partialText = "";
	for (let index = 0; index < content.length; index++) {
		const block = content[index]! as ToolResultPresentationContent;
		// Media has its own budgets. A text cut must not discard later attachments.
		if (block.type !== "text") { projected.push(block); continue; }
		if (truncated) continue;
		if (block.readBoundary === "lines") {
			let end = index;
			let groupCost = 0;
			for (let next = index; next < content.length; next++) {
				const member = content[next]! as ToolResultPresentationContent;
				if (member.type !== "text") continue;
				if (next > index && member.readBoundary === "lines") break;
				sample[0] = member;
				groupCost += estimateToolOutputTokens(sample).estimatedTokens + 1;
				if (groupCost > remaining) break;
				if (member.readBoundary === "metadata") { end = next; break; }
			}
			if (end > index && groupCost <= remaining) {
				for (; index <= end; index++) projected.push(content[index]!);
				index--; remaining -= groupCost;
			} else {
				// The spill already owns the full output. Omit this group and later
				// text atomically; the outer loop still preserves all later images.
				truncated = true;
			}
			continue;
		}
		sample[0] = block;
		const cost = estimateToolOutputTokens(sample).estimatedTokens + 1;
		if (cost <= remaining) { projected.push(block); remaining -= cost; continue; }
		if (remaining > 0) {
			sample[0] = scratch;
			let low = 0, high = Math.min(block.text.length, remaining * 8);
			while (low < high) {
				const mid = Math.ceil((low + high) / 2);
				scratch.text = block.text.slice(0, mid);
				if (estimateToolOutputTokens(sample).estimatedTokens <= remaining) low = mid;
				else high = mid - 1;
			}
			if (low && low < block.text.length && block.text.charCodeAt(low - 1) >= 0xd800 && block.text.charCodeAt(low - 1) <= 0xdbff) low--;
			if (low) { scratch.text = block.text.slice(0, low); partialText = scratch.text; projected.push(scratch); }
		}
		truncated = true;
	}
	projected.push(notice);
	let finalTokens = estimateToolOutputTokens(projected).estimatedTokens;
	// Combined density/rounding can exceed the sum of isolated block estimates.
	// Only this previously failing edge needs another search over bounded output.
	if (partialText && finalTokens > tokens) {
		let low = 0, high = partialText.length;
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			scratch.text = partialText.slice(0, mid);
			if (estimateToolOutputTokens(projected).estimatedTokens <= tokens) low = mid;
			else high = mid - 1;
		}
		if (low && low < partialText.length && partialText.charCodeAt(low - 1) >= 0xd800 && partialText.charCodeAt(low - 1) <= 0xdbff) low--;
		scratch.text = partialText.slice(0, low);
		finalTokens = estimateToolOutputTokens(projected).estimatedTokens;
	}
	if (finalTokens > tokens) throw new Error("Codemode output budget could not be satisfied");
	return projected;
}
