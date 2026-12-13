export const MEDIA_HEADER_BYTES: number;
export function mediaKind(bytes: Uint8Array, length: number, fileSize: number): string | null;
export function mediaFileNotice(bytes: Uint8Array, size: number, count?: number): string | null;
