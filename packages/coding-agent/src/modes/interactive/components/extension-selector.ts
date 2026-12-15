/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import { Container, getKeybindings, isKeyRepeat, matchesKey, RELEASE_COMPONENT_RENDER_CACHE, type TUI, wrapTextWithAnsi, truncateToWidth } from "@super-pi/tui";
import { MenuPanel } from "./menu-panel.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { sanitizeDialogText, sanitizeDialogChoice } from "./selector-text.ts";
import { keyHint } from "./keybinding-hints.ts";

// Leave one code unit of room for an adjusted surrogate-pair boundary.
const DETAIL_WINDOW_STRIDE = 4095;

export interface ExtensionSelectorOptions {
	tui?: TUI;
	details?: string;
	timeout?: number;
	onToggleToolsExpanded?: () => void;
}

export class ExtensionSelectorComponent extends Container {
	private options: string[];
	private details: string | undefined;
	private detailHeader = "";
 private countdownSeconds: number | undefined;
	private detailChoices: string[] = [];
	private detailLines: string[] = [];
	private detailWidth = -1;
 private detailPage = 0;
 private detailCachePage = -1;
	private detailOffset = 0;
	private viewportRows = 0;
	private terminal: TUI["terminal"] | undefined;
	private disposed = false;
	private detailSubmitted = false;
	private selectedIndex = 0;
	private menu?: MenuPanel;
	private readonly fallback = { rows: 24, columns: 80 };
	private onSelectCallback: (option: string) => void;
	private onCancelCallback: () => void;
	private baseTitle: string;
	private countdown: CountdownTimer | undefined;
	private onToggleToolsExpanded: (() => void) | undefined;

	constructor(
		title: string,
		options: string[],
		onSelect: (option: string) => void,
		onCancel: () => void,
		opts?: ExtensionSelectorOptions,
	) {
		super();

		this.options = options;
		this.details = opts?.details;
		this.terminal = opts?.tui?.terminal;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;
		this.onToggleToolsExpanded = opts?.onToggleToolsExpanded;
		this.baseTitle = this.details === undefined ? title : sanitizeDialogText(title);
		if (this.details !== undefined) {
			this.detailHeader = this.baseTitle.split("\n", 1)[0]!;
			this.detailChoices = options.map(sanitizeDialogChoice);
		}

		if (this.details === undefined) {
			this.menu = new MenuPanel(title, options, {}, this.terminal ?? this.fallback, value => {
				if (value === undefined) this.onCancelCallback();
				else this.onSelectCallback(value);
			});
		}

		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(opts.timeout, opts.tui, seconds => {
				this.countdownSeconds = seconds;
				this.menu?.setTitle(this.baseTitle + " (" + seconds + "s)");
			}, () => this.onCancelCallback());
		}
	}

	invalidate(): void {
		this.menu?.invalidate();
	}

	render(width: number): string[] {
		if (this.disposed) return [];
		if (this.menu) {
			this.fallback.columns = width;
			return this.menu.render(width);
		}
		if (this.details === undefined) return [];
		const rows = Math.max(1, this.terminal?.rows ?? 24);
		if (rows < this.options.length + 5 || width < 24) {
			this.viewportRows = 0;
			return [truncateToWidth("Enlarge terminal; " + keyHint("tui.select.cancel", "cancel"), Math.max(1, width))];
		}
		if (width !== this.detailWidth || this.detailCachePage !== this.detailPage) {
   const start = detailWindowBoundary(this.details, this.detailPage);
   const end = detailWindowBoundary(this.details, this.detailPage + 1);
   this.detailLines = wrapTextWithAnsi(sanitizeDialogText(this.details.slice(start, end)), Math.max(1, width - 2));
   this.detailWidth = width;
   this.detailCachePage = this.detailPage;
  }
		this.viewportRows = Math.max(1, rows - this.options.length - 4);
		this.detailOffset = Math.max(0, Math.min(this.detailOffset, this.detailLines.length - this.viewportRows));
		const lines = [truncateToWidth(this.countdownSeconds === undefined ? this.detailHeader : `${this.detailHeader} (${this.countdownSeconds}s)`, width)];
		for (let i = this.detailOffset; i < Math.min(this.detailLines.length, this.detailOffset + this.viewportRows); i++) {
			lines.push(` ${this.detailLines[i]}`);
		}
		lines.push(truncateToWidth(`←/→ details | window ${this.detailPage + 1}/${Math.max(1, Math.ceil(this.details.length / DETAIL_WINDOW_STRIDE))}`, width));
		for (let i = 0; i < this.detailChoices.length; i++) {
			lines.push(truncateToWidth(`${i === this.selectedIndex ? "→" : " "} ${this.detailChoices[i]}`, width));
		}
		lines.push(truncateToWidth(keyHint("tui.select.confirm", "select") + " | ↑↓ navigate", width));
		lines.push(truncateToWidth(keyHint("tui.select.cancel", "cancel"), width));
		return lines;
	}

	handleInput(keyData: string): void {
		if (this.disposed) return;
		if (this.menu) {
			if (this.onToggleToolsExpanded && getKeybindings().matches(keyData, "app.tools.expand")) this.onToggleToolsExpanded();
			else this.menu.handleInput(keyData);
			return;
		}
		if (this.details !== undefined) {
			const kb = getKeybindings();
   const pageUp = matchesKey(keyData, "left") || kb.matches(keyData, "tui.select.pageUp");
   if (pageUp || matchesKey(keyData, "right") || kb.matches(keyData, "tui.select.pageDown")) {
    if (pageUp) {
     if (this.detailOffset > 0) this.detailOffset = Math.max(0, this.detailOffset - Math.max(1, this.viewportRows));
     else if (this.detailPage > 0) { this.detailPage--; this.detailOffset = Number.MAX_SAFE_INTEGER; }
    } else if (this.detailOffset + Math.max(1, this.viewportRows) < this.detailLines.length) {
     this.detailOffset += Math.max(1, this.viewportRows);
    } else if ((this.detailPage + 1) * DETAIL_WINDOW_STRIDE < this.details.length) {
     this.detailPage++; this.detailOffset = 0;
    }
    return;
			}
			if (this.viewportRows === 0 || (this.terminal?.rows ?? 24) < this.options.length + 5 || (this.terminal?.columns ?? 80) < 24) {
				if (getKeybindings().matches(keyData, "tui.select.cancel")) this.onCancelCallback();
				return;
			}
		}
		const kb = getKeybindings();
		if (kb.matches(keyData, "app.tools.expand")) {
			this.onToggleToolsExpanded?.();
		} else if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		} else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
		} else if (kb.matches(keyData, "tui.select.confirm")) {
			if (this.details !== undefined) {
				if (this.detailSubmitted || isKeyRepeat(keyData)) return;
				this.detailSubmitted = true;
			}
			const selected = this.options[this.selectedIndex];
			if (selected) this.onSelectCallback(selected);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		}
	}

	dispose(): void {
		this.countdown?.dispose();
		this.countdown = undefined;
		this.onSelectCallback = ignoreClosedDialog;
		this.onCancelCallback = ignoreClosedDialog;
		this.menu?.dispose();
		this.menu = undefined;
		this.baseTitle = "";
		this.disposed = true;
		this.details = undefined;
		this.detailLines = [];
  this.detailPage = 0;
  this.detailCachePage = -1;
  this.detailWidth = -1;
  this.detailOffset = 0;
  this.viewportRows = 0;
		this.detailChoices = [];
		this.detailHeader = "";
		this.options = [];
		this.terminal = undefined;
		this.onToggleToolsExpanded = undefined;
	}

	cancel(): void {
		const cancel = this.onCancelCallback;
		this.dispose();
		cancel();
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.dispose();
	}
}

function ignoreClosedDialog(): void {}

function detailWindowBoundary(value: string, page: number): number {
 let offset = Math.min(value.length, page * DETAIL_WINDOW_STRIDE);
 if (offset > 0 && offset < value.length) {
  const current = value.charCodeAt(offset);
  const previous = value.charCodeAt(offset - 1);
  if (current >= 0xdc00 && current <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) offset--;
 }
 return offset;
}
