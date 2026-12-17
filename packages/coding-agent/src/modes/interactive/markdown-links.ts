import { access } from "node:fs";
import { pathToFileURL } from "node:url";
import { type Component, defaultMarkdownLinkUrl, ownedTerminalFragment, type RetainedContainer } from "@super-pi/tui";
import { resolvePath } from "../../utils/paths.ts";

const LOCATION = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d+(?::\d+)?$)/i;
const DRIVE = /^[a-z]:[/\\]/i;
const NETWORK = /^[/\\]{2}/;
const MAX_TARGETS = 512;
const MAX_HREF_UNITS = 4096;

function localPath(name: string, cwd: string): string | undefined {
	if (!name || name.startsWith("#") || name.includes("\0") || NETWORK.test(name)) return undefined;
	const path = resolvePath(name, cwd);
	return NETWORK.test(path) ? undefined : path;
}

/** One bounded lookup batch per transcript. Keep file I/O and URL construction out of layout. */
export class MarkdownLinks {
	private readonly results = new Map<string, string | null | false>();
	private readonly queue: string[] = [];
	private readonly owners = new Set<Component>();
	private next = 0;
	private path?: string;
	private scheduled?: NodeJS.Immediate;
	private changed = false;
	private restart = false;

	private readonly cwd: string;
	private chat?: RetainedContainer;
	private ui?: { requestRender(): void };

	constructor(cwd: string, chat: RetainedContainer, ui: { requestRender(): void }) {
		this.cwd = cwd;
		this.chat = chat;
		this.ui = ui;
	}

	readonly resolve = (href: string): string | undefined => {
		const url = defaultMarkdownLinkUrl(href);
		if (url || !this.chat || href.length > MAX_HREF_UNITS || href.startsWith("#") || NETWORK.test(href)) return url;
		if (SCHEME.test(href) && !(process.platform === "win32" && DRIVE.test(href))) return undefined;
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
			this.changed = false;
		}
		while (this.next < this.queue.length) {
			const href = this.queue[this.next]!;
			const path = localPath(href.replace(LOCATION, ""), this.cwd);
			if (path) {
				this.path = path;
				access(path, this.complete);
				return;
			}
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

	private readonly complete = (error: NodeJS.ErrnoException | null): void => {
		if (!this.chat) return;
		if (this.restart) return this.advance();
		const href = this.queue[this.next++]!;
		this.results.set(href, error ? null : pathToFileURL(this.path!).href);
		if (!error) this.changed = true;
		this.advance();
	};
}
