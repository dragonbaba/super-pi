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
