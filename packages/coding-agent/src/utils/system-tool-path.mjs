import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, platform } from "node:os";

const DRIVE = /^[A-Za-z]:[\\/]/;

function isToolExecutable(path) {
	try {
		if (!statSync(path).isFile()) return false;
		if (platform() !== "win32") accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function canonicalToolDirectory(location) {
	try { return realpathSync.native(location); }
	catch (error) { if (error.code !== "ENOENT") return undefined; }
	let cursor = resolve(location), suffix = "";
	for (;;) {
		try { return join(realpathSync.native(cursor), suffix); }
		catch (error) {
			if (error.code !== "ENOENT") return undefined;
			const parent = dirname(cursor);
			if (parent === cursor) return undefined;
			suffix = join(basename(cursor), suffix); cursor = parent;
		}
	}
}

/** Call-owned metadata only; no retained PATH cache or executable/version subprocess. */
export function searchScopeRoots(scope) {
	const primary = canonicalToolDirectory(scope.workspace);
	if (!primary) return null;
	const roots = [primary];
	if (scope.directories) for (const directory of scope.directories) {
		const root = canonicalToolDirectory(directory);
		if (!root) return null;
		if (!roots.includes(root)) roots.push(root);
	}
	return roots;
}

function inside(root, location) {
	const suffix = relative(root, location);
	return suffix === "" || suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

function outsideSearchRoots(location, roots, except) {
	for (const root of roots) {
		if (root !== except && inside(root, location)) return false;
	}
	return true;
}

// Only an exact home scope can overlap a standard per-user decoder installation.
// Never execute shims or trust their arguments. Return the pinned program under the package tree.
function homeDecoder(directory, binary, roots, home) {
	if (!outsideSearchRoots(directory, roots, home)) return;
	const winget = join(home, "AppData", "Local", "Microsoft", "WinGet");
	const packages = join(winget, "Packages");
	const apps = join(home, "scoop", "apps");
	let location = join(directory, binary);
	let install;
	if (inside(packages, directory) || relative(join(winget, "Links"), directory) === "") {
		install = packages;
	} else if (inside(apps, directory)) {
		install = apps;
	} else if (relative(join(home, "scoop", "shims"), directory) === "") {
		if (!isToolExecutable(location)) return;
		install = join(apps, "ffmpeg");
		location = join(install, "current", "bin", binary);
		if (!outsideSearchRoots(location, roots, home)) return;
	} else return;
	try {
		const target = realpathSync.native(location);
		if (inside(install, target) && basename(target).toLowerCase() === binary &&
			outsideSearchRoots(target, roots, home) && isToolExecutable(target)) return target;
	} catch { return undefined; }
}

export function toolCandidate(location, roots) {
	if (!isToolExecutable(location)) return undefined;
	if (!roots) return location;
	try {
		const canonical = realpathSync.native(location);
		return outsideSearchRoots(canonical, roots) ? canonical : undefined;
	} catch { return undefined; }
}

function toolInDirectory(directory, binaryName, windows, roots) {
	// Do not normalize '..': a preceding symlink changes filesystem traversal.
	const prefix = `${directory || "."}${sep}${binaryName}`;
	if (windows) {
		const com = toolCandidate(`${prefix}.com`, roots);
		if (com) return com;
	}
	return toolCandidate(prefix + (windows ? ".exe" : ""), roots);
}

/** Scoped native searches resolve a canonical path; unscoped callers retain OS launch semantics. */
export function systemToolPath(binaryName, roots, installedOnly = false) {
	if (installedOnly && !roots) return undefined;
	const windows = platform() === "win32";
	let home;
	if (installedOnly && windows && (binaryName === "ffmpeg" || binaryName === "ffprobe")) {
		const profile = canonicalToolDirectory(homedir());
		if (profile) home = roots.find(root => relative(root, profile) === "");
	}
	// Preserve libuv's portable-tool lookup and its opt-out environment boundary.
	if (!roots && windows && process.env.NoDefaultCurrentDirectoryInExePath === undefined) {
		if (toolInDirectory(".", binaryName, true)) return binaryName;
	}
	let pathValue = process.env.PATH;
	if (windows) {
		for (const key of Object.keys(process.env)) {
			if (key.toLowerCase() === "path") { pathValue = process.env[key]; break; }
		}
	}
	// Match Node's Unix executable lookup when PATH is absent.
	pathValue ??= windows ? "" : "/usr/bin:/bin";
	let start = 0;
	while (start <= pathValue.length) {
		const quote = windows ? pathValue[start] : undefined;
		const quoted = quote === '"' || quote === "'";
		const closingQuote = quoted ? pathValue.indexOf(quote, start + 1) : -1;
		const separator = pathValue.indexOf(delimiter, quoted ? (closingQuote < 0 ? pathValue.length : closingQuote) : start);
		const end = separator < 0 ? pathValue.length : separator;
		let directory = pathValue.slice(start, end);
		// libuv skips empty Windows entries; Unix empty entries explicitly mean cwd.
		if (!windows || end > start) {
			if (quoted) directory = directory.slice(1);
			if (windows && (directory.endsWith('"') || directory.endsWith("'"))) directory = directory.slice(0, -1);
			// Decoders must come from an absolute installation outside the project.
			const local = !windows || DRIVE.test(directory);
			let found;
			if (!installedOnly) found = toolInDirectory(directory, binaryName, windows, roots);
			else if (isAbsolute(directory) && local) {
				if (outsideSearchRoots(directory, roots)) {
					found = toolCandidate(directory + sep + binaryName + (windows ? ".exe" : ""), roots);
				} else if (home) found = homeDecoder(directory, binaryName + ".exe", roots, home);
			}
			if (found && (!installedOnly || !windows || DRIVE.test(found))) return roots ? found : binaryName;
		}
		if (separator < 0) break;
		start = separator + delimiter.length;
	}
	return undefined;
}
