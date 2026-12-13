/**
 * Process @file CLI arguments into text content and image attachments
 */

import { access, open } from "node:fs/promises";
import type { ImageContent } from "@super-pi/ai";
import chalk from "chalk";
import { resolve } from "path";
import { resolveReadPath } from "../core/tools/path-utils.ts";
import { processImage } from "../utils/image-process.ts";
import { detectSupportedImageMimeType, readFileHeader } from "../utils/mime.ts";
import { mediaFileNotice } from "../utils/media-signature.mjs";
import { stripBom } from "../utils/text.ts";

export interface ProcessedFiles {
	text: string;
	images: ImageContent[];
}

export interface ProcessFileOptions {
	/** Whether to auto-resize images to 2000x2000 max. Default: true */
	autoResizeImages?: boolean;
}

/** Process @file arguments into text content and image attachments */
export async function processFileArguments(fileArgs: string[], options?: ProcessFileOptions): Promise<ProcessedFiles> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	let text = "";
	const images: ImageContent[] = [];

	for (const fileArg of fileArgs) {
		// Expand and resolve path (handles ~ expansion and macOS screenshot Unicode spaces)
		const absolutePath = resolve(resolveReadPath(fileArg, process.cwd()));

		// Check if file exists
		try {
			await access(absolutePath);
		} catch {
			console.error(chalk.red(`Error: File not found: ${absolutePath}`));
			process.exit(1);
		}

		try {
			const body = await fileBody(absolutePath, images, autoResizeImages);
			if (body !== undefined) text += `<file name="${absolutePath}">${body}</file>\n`;
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(chalk.red(`Error: Could not read file ${absolutePath}: ${message}`));
			process.exit(1);
		}
	}

	return { text, images };
}

async function fileBody(path: string, images: ImageContent[], autoResizeImages: boolean): Promise<string | undefined> {
	const handle = await open(path, "r");
	try {
		const { size } = await handle.stat();
		if (!size) return undefined;
		const header = await readFileHeader(handle, size);
		const notice = mediaFileNotice(header, size);
		if (notice) return notice;
		const bytes = await handle.readFile();
		// Check the actual bytes too in case the file was rewritten after probing.
		const changed = mediaFileNotice(bytes, bytes.length);
		if (changed) return changed;
		const mimeType = detectSupportedImageMimeType(bytes.subarray(0, header.length));
		if (!mimeType) return `\n${stripBom(bytes.toString("utf8"))}\n`;
		const processed = await processImage(bytes, mimeType, { autoResizeImages });
		if (!processed.ok) return processed.message;
		images.push({ type: "image", mimeType: processed.mimeType, data: processed.data });
		return processed.hints.join("\n");
	} finally {
		await handle.close();
	}
}
