// Vary only the requested path, before placing it under cwd or expanding ~.
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const SCREENSHOT_TIME = / (AM|PM)\./gi;
const APOSTROPHE = /'/g;

function addVariants(out: string[], path: string, nfd: string, screenshot: string): void {
	out.push(path);
	if (screenshot !== path) out.push(screenshot);
	if (nfd !== path) out.push(nfd);
	if (path.includes("'")) {
		out.push(path.replace(APOSTROPHE, "\u2019"));
		if (nfd !== path) out.push(nfd.replace(APOSTROPHE, "\u2019"));
	}
}

/** Already-decoded input. At most two groups of five, no list for a single spelling. */
export function readPathSpellings(path: string): string | string[] {
	const plain = path.replace(UNICODE_SPACES, " ");
	const nfd = path.normalize("NFD");
	const screenshot = path.replace(SCREENSHOT_TIME, "\u202F$1.");
	if (plain === path && nfd === path && screenshot === path && !path.includes("'")) return path;
	const variants: string[] = [];
	addVariants(variants, path, nfd, screenshot);
	if (plain !== path) addVariants(variants, plain, plain.normalize("NFD"), plain.replace(SCREENSHOT_TIME, "\u202F$1."));
	return variants;
}

/** Ordinary selections stay strings. Only a successful alternate needs its input spelling. */
export interface ReadPathMatch {
	path: string;
	spelling: string;
}

const DISTINCT_CHARACTER = /[\u00a0\u0300-\u036f\u2000-\u200a\u2019\u202f\u205f\u3000]/u;

/** Keep the caller's spelling and escape embedded quotes and line breaks. */
export function formatReadImageHeader(path: string, mimeType: string): string {
	return `Read image file ${JSON.stringify(path)} [${mimeType}]`;
}

export function formatReadPathNotice(spelling: string): string {
	const index = spelling.search(DISTINCT_CHARACTER);
	const code = index >= 0 ? spelling.charCodeAt(index) : spelling.includes(" ") ? 32 : undefined;
	const hint = code === undefined ? "" : " (U+" + code.toString(16).toUpperCase().padStart(4, "0") + ")";
	return `[Read path] Matched a compatible spelling${hint}. For edits use the exact path=${JSON.stringify(spelling)}`;
}
