import { PasteBuffer } from "@super-pi/tui";
import {
	getKeybindings, Input, isKeyRelease, isKeyRepeat, matchesParsedKey, parseKeyId, RELEASE_COMPONENT_RENDER_CACHE,
	truncatePanelText, truncateToWidth, visibleWidth, type OverlayOptions, type TUI,
} from "@super-pi/tui";
import type { ExtensionUISelectOptions } from "../../../core/extensions/types.ts";
import { theme } from "../theme/theme.ts";
import { DialogPages } from "@super-pi/tui";
import { keyDisplayText } from "./keybinding-hints.ts";
import { sanitizeDialogChoice, sanitizeDialogText } from "./selector-text.ts";

// Cover the old composer across the whole screen. Cap only the readable content.
const FOOTER_ROWS = 1;
const LEFT = parseKeyId("left")!;
const RIGHT = parseKeyId("right")!;
const HOME = parseKeyId("home")!;
const END = parseKeyId("end")!;
const PREVIOUS = parseKeyId("k")!;
const NEXT = parseKeyId("j")!;
const REFRESH = parseKeyId("r")!;
const SHIFT_REFRESH = parseKeyId("shift+r")!;
export const MENU_OVERLAY: OverlayOptions = {
	anchor: "bottom-left", width: "100%", maxHeight: "100%", margin: { bottom: FOOTER_ROWS },
};
export const CONTENT_COLUMNS = 96;
type Presentation = NonNullable<ExtensionUISelectOptions["menu"]>;
type Row = NonNullable<Presentation["rows"]>[number];

export function menuHeight(rows: number): number {
	return Math.max(1, rows - FOOTER_ROWS);
}

export function panelRule(width: number): string {
	return theme.fg("borderMuted", "─".repeat(width));
}

function titleSpace(position: string, width: number): number {
	const room = Math.max(0, width - 2);
	const reserved = visibleWidth(position) + 1;
	return position && reserved + 5 <= room ? room - reserved : room;
}

export function panelTitle(title: string, position: string, width: number): string {
	const room = Math.max(0, width - 2);
	const space = titleSpace(position, width);
	const right = space === room ? "" : position;
	const left = truncatePanelText(title, space);
	return " " + theme.fg("accent", theme.bold(left)) +
		(right ? " ".repeat(Math.max(0, room - visibleWidth(left) - visibleWidth(right))) + theme.fg("muted", right) : "");
}

function metadataSpace(room: number, columns: number): number {
	// Keep at least eight columns for the label and two for the gap.
	if (!columns || room < 20) return 0;
	return Math.min(Math.max(12, columns + 2), room - 8);
}

function labelSpace(width: number, status: string, meta: string): number {
	const room = width - 3;
	const statusWidth = status ? visibleWidth(status) + 2 : 0;
	const afterStatus = room - (statusWidth + 8 <= room ? statusWidth : 0);
	return afterStatus - metadataSpace(afterStatus, meta ? visibleWidth(meta) : 0);
}

export function panelRow(label: string, active: boolean, width: number, status = "", meta = "", tone: Row["tone"] = "muted"): string {
	const room = width - 3;
	const statusWidth = status ? visibleWidth(status) + 2 : 0;
	const showStatus = statusWidth > 0 && statusWidth + 8 <= room;
	let metaColumns = meta ? visibleWidth(meta) : 0;
	const metaWidth = metadataSpace(room - (showStatus ? statusWidth : 0), metaColumns);
	const showMeta = metaWidth > 0;
	if (showMeta && metaColumns > metaWidth - 2) {
		meta = truncatePanelText(meta, metaWidth - 2, "…");
		metaColumns = visibleWidth(meta);
	}
	const text = truncatePanelText(label, Math.max(0, room - (showStatus ? statusWidth : 0) - (showMeta ? metaWidth : 0)));
	let line = (active ? "› " : "  ") + text;
	if (showStatus || showMeta || active) {
		line += " ".repeat(Math.max(0, room - visibleWidth(text) - (showStatus ? visibleWidth(status) : 0) - (showMeta ? metaWidth : 0)));
	}
	if (showStatus) line += active ? status : theme.fg(tone === "success" || tone === "warning" || tone === "error" ? tone : "muted", status);
	if (showMeta) line += " ".repeat(metaWidth - metaColumns) + (active ? meta : theme.fg("muted", meta));
	return active ? theme.bg("selectedBg", line + " ") : line;
}

export function panelHint(width: number, confirm: string, cancel: string, extra = ""): string {
	const up = keyDisplayText("tui.select.up");
	const down = keyDisplayText("tui.select.down");
	const move = up === "Up" && down === "Down" ? "↑↓" : up + "/" + down;
	const enter = keyDisplayText("tui.select.confirm") + " " + confirm;
	const keys = keyDisplayText("tui.select.cancel");
	const back = (keys === "Escape/Ctrl+C" ? "Esc" : keys) + " " + cancel;
	if (!confirm) return theme.fg("dim", truncatePanelText(" " + (extra ? extra + "  " : "") + back, width));
	const actions = enter + (extra ? "   " + extra : "") + "   " + back;
	const full = move + " 选择   " + actions;
	const compact = enter + "  " + (extra ? extra + "  " : "") + back;
	const text = visibleWidth(full) < width ? full : visibleWidth(actions) < width ? actions : compact;
	return theme.fg("dim", truncatePanelText(" " + text, width));
}

/** One immutable source snapshot per open. Filtering changes indices, never the return values. */
export class MenuPanel {
	private title: string;
	private options: string[];
	private rows: Row[] = [];
	private search: string[] = [];
	// Keep one source-sized numeric buffer across filters. Only the live prefix is selectable.
	private indices: number[] = [];
	private count = 0;
	private input?: Input;
	private selected = 0;
	private top = 0;
	private capacity = 0;
	private terminal?: Pick<TUI["terminal"], "rows" | "columns">;
	private done?: (value?: string) => void;
	private confirm: string;
	private back: string;
	private shortcuts = "";
	private tab = -1;
	private refresh = -1;
	private resume?: Presentation["resume"];
	private width = -1;
	private height = -1;
	private columns = -1;
	private frame?: string[];
	private painted = -1;
	private first = -1;
	private hasFocus = false;
	private inspecting = false;
	private readonly preview = new DialogPages();
	private readonly prompt = new DialogPages();
	private inspectable = false;
	private clippedTitle = false;

	constructor(title: string, values: string[], menu: Presentation, terminal: Pick<TUI["terminal"], "rows" | "columns">, done: (value?: string) => void) {
		this.title = sanitizeDialogText(title);
		this.prompt.reset(this.title);
		this.terminal = terminal;
		this.done = done;
		this.options = values.slice();
		this.confirm = sanitizeDialogChoice(menu.confirmLabel ?? "确认");
		this.back = sanitizeDialogChoice(menu.cancelLabel ?? "关闭");
		this.resume = menu.resume;
		if (menu.searchable) this.input = new Input();
		else if (menu.footer) {
			for (const item of menu.footer) {
				if (!Number.isInteger(item.index) || item.index < 0 || item.index >= values.length) continue;
				if (item.key === "tab" ? this.tab >= 0 : item.key !== "r" || this.refresh >= 0) continue;
				const key = item.key === "tab" ? keyDisplayText("tui.input.tab") : "R";
				if (!key) continue;
				if (item.key === "tab") this.tab = item.index;
				else this.refresh = item.index;
				this.shortcuts += (this.shortcuts ? "  " : "") + key + " " + sanitizeDialogChoice(item.label);
			}
		}
		for (let i = 0; i < values.length; i++) {
			const source = menu.rows?.[i];
			const label = sanitizeDialogChoice(source?.label ?? values[i]!);
			const status = sanitizeDialogChoice(source?.status ?? "");
			const fullMeta = sanitizeDialogChoice(source?.meta ?? "");
			const meta = truncatePanelText(fullMeta, 32, "…");
			this.rows.push({ label, status, meta, tone: source?.tone });
			if (this.input) this.search.push((label + " " + status + " " + fullMeta).toLowerCase());
			if (i !== this.tab && i !== this.refresh) this.indices.push(i);
		}
		this.count = this.indices.length;
		if (this.input && this.resume?.query) {
			const query = sanitizeDialogChoice(this.resume.query);
			this.input.setValue(query);
			this.filter(query);
		}
		const initial = this.indices.indexOf(this.resume?.index ?? menu.initialIndex ?? 0);
		if (initial >= 0 && initial < this.count) this.selected = initial;
		if (Number.isSafeInteger(this.resume?.top)) this.top = this.resume!.top!;
	}

	get focused(): boolean { return this.hasFocus; }
	set focused(value: boolean) {
		this.hasFocus = value;
		if (this.input) this.input.focused = value;
		this.invalidate();
	}

	setTitle(title: string): void {
		this.title = sanitizeDialogText(title);
		this.prompt.reset(this.title);
		this.invalidate();
	}

	invalidate(): void { this.frame = undefined; }

	render(width: number): string[] {
		if (!this.terminal) return [];
		const height = menuHeight(this.terminal.rows);
		const sameSize = this.width === width && this.height === height && this.columns === this.terminal.columns;
		this.columns = this.terminal.columns;
		if (sameSize && this.frame && this.painted === this.selected) return this.frame;
		this.width = width;
		this.height = height;
		const content = Math.min(width, CONTENT_COLUMNS);
		if (this.inspecting) {
			this.preview.layout(content - 2, height - 1);
			const detail: string[] = [];
			for (let i = this.preview.offset; i < this.preview.end; i++) {
				detail.push(truncateToWidth(" " + this.preview.lines[i]!, width));
			}
			if (height > 1) detail.push(truncateToWidth(theme.fg("dim", " ← 返回  " + this.preview.position), width));
			this.painted = this.selected;
			return this.frame = detail;
		}
		const header = height >= 4;
		const rule = height >= 6;
		const footer = height >= 2;
		const search = !!this.input;
		let promptRows = 0;
		if (header) {
			const reserve = titleSpace(this.count + "–" + this.count + " / " + this.count, content);
			this.prompt.layout(reserve, Math.max(1, Math.min(4, height - 4)));
			promptRows = Math.max(1, this.prompt.end);
		}
		const available = height - promptRows - Number(rule) - Number(footer) - Number(search);
		if (available < 1 || width < 8) {
			this.invalidate();
			this.capacity = 0;
			return [truncateToWidth(keyDisplayText("tui.select.cancel") + " 关闭", width)];
		}
		const count = this.count;
		this.capacity = Math.min(available, Math.max(5, Math.floor(height * 0.6)));
		this.top = Math.max(0, Math.min(this.top, count - this.capacity, this.selected));
		if (this.selected >= this.top + this.capacity) this.top = this.selected - this.capacity + 1;
		const end = Math.min(count, this.top + this.capacity);
		const priorFrame = sameSize ? this.frame : undefined;
		const previous = this.first === this.top ? priorFrame : undefined;
		const frame: string[] = [];
		if (rule) frame.push(previous?.[frame.length] ?? panelRule(width));
		if (!header) this.clippedTitle = this.title.length > 0;
		else if (previous) frame.push(previous[frame.length]!);
		else {
			const position = count > this.capacity ? (this.top + 1) + "–" + end + " / " + count : String(count);
			const title = this.prompt.lines[0] ?? "";
			this.clippedTitle = this.prompt.overflowing || visibleWidth(title) > titleSpace(position, content);
			frame.push(panelTitle(title, visibleWidth(title) > titleSpace(position, content) ? "" : position, content));
		}
		for (let line = 1; line < promptRows; line++) {
			frame.push(previous?.[frame.length] ?? theme.fg("muted", truncateToWidth(" " + this.prompt.lines[line]!, content)));
		}
		if (this.input) frame.push(previous?.[frame.length] ?? this.input.render(content)[0]!);
		if (!count) frame.push(theme.fg("muted", this.input ? "  无匹配" : "  暂无选项"));
		for (let i = this.top; i < end; i++) {
			if (priorFrame && i >= this.first && i < this.first + this.capacity && i !== this.selected && i !== this.painted) {
				frame.push(priorFrame[frame.length + this.top - this.first]!);
				continue;
			}
			const row = this.rows[this.indices[i]!]!;
			frame.push(panelRow(row.label, i === this.selected, content, row.status, row.meta, row.tone));
		}
		const current = count ? this.rows[this.indices[this.selected]!] : undefined;
		const inspectable = !this.input && !!current &&
			(visibleWidth(current.label) > labelSpace(content, current.status ?? "", current.meta ?? "") || this.clippedTitle);
		if (footer) frame.push(previous && inspectable === this.inspectable ? previous[frame.length]!
			: panelHint(content, count ? this.confirm : "", this.back, inspectable ? (this.shortcuts ? this.shortcuts + "  " : "") + "→ 详情" : this.shortcuts));
		this.inspectable = inspectable;
		this.painted = this.selected;
		this.first = this.top;
		return this.frame = frame;
	}

	readonly selectionPaging = true;
	readonly guardPasteKeys = true;
	get batchEdits(): boolean { return !!this.input; }
	get batchViMotion(): boolean { return !this.input; }
	private readonly paste = new PasteBuffer();

	acceptPaste(text: string): void {
		if (!this.input || !this.done) return;
		this.input.acceptPaste(text);
		const value = sanitizeDialogChoice(this.input.getValue());
		this.input.normalizeValue(value);
		this.filter(value);
		this.invalidate();
	}

	handleInput(key: string): void {
		key = this.paste.key(key, this);
		if (!key) return;
		if (!this.done || !this.terminal || isKeyRelease(key)) return;
		const kb = getKeybindings();
		if (this.inspecting) {
			this.invalidate();
			if (matchesParsedKey(key, LEFT) || kb.matches(key, "tui.select.cancel")) {
				this.inspecting = false;
				this.preview.reset();
				this.invalidate();
			} else if (kb.matches(key, "tui.select.pageUp")) this.preview.move(false);
			else if (kb.matches(key, "tui.select.pageDown")) this.preview.move(true);
			else if (kb.matches(key, "tui.select.up")) this.preview.move(false, true);
			else if (kb.matches(key, "tui.select.down")) this.preview.move(true, true);
			return;
		}
		if (kb.matches(key, "tui.select.cancel")) return this.cancel();
		if (!this.capacity || this.terminal.columns !== this.columns || menuHeight(this.terminal.rows) !== this.height) return;
		if (this.inspectable && matchesParsedKey(key, RIGHT)) {
			this.inspecting = true;
			this.preview.reset(this.title + "\n" + this.rows[this.indices[this.selected]!]!.label);
			this.invalidate();
			return;
		}
		const last = Math.max(0, this.count - 1);
		if (kb.matches(key, "tui.select.up") || (!this.input && matchesParsedKey(key, PREVIOUS))) this.selected = Math.max(0, this.selected - 1);
		else if (kb.matches(key, "tui.select.down") || (!this.input && matchesParsedKey(key, NEXT))) this.selected = Math.min(last, this.selected + 1);
		else if (kb.matches(key, "tui.select.pageUp")) this.selected = Math.max(0, this.selected - this.capacity);
		else if (kb.matches(key, "tui.select.pageDown")) this.selected = Math.min(last, this.selected + this.capacity);
		else if (!this.input && matchesParsedKey(key, HOME)) this.selected = 0;
		else if (!this.input && matchesParsedKey(key, END)) this.selected = last;
		else if (this.tab >= 0 && kb.matches(key, "tui.input.tab")) {
			if (!isKeyRepeat(key)) this.finish(this.options[this.tab]);
		} else if (this.refresh >= 0 && (key === "R" || matchesParsedKey(key, REFRESH) || matchesParsedKey(key, SHIFT_REFRESH))) {
			if (!isKeyRepeat(key)) this.finish(this.options[this.refresh]);
		} else if (kb.matches(key, "tui.select.confirm")) {
			const index = this.count ? this.indices[this.selected] : undefined;
			if (index !== undefined && this.painted === this.selected && !isKeyRepeat(key)) this.finish(this.options[index]);
		} else if (this.input) {
			const before = this.input.getValue();
			this.input.handleInput(key);
			this.invalidate();
			const raw = this.input.getValue();
			if (before === raw) return;
			const value = sanitizeDialogChoice(raw);
			if (raw !== value) this.input.setValue(value);
			this.filter(value);
		}
	}

	private filter(value: string): void {
		const query = value.toLowerCase();
		let used = 0;
		for (let i = 0; i < this.search.length; i++) if (i !== this.tab && i !== this.refresh && this.search[i]!.includes(query)) this.indices[used++] = i;
		this.count = used;
		this.painted = -1;
		this.selected = this.top = 0;
	}

	private finish(value?: string): void {
		const done = this.done;
		if (this.resume) {
			this.resume.query = this.input?.getValue();
			this.resume.index = this.count ? this.indices[this.selected] : undefined;
			this.resume.top = this.top;
		}
		this.dispose();
		done?.(value);
	}

	cancel(): void { this.finish(); }

	dispose(): void {
		this.paste.clear();
		this.done = this.terminal = this.input = this.frame = undefined;
		this.resume = undefined;
		this.shortcuts = "";
		this.options = [];
		this.indices = [];
		this.count = 0;
		this.rows = [];
		this.search = [];
		this.preview.reset();
		this.prompt.reset();
		this.title = this.confirm = this.back = "";
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void { this.dispose(); }
}
