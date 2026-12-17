import { lstat, type Stats } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type Component, defaultMarkdownLinkUrl, ownedTerminalFragment, type RetainedContainer } from "@super-pi/tui";
import { isPathWithin, resolvePath } from "../../utils/paths.ts";

const LOCATION = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d+(?::\d+)?$)/i;
const DRIVE = /^[a-z]:[/\\]/i;
const FILE_URL = /^file:\/\/(?:localhost)?\//i;
const NETWORK = /^[/\\]{2}/;
const MAX_TARGETS = 512;
const MAX_HREF_UNITS = 4096;

function localPath(href: string, cwd: string, decoded: boolean): string | undefined {
	let name = href.replace(LOCATION, "");
	if (FILE_URL.test(name)) {
		const url = new URL(name);
		if (url.hostname) return undefined;
		name = fileURLToPath(url);
	} else if (decoded) {
		const fragment = name.indexOf("#");
		name = decodeURIComponent(fragment < 0 ? name : name.slice(0, fragment));
	}
	if (!name || name.includes("\0") || NETWORK.test(name)) return undefined;
	const path = FILE_URL.test(href) || decoded ? resolve(cwd, name) : resolvePath(name, cwd);
	return !NETWORK.test(path) && isPathWithin(path, cwd) ? path : undefined;
}

/** One bounded lookup batch per transcript. Keep file I/O and URL construction out of layout. */
export class MarkdownLinks {
	private readonly results = new Map<string, string | null | false>();
	private readonly queue: string[] = [];
	private readonly owners = new Set<Component>();
	private next = 0;
	private path?: string;
	private end = 0;
	private decoded = false;
	private scheduled?: NodeJS.Immediate;
	private changed = false;
	private restart = false;

	private readonly cwd: string;
	private chat?: RetainedContainer;
	private ui?: { requestRender(): void };

	constructor(cwd: string, chat: RetainedContainer, ui: { requestRender(): void }) {
		this.cwd = resolve(cwd);
		this.chat = chat;
		this.ui = ui;
	}

	readonly resolve = (href: string): string | undefined => {
		const url = defaultMarkdownLinkUrl(href);
		if (url || !this.chat || href.length > MAX_HREF_UNITS || href.startsWith("#") || NETWORK.test(href)) return url;
		if (SCHEME.test(href) && !FILE_URL.test(href) && !(process.platform === "win32" && DRIVE.test(href))) return undefined;
		const owner = this.chat.getRenderingChild();
		if (!owner) return undefined;
		const known = this.results.get(href);
		if (known !== undefined && known !== false) return known ?? undefined;
		if (this.owners.size >= MAX_TARGETS && !this.owners.has(owner)) return undefined;
		if (known === undefined) {
			if (this.results.size >= MAX_TARGETS) return undefined;
			const key = ownedTerminalFragment(href, 0, href.length);
			this.results.set(key, false);
			if (this.queue.length === 0) this.scheduled = setImmediate(this.advance);
			this.queue.push(key);
		}
		this.owners.add(owner);
		return undefined;
	};

	// A new request or a tool may have changed the filesystem. Keep in-flight owners
	// until their lookup completes, but do not retain settled hits or misses.
	refresh(): void {
		if (!this.queue.length) {
			this.results.clear();
		} else if (!this.restart) {
			this.results.clear();
			for (const href of this.queue) this.results.set(href, false);
			this.restart = true;
		}
	}

	retire(): void {
		if (this.scheduled) clearImmediate(this.scheduled);
		this.scheduled = undefined;
		this.chat = undefined;
		this.ui = undefined;
		this.results.clear();
		this.queue.length = 0;
		this.owners.clear();
		this.path = undefined;
	}

	private readonly advance = (): void => {
		this.scheduled = undefined;
		const chat = this.chat;
		if (!chat) return;
		if (this.restart) {
			this.restart = false;
			this.next = 0;
			this.decoded = false;
			this.changed = false;
		}
		while (this.next < this.queue.length) {
			const href = this.queue[this.next]!;
			try {
				const path = localPath(href, this.cwd, this.decoded);
				if (path) {
					this.path = path;
					this.end = this.cwd.length;
					this.inspect();
					return;
				}
			} catch {
				// A malformed URL or synchronous filesystem error affects only this target.
			}
			this.decoded = false;
			this.results.set(href, null);
			this.next++;
		}
		this.next = 0;
		this.queue.length = 0;
		this.path = undefined;
		let repaint = false;
		try {
			if (this.changed) {
				for (const owner of this.owners) {
					if (!chat.invalidateViewportChild(owner)) continue;
					owner.invalidate();
					repaint = true;
				}
			}
		} finally {
			this.changed = false;
			this.owners.clear();
		}
		if (repaint) this.ui?.requestRender();
	};

	// Walk below the session root without following symlinks or junctions.
	private inspect(): void {
		const path = this.path!;
		const slash = path.indexOf(sep, this.end + (path[this.end] === sep ? 1 : 0));
		this.end = slash < 0 ? path.length : slash;
		lstat(path.slice(0, this.end), this.complete);
	}

	private readonly complete = (error: NodeJS.ErrnoException | null, stats: Stats): void => {
		if (!this.chat) return;
		if (this.restart) return this.advance();
		const href = this.queue[this.next]!;
		let result: string | null = null;
		try {
			if (!error && !stats.isSymbolicLink()) {
				if (this.end < this.path!.length) return this.inspect();
				result = pathToFileURL(this.path!).href;
			} else if (error?.code === "ENOENT" && !this.decoded && !FILE_URL.test(href) &&
				(href.includes("%") || href.includes("#"))) {
				// Real filenames with literal percent signs and hashes win.
				this.decoded = true;
				return this.advance();
			}
		} catch {
			// Move on even if preparing a subsequent component or URL fails.
		}
		this.results.set(href, result);
		if (result) this.changed = true;
		this.next++;
		this.decoded = false;
		this.advance();
	};
}
