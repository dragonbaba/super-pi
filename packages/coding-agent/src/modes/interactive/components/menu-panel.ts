import { PasteBuffer } from "@super-pi/tui";
import {
	getKeybindings, Input, isKeyRelease, isKeyRepeat, matchesKey, RELEASE_COMPONENT_RENDER_CACHE,
	truncateToWidth, visibleWidth, type OverlayOptions, type TUI,
} from "@super-pi/tui";
import type { ExtensionUISelectOptions } from "../../../core/extensions/types.ts";
import { theme } from "../theme/theme.ts";
import { DialogPages } from "@super-pi/tui";
import { keyDisplayText } from "./keybinding-hints.ts";
import { sanitizeDialogChoice, sanitizeDialogText } from "./selector-text.ts";

// Cover the old composer across the whole screen. Cap only the readable content.
const FOOTER_ROWS = 1;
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
	const left = truncateToWidth(title, space);
	return " " + theme.fg("accent", theme.bold(left)) +
		(right ? " ".repeat(Math.max(0, room - visibleWidth(left) - visibleWidth(right))) + theme.fg("muted", right) : "");
}

export function panelRow(label: string, active: boolean, width: number, status = "", meta = "", tone: Row["tone"] = "muted"): string {
	const room = width - 3;
	const metaWidth = meta ? Math.max(12, visibleWidth(meta) + 2) : 0;
	const statusWidth = status ? visibleWidth(status) + 2 : 0;
	const showStatus = statusWidth > 0 && statusWidth + 8 <= room;
	const showMeta = metaWidth > 0 && metaWidth + (showStatus ? statusWidth : 0) + 8 <= room;
	const text = truncateToWidth(label, Math.max(0, room - (showStatus ? statusWidth : 0) - (showMeta ? metaWidth : 0)));
	let line = (active ? "› " : "  ") + text;
	if (showStatus || showMeta || active) {
		line += " ".repeat(Math.max(0, room - visibleWidth(text) - (showStatus ? visibleWidth(status) : 0) - (showMeta ? metaWidth : 0)));
	}
	if (showStatus) line += active ? status : theme.fg(tone, status);
	if (showMeta) line += " ".repeat(metaWidth - visibleWidth(meta)) + (active ? meta : theme.fg("muted", meta));
	return active ? theme.bg("selectedBg", line + " ") : line;
}

export function panelHint(width: number, confirm: string, cancel: string, extra = ""): string {
	const up = keyDisplayText("tui.select.up");
	const down = keyDisplayText("tui.select.down");
	const move = up === "Up" && down === "Down" ? "↑↓" : up + "/" + down;
	const enter = keyDisplayText("tui.select.confirm") + " " + confirm;
	const keys = keyDisplayText("tui.select.cancel");
	const back = (keys === "Escape/Ctrl+C" ? "Esc" : keys) + " " + cancel;
	const actions = enter + (extra ? "   " + extra : "") + "   " + back;
	const full = move + " 选择   " + actions;
	const compact = enter + "  " + (extra ? extra + "  " : "") + back;
	const text = visibleWidth(full) < width ? full : visibleWidth(actions) < width ? actions : compact;
	return theme.fg("dim", truncateToWidth(" " + text, width));
}

/** One immutable source snapshot per open. Filtering changes indices, never the return values. */
export class MenuPanel {
	private title: string;
	private options: string[];
	private rows: Row[] = [];
	private search: string[] = [];
	private indices: number[] = [];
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
			const meta = sanitizeDialogChoice(source?.meta ?? "");
			this.rows.push({ label, status, meta, tone: source?.tone });
			if (this.input) this.search.push((label + " " + status + " " + meta).toLowerCase());
			if (i !== this.tab && i !== this.refresh) this.indices.push(i);
		}
		if (this.input && this.resume?.query) {
			const query = sanitizeDialogChoice(this.resume.query);
			this.input.setValue(query);
			this.filter(query);
		}
		const initial = this.indices.indexOf(this.resume?.index ?? menu.initialIndex ?? 0);
		if (initial >= 0) this.selected = initial;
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
		const sameSize = this.width === width && this.height === height;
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
			return detail;
		}
		const header = height >= 4;
		const rule = height >= 6;
		const footer = height >= 2;
		const search = !!this.input;
		let promptRows = 0;
		if (header) {
			this.prompt.layout(content - 2, Math.max(1, Math.min(4, height - 4)));
			promptRows = Math.max(1, this.prompt.end);
		}
		const available = height - promptRows - Number(rule) - Number(footer) - Number(search);
		if (available < 1 || width < 8) {
			this.invalidate();
			this.capacity = 0;
			return [truncateToWidth(keyDisplayText("tui.select.cancel") + " 关闭", width)];
		}
		const count = this.indices.length;
		this.capacity = Math.min(available, Math.max(5, Math.floor(height * 0.6)));
		this.top = Math.max(0, Math.min(this.top, count - this.capacity, this.selected));
		if (this.selected >= this.top + this.capacity) this.top = this.selected - this.capacity + 1;
		const end = Math.min(count, this.top + this.capacity);
		const previous = sameSize && this.first === this.top ? this.frame : undefined;
		const frame: string[] = [];
		if (rule) frame.push(previous?.[frame.length] ?? panelRule(width));
		if (!header) this.clippedTitle = this.title.length > 0;
		else if (previous) frame.push(previous[frame.length]!);
		else {
			const position = count > this.capacity ? (this.top + 1) + "–" + end + " / " + count : String(count);
			const title = this.prompt.lines[0] ?? "";
			this.clippedTitle = this.prompt.overflowing || visibleWidth(title) > titleSpace(position, content);
			frame.push(panelTitle(title, position, content));
		}
		for (let line = 1; line < promptRows; line++) {
			frame.push(previous?.[frame.length] ?? theme.fg("muted", truncateToWidth(" " + this.prompt.lines[line]!, content)));
		}
		if (this.input) frame.push(previous?.[frame.length] ?? this.input.render(content)[0]!);
		if (!count) frame.push(theme.fg("muted", "  无匹配"));
		for (let i = this.top; i < end; i++) {
			if (previous && i !== this.selected && i !== this.painted) {
				frame.push(previous[frame.length]!);
				continue;
			}
			const row = this.rows[this.indices[i]!]!;
			frame.push(panelRow(row.label, i === this.selected, content, row.status, row.meta, row.tone));
		}
		const current = this.rows[this.indices[this.selected]!];
		const inspectable = !this.input && !!current && !this.shortcuts &&
			(visibleWidth(current.label) > content - 3 || this.clippedTitle);
		if (footer) frame.push(previous && inspectable === this.inspectable ? previous[frame.length]!
			: panelHint(content, this.confirm, this.back, inspectable ? "→ 详情" : this.shortcuts));
		this.inspectable = inspectable;
		this.painted = this.selected;
		this.first = this.top;
		return this.frame = frame;
	}

	readonly selectionPaging = true;
	readonly guardPasteKeys = true;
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
			if (matchesKey(key, "left") || kb.matches(key, "tui.select.cancel")) {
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
		if (!this.capacity || this.terminal.columns !== this.width || menuHeight(this.terminal.rows) !== this.height) return;
		if (this.inspectable && matchesKey(key, "right")) {
			this.inspecting = true;
			this.preview.reset(this.title + "\n" + this.rows[this.indices[this.selected]!]!.label);
			this.invalidate();
			return;
		}
		const last = Math.max(0, this.indices.length - 1);
		if (kb.matches(key, "tui.select.up") || (!this.input && key === "k")) this.selected = Math.max(0, this.selected - 1);
		else if (kb.matches(key, "tui.select.down") || (!this.input && key === "j")) this.selected = Math.min(last, this.selected + 1);
		else if (kb.matches(key, "tui.select.pageUp")) this.selected = Math.max(0, this.selected - this.capacity);
		else if (kb.matches(key, "tui.select.pageDown")) this.selected = Math.min(last, this.selected + this.capacity);
		else if (!this.input && matchesKey(key, "home")) this.selected = 0;
		else if (!this.input && matchesKey(key, "end")) this.selected = last;
		else if (this.tab >= 0 && kb.matches(key, "tui.input.tab")) {
			if (!isKeyRepeat(key)) this.finish(this.options[this.tab]);
		} else if (this.refresh >= 0 && matchesKey(key, "r")) {
			if (!isKeyRepeat(key)) this.finish(this.options[this.refresh]);
		} else if (kb.matches(key, "tui.select.confirm")) {
			const index = this.indices[this.selected];
			if (index !== undefined && !isKeyRepeat(key)) this.finish(this.options[index]);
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
		this.indices.length = 0;
		for (let i = 0; i < this.search.length; i++) if (this.search[i]!.includes(query)) this.indices.push(i);
		this.selected = this.top = 0;
	}

	private finish(value?: string): void {
		const done = this.done;
		if (this.resume) {
			this.resume.query = this.input?.getValue();
			this.resume.index = this.indices[this.selected];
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
		this.rows = [];
		this.search = [];
		this.preview.reset();
		this.prompt.reset();
		this.title = this.confirm = this.back = "";
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void { this.dispose(); }
}
