import { PasteBuffer } from "@super-pi/tui";
/**
 * Generic selector component for extensions.
 * Displays a list of string options with keyboard navigation.
 */

import {
	Container, DETAIL_WINDOW_STRIDE, detailWindowBoundary, getKeybindings, isKeyRelease, isKeyRepeat, matchesKey,
	RELEASE_COMPONENT_RENDER_CACHE, truncateToWidth, type TUI, visibleWidth, wrapTextWithAnsi,
} from "@super-pi/tui";

import { MenuPanel, panelRule, panelTitle, panelRow, panelHint } from "./menu-panel.ts";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { hasChoiceText, sanitizeDialogText, sanitizeDialogChoice } from "./selector-text.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

const MIN_DIALOG_COLUMNS = 24;
const MIN_DETAIL_ROWS = 6; // Title, two detail lines, active choice, controls and wrapping room.

export interface ExtensionSelectorOptions {
	tui?: TUI;
	initialIndex?: number;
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
	private painted = -1;
	private paintedRows = -1;
	private paintedColumns = -1;
	private expandedIndex = -1;
	private expandedWidth = -1;
	private expandedSpace = -1;
	private expanded: string[] = [];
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
			if (opts?.initialIndex !== undefined && this.detailChoices[opts.initialIndex] !== undefined) this.selectedIndex = opts.initialIndex;
		}

		if (this.details === undefined) {
			this.menu = new MenuPanel(title, options, { initialIndex: opts?.initialIndex }, this.terminal ?? this.fallback, value => {
				if (value === undefined) this.cancel();
				else this.select(value);
			});
		}

		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(opts.timeout, opts.tui, seconds => {
				this.countdownSeconds = seconds;
				this.menu?.setTitle(this.baseTitle + " (" + seconds + "s)");
			}, () => this.cancel());
		}
	}

	invalidate(): void {
		this.menu?.invalidate();
		this.painted = -1;
	}

	render(width: number): string[] {
		if (this.disposed) return [];
		if (this.menu) {
			this.fallback.columns = width;
			return this.menu.render(width);
		}
		if (this.details === undefined) return [];
		const rows = Math.max(1, this.terminal?.rows ?? 24);
		this.painted = -1;
		this.paintedRows = rows;
		this.paintedColumns = this.terminal?.columns ?? width;
		if (rows < MIN_DETAIL_ROWS || width < MIN_DIALOG_COLUMNS || width > this.paintedColumns) {
			this.viewportRows = 0;
			return [truncateToWidth("放大窗口 · " + keyDisplayText("tui.select.cancel") + " 取消", Math.max(1, width))];
		}
		if (width !== this.detailWidth || this.detailCachePage !== this.detailPage) {
			const start = detailWindowBoundary(this.details, this.detailPage);
			const end = detailWindowBoundary(this.details, this.detailPage + 1);
			this.detailLines = wrapTextWithAnsi(sanitizeDialogText(this.details.slice(start, end)), Math.max(1, width - 2));
			this.detailWidth = width;
			this.detailCachePage = this.detailPage;
		}
		const label = this.detailChoices[this.selectedIndex] ?? "";
		const compact = rows < this.options.length + 5;
		const chrome = compact ? 2 : 3;
		// Reserve detail rows first. Other choices can scroll out of view.
		const choiceSpace = rows - chrome - 2;
		if (this.expandedIndex !== this.selectedIndex || this.expandedWidth !== width || this.expandedSpace !== choiceSpace) {
			this.expandedSpace = choiceSpace;
			this.expandedIndex = this.selectedIndex;
			this.expandedWidth = width;
			const labelWidth = visibleWidth(label);
			const room = width - 3;
			this.expanded = !hasChoiceText(label) || labelWidth === 0 || labelWidth > room * choiceSpace ? []
				: labelWidth <= room ? [label] : wrapTextWithAnsi(label, room);
			for (let i = 0; i < this.expanded.length; i++) {
				if (visibleWidth(this.expanded[i]!) > room) {
					this.expanded = [];
					break;
				}
			}
		}
		const fits = this.expanded.length > 0 && this.expanded.length <= choiceSpace;
		const extra = fits ? this.expanded.length - 1 : 0;
		const count = Math.min(this.options.length, Math.max(1, rows - chrome - 2 - extra));
		const first = Math.max(0, Math.min(this.selectedIndex - Math.floor(count / 2), this.options.length - count));
		this.viewportRows = Math.max(1, rows - count - chrome - extra);
		this.detailOffset = Math.max(0, Math.min(this.detailOffset, this.detailLines.length - this.viewportRows));
		const last = Math.min(this.detailLines.length, this.detailOffset + this.viewportRows);
		const pages = Math.ceil(this.details.length / DETAIL_WINDOW_STRIDE);
		const scroll = pages > 1 || this.detailLines.length > this.viewportRows;
		const timer = this.countdownSeconds === undefined ? "" : this.countdownSeconds + "s";
		let position = timer;
		if (scroll) {
			const range = (this.detailOffset + 1) + "–" + last + "/" + this.detailLines.length;
			const section = pages > 1 ? (this.detailPage + 1) + "/" + pages + " " : "";
			const full = section + range + (timer ? "  " + timer : "");
			position = visibleWidth(full) + 9 <= width ? full : timer || section || range;
		}
		if (count < this.options.length) position = (this.selectedIndex + 1) + "/" + this.options.length + " " + position;
		const lines: string[] = [];
		if (!compact) lines.push(panelRule(width));
		lines.push(panelTitle(this.detailHeader, position, width));
		for (let i = this.detailOffset; i < last; i++) lines.push(" " + this.detailLines[i]!);
		for (let i = first; i < first + count; i++) {
			if (i === this.selectedIndex && fits) {
				lines.push(panelRow(this.expanded[0]!, true, width));
				for (let j = 1; j < this.expanded.length; j++) {
					const text = this.expanded[j]!;
					lines.push(theme.bg("selectedBg", "  " + text + " ".repeat(Math.max(0, width - 2 - visibleWidth(text)))));
				}
				this.painted = i;
			} else {
				lines.push(panelRow(this.detailChoices[i]!, i === this.selectedIndex, width));
			}
		}
		if (fits) lines.push(panelHint(width, "确认", "取消", scroll ? "←→ 详情" : ""));
		else lines.push(theme.fg("error", truncateToWidth(" 放大窗口查看完整选项 · " + keyDisplayText("tui.select.cancel") + " 取消", width)));
		return lines;
	}

	readonly selectionPaging = true;
	readonly guardPasteKeys = true;
	get batchViMotion(): boolean { return this.menu?.batchViMotion ?? false; }
	private readonly paste = new PasteBuffer();

	acceptPaste(_text: string): void {
		/* A choice never accepts pasted decisions. */
	}

	handleInput(keyData: string): void {
		keyData = this.paste.key(keyData, this);
		if (!keyData) return;
		if (this.disposed || isKeyRelease(keyData)) return;
		if (this.menu) {
			if (this.onToggleToolsExpanded && getKeybindings().matches(keyData, "app.tools.expand")) this.onToggleToolsExpanded();
			else this.menu.handleInput(keyData);
			return;
		}
		if (this.details !== undefined) {
			const kb = getKeybindings();
			const pageUp = matchesKey(keyData, "left") || kb.matches(keyData, "tui.select.pageUp");
			if (pageUp || matchesKey(keyData, "right") || kb.matches(keyData, "tui.select.pageDown")) {
				this.painted = -1;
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
			if (this.viewportRows === 0 || (this.terminal?.rows ?? 24) < MIN_DETAIL_ROWS || (this.terminal?.columns ?? 80) < MIN_DIALOG_COLUMNS) {
				if (getKeybindings().matches(keyData, "tui.select.cancel")) this.cancel();
				return;
			}
		}
		const kb = getKeybindings();
		if (kb.matches(keyData, "app.tools.expand")) {
			this.onToggleToolsExpanded?.();
		} else if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			if (this.selectedIndex > 0) this.painted = -1;
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		} else if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			if (this.selectedIndex + 1 < this.options.length) this.painted = -1;
			this.selectedIndex = Math.min(this.options.length - 1, this.selectedIndex + 1);
		} else if (kb.matches(keyData, "tui.select.confirm")) {
			if (this.details !== undefined) {
				if (this.detailSubmitted || isKeyRepeat(keyData) || this.selectedIndex !== this.painted) return;
				if (this.terminal && (this.paintedRows !== this.terminal.rows || this.terminal.columns !== undefined && this.paintedColumns !== this.terminal.columns)) return;
				this.detailSubmitted = true;
			}
			const selected = this.options[this.selectedIndex];
			if (selected) this.select(selected);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.cancel();
		}
	}

	private select(value: string): void {
		const select = this.onSelectCallback;
		this.dispose();
		select(value);
	}

	dispose(): void {
		this.paste.clear();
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
		this.expanded = [];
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
