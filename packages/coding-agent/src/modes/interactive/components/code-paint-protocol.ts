// Bounds for a single completed assistant message crossing the worker boundary.
export const MAX_PAINT_SOURCE_UNITS = 256 * 1024;
export const MAX_PAINT_HTML_UNITS = 4 * 1024 * 1024;
export const MAX_PAINT_BLOCKS = 128;

export interface CodePaintRequest {
	sources: string[];
	languages: string[];
	fullRegistry: boolean;
}
