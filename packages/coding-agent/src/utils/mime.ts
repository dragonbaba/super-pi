import { open, type FileHandle } from "node:fs/promises";
import { detectSupportedImageMimeType, IMAGE_TYPE_SNIFF_BYTES } from "./image-signature.mjs";
import { MEDIA_HEADER_BYTES } from "./media-signature.mjs";
export { detectSupportedImageMimeType } from "./image-signature.mjs";

/** Positional reads leave the handle ready for a subsequent full read. */
export async function readFileHeader(handle: FileHandle, size: number): Promise<Buffer> {
	const header = Buffer.allocUnsafe(Math.min(size, Math.max(IMAGE_TYPE_SNIFF_BYTES, MEDIA_HEADER_BYTES)));
	let count = 0;
	while (count < header.length) {
		const { bytesRead } = await handle.read(header, count, header.length - count, count);
		if (!bytesRead) throw new Error("File changed while reading its header");
		count += bytesRead;
	}
	return header;
}

export async function detectSupportedImageMimeTypeFromFile(filePath: string): Promise<string | null> {
	const fileHandle = await open(filePath, "r");
	try {
		const buffer = Buffer.alloc(IMAGE_TYPE_SNIFF_BYTES);
		const { bytesRead } = await fileHandle.read(buffer, 0, IMAGE_TYPE_SNIFF_BYTES, 0);
		return detectSupportedImageMimeType(buffer.subarray(0, bytesRead));
	} finally {
		await fileHandle.close();
	}
}
