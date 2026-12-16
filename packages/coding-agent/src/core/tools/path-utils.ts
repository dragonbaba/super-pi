import { constants, lstatSync } from "node:fs";
import { access } from "node:fs/promises";
import { normalizePath, replaceUnicodeSpaces, resolvePath } from "../../utils/paths.ts";

const NARROW_NO_BREAK_SPACE = "\u202F";

function tryMacOSScreenshotPath(filePath: string): string {
	return filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
}

function tryNFDVariant(filePath: string): string {
	// macOS stores filenames in NFD (decomposed) form, try converting user input to NFD
	return filePath.normalize("NFD");
}

function tryCurlyQuoteVariant(filePath: string): string {
	// macOS uses U+2019 (right single quotation mark) in screenshot names like "Capture d'écran"
	// Users typically type U+0027 (straight apostrophe)
	return filePath.replace(/'/g, "\u2019");
}

export async function pathExists(filePath: string): Promise<boolean> {
	try {
		await access(filePath, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

export function expandPath(filePath: string): string {
	return normalizePath(filePath, { normalizeUnicodeSpaces: true, stripAtPrefix: true });
}

/**
 * Resolve a path relative to the given cwd.
 * Handles ~ expansion and absolute paths.
 */
export function resolveToCwd(filePath: string, cwd: string): string {
	return resolvePath(filePath, cwd, { normalizeUnicodeSpaces: true, stripAtPrefix: true });
}

// Vary only the spelling supplied by the caller. Expanding cwd or ~ first
// could redirect a missing relative file into a similarly named directory.
function addSpelling(paths: string[], spelling: string, cwd: string): void {
	const path = resolvePath(spelling, cwd);
	if (!paths.includes(path)) paths.push(path);
}

function addVariants(paths: string[], spelling: string, cwd: string): void {
	addSpelling(paths, spelling, cwd);
	const screenshot = tryMacOSScreenshotPath(spelling);
	if (screenshot !== spelling) addSpelling(paths, screenshot, cwd);
	const nfd = tryNFDVariant(spelling);
	if (nfd !== spelling) addSpelling(paths, nfd, cwd);
	const curly = tryCurlyQuoteVariant(spelling);
	if (curly !== spelling) {
		addSpelling(paths, curly, cwd);
		if (nfd !== spelling) addSpelling(paths, tryCurlyQuoteVariant(nfd), cwd);
	}
}

function readCandidates(filePath: string, cwd: string): string[] {
	// Decode a file URL once, before varying its path. Literal % and # remain data.
	const spelling = filePath.startsWith("file://") ? normalizePath(filePath) : filePath;
	const paths: string[] = [];
	addVariants(paths, spelling, cwd);
	const plain = replaceUnicodeSpaces(spelling);
	if (plain !== spelling) addVariants(paths, plain, cwd);
	return paths;
}

/** CLI attachment arguments have already consumed exactly one leading @. */
export function resolveReadPath(filePath: string, cwd: string): string {
	const paths = readCandidates(filePath, cwd);
	if (paths.length === 1) return paths[0];
	for (const path of paths) {
		try {
			lstatSync(path);
			return path;
		} catch (error) {
			// Only absence allows a different spelling. Let the caller report other failures.
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return path;
		}
	}
	return paths[0];
}

export async function resolveReadPathAsync(filePath: string, cwd: string): Promise<string> {
	const resolved = resolveToCwd(filePath, cwd);

	if (await pathExists(resolved)) {
		return resolved;
	}

	// Try macOS AM/PM variant (narrow no-break space before AM/PM)
	const amPmVariant = tryMacOSScreenshotPath(resolved);
	if (amPmVariant !== resolved && (await pathExists(amPmVariant))) {
		return amPmVariant;
	}

	// Try NFD variant (macOS stores filenames in NFD form)
	const nfdVariant = tryNFDVariant(resolved);
	if (nfdVariant !== resolved && (await pathExists(nfdVariant))) {
		return nfdVariant;
	}

	// Try curly quote variant (macOS uses U+2019 in screenshot names)
	const curlyVariant = tryCurlyQuoteVariant(resolved);
	if (curlyVariant !== resolved && (await pathExists(curlyVariant))) {
		return curlyVariant;
	}

	// Try combined NFD + curly quote (for French macOS screenshots like "Capture d'écran")
	const nfdCurlyVariant = tryCurlyQuoteVariant(nfdVariant);
	if (nfdCurlyVariant !== resolved && (await pathExists(nfdCurlyVariant))) {
		return nfdCurlyVariant;
	}

	return resolved;
}
