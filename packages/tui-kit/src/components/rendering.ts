import { DialogPages, type Input, matchesParsedKey, parseKeyId, truncatePanelText, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@super-pi/tui";
import { MENU_BINDINGS } from "./contracts.ts";
import type { MenuScreenComponent, RenderHost, MenuBinding, MenuKeybindings, MenuScreenComponentOptions } from "./contracts.ts";

const ALT_ARROWS = { up: parseKeyId("alt+up")!, down: parseKeyId("alt+down")!, label: "Alt+↑↓ 详情   " };
const ALT_PAGES = { up: parseKeyId("alt+pageUp")!, down: parseKeyId("alt+pageDown")!, label: "Alt+PgUp/PgDn 详情   " };
const CTRL_PAGES = { up: parseKeyId("ctrl+pageUp")!, down: parseKeyId("ctrl+pageDown")!, label: "Ctrl+PgUp/PgDn 详情   " };

const WHITESPACE_PATTERN = /\s+/gu;

export function focusRow(theme: Pick<MenuScreenComponentOptions<string, string>["theme"], "fg" | "bg">, text: string, width?: number): string {
	if (!theme.bg) return theme.fg("accent", text);
	const line = text.startsWith("→ ") ? "› " + text.slice(2) : text;
	return theme.bg("selectedBg", width === undefined ? line : line + " ".repeat(Math.max(0, width - visibleWidth(line))));
}

export function truncateOwnedLines(lines: string[], width: number): string[] {
	for (let index = 0; index < lines.length; index++) lines[index] = truncateToWidth(lines[index]!, width, "");
	return lines;
}

export function appendMutedLines(target: string[], lines: readonly string[], width: number, theme: MenuScreenComponentOptions<string, string>["theme"]): void {
	for (const line of lines) {
		for (const wrapped of wrapTextWithAnsi(theme.fg("muted", safeMenuText(line)), width)) target.push(wrapped);
	}
}

export function getSearchLabel(item: { label: string }): string { return item.label; }
export function getSearchText(item: { text: string }): string { return item.text; }

export function findItemIndex<T extends { item: { id: string } }>(items: readonly T[], id: string | undefined): number {
	for (let index = 0; index < items.length; index++) if (items[index]!.item.id === id) return index;
	return -1;
}

export function findValueIndex(items: readonly { value: string }[], value: string | undefined): number {
	for (let index = 0; index < items.length; index++) if (items[index]!.value === value) return index;
	return -1;
}

export function findItem<T extends { id: string }>(items: readonly T[], id: string | undefined): T | undefined {
	for (const item of items) if (item.id === id) return item;
	return undefined;
}

/** Owned by one screen. Keep the controls visible and page only the explanatory text. */
export class MenuWindow {
	private readonly host: RenderHost;
	private readonly pages = new DialogPages();
	private base = "";
	private note = "";
	private details?: readonly string[];
	private disposeRequested = false;
	private readonly paging?: typeof ALT_ARROWS;

	constructor(host: RenderHost, keybindings: MenuKeybindings, lines?: readonly string[]) {
		this.host = host;
		let arrows = true, altPages = true, ctrlPages = true;
		for (const binding of MENU_BINDINGS) for (const key of keybindings.getKeys(binding)) {
			const normalized = key.toLowerCase();
			if (normalized === "alt+up" || normalized === "alt+down" || normalized === "alt+p" || normalized === "alt+n") arrows = false;
			if (normalized === "alt+pageup" || normalized === "alt+pagedown") altPages = false;
			if (normalized === "ctrl+pageup" || normalized === "ctrl+pagedown") ctrlPages = false;
		}
		this.paging = arrows ? ALT_ARROWS : altPages ? ALT_PAGES : ctrlPages ? CTRL_PAGES : undefined;
		if (lines) for (const line of lines) this.base += (this.base ? "\n" : "") + safeMenuText(line);
		this.pages.reset(this.base);
	}

	attach(component: MenuScreenComponent): void {
		const input = component.handleInput;
		const dispose = component.dispose;
		component.selectionPaging = true;
		component.handleInput = data => {
			if (this.disposeRequested) return;
			if (this.pages.overflowing && this.paging && (matchesParsedKey(data, this.paging.up) || matchesParsedKey(data, this.paging.down))) {
				this.pages.move(matchesParsedKey(data, this.paging.down));
				this.host.requestRender();
				return;
			}
			input.call(component, data);
		};
		component.dispose = () => {
			this.disposeRequested = true;
			this.base = this.note = "";
			this.details = undefined;
			this.pages.reset();
			dispose?.call(component);
		};
	}

	get rows(): number { return Math.max(1, this.host.terminal.rows - 1); }

	limit(search: boolean): number {
		const rows = this.rows;
		return Math.max(1, rows - Number(rows >= 3) - Number(rows >= 4) - Number(rows >= 6) -
			Number(search && rows >= 2) - (rows >= 8 ? 2 : Number(rows >= 5)));
	}

	render<ScreenId extends string, ActionId extends string>(
		options: MenuScreenComponentOptions<ScreenId, ActionId>, width: number, content: readonly string[],
		destination: "back" | "close", action: string, search?: Input, note = "", details?: readonly string[],
	): string[] {
		if (this.disposeRequested) return [];
		const { theme, screen, keybindings } = options;
		const rows = this.rows;
		const cols = Math.min(96, Math.max(1, width));
		if (note !== this.note || details !== this.details) {
			this.note = note;
			this.details = details;
			let source = this.base;
			if (note) source += (source ? "\n" : "") + safeMenuText(note);
			if (details) for (const line of details) source += (source ? "\n" : "") + safeMenuText(line);
			this.pages.reset(source);
		}
		const header = rows >= 4;
		const footer = rows >= 3;
		const rule = rows >= 6;
		const showSearch = search && (rows >= 2 || action === "submit");
		const space = rows - Number(header) - Number(rule) - Number(footer) - Number(!!showSearch) - content.length;
		this.pages.layout(cols - 2, space);
		const hasText = this.base || note || details?.length;
		const paged = hasText && space > 0 && this.pages.overflowing;
		const lines: string[] = [];
		if (rule) lines.push(theme.fg("borderMuted", "─".repeat(width)));
		if (header) {
			const count = paged ? "  " + this.pages.position : "";
			const name = truncatePanelText(" " + safeMenuText(screen.title), Math.max(1, cols - visibleWidth(count)));
			lines.push(theme.fg("accent", theme.bold(name)) + theme.fg("muted", count));
		}
		if (hasText && space > 0) for (let i = this.pages.offset; i < this.pages.end; i++) {
			lines.push(theme.fg("muted", " " + this.pages.lines[i]!));
		}
		if (showSearch) lines.push(search!.render(cols)[0]!);
		for (const row of content) lines.push(row);
		if (footer) {
			const confirm = action === "submit" ? "tui.input.submit" : "tui.select.confirm";
			const enter = bindingText(keybindings, confirm);
			const cancel = bindingText(keybindings, "tui.select.cancel", "ctrl+c") || "ctrl+c";
			const verb = action === "submit" ? "提交" : action === "change" ? "更改" : action === "toggle" ? "勾选" : "选择";
			const keys = (action && enter ? enter + " " + verb + "  " : "") + cancel + (destination === "back" ? " 返回" : " 关闭");
			const page = paged && this.paging ? this.paging.label : "";
			lines.push(theme.fg("dim", truncatePanelText(" " + page + keys, cols)));
		}
		return truncateOwnedLines(lines, width);
	}
}

export function renderFrame<ScreenId extends string, ActionId extends string>(
	title: string,
	lines: readonly string[],
	content: readonly string[],
	destination: "back" | "close",
	width: number,
	options: MenuScreenComponentOptions<ScreenId, ActionId>,
	confirmAction = "select",
): string[] {
	const safeWidth = Math.max(1, width);
	const result = wrapTextWithAnsi(
			options.theme.fg("accent", options.theme.bold(safeMenuText(title))),
			safeWidth,
		);
	appendMutedLines(result, lines, safeWidth, options.theme);
	if (content.length > 0) {
		result.push("");
		for (const line of content) result.push(line);
	}
	for (const line of wrapTextWithAnsi(
			options.theme.fg("dim", menuHint(options.keybindings, destination, confirmAction)),
			safeWidth,
		)) result.push(line);
	return truncateOwnedLines(result, safeWidth);
}

export function menuHint(
	keybindings: MenuKeybindings,
	destination: "back" | "close",
	confirmAction: string,
) {
	const up = bindingText(keybindings, "tui.select.up");
	const down = bindingText(keybindings, "tui.select.down");
	const confirm = bindingText(keybindings, "tui.select.confirm");
	const cancel = bindingText(keybindings, "tui.select.cancel", "ctrl+c");
	let hint = up || down ? `${up}${up && down ? "/" : ""}${down} navigate` : "";
	if (confirm && confirmAction) hint += (hint ? " • " : "") + `${confirm} ${confirmAction}`;
	if (cancel) hint += (hint ? " • " : "") + `${cancel} ${destination}`;
	if (destination === "back") hint += (hint ? " • " : "") + "ctrl+c close";
	return hint;
}

function bindingText(keybindings: MenuKeybindings, binding: MenuBinding, excluded?: string) {
	let text = "";
	for (const key of keybindings.getKeys(binding)) {
		if (key === excluded) continue;
		const label = key === "up" ? "↑" : key === "down" ? "↓" : key === "escape" ? "esc" : safeMenuText(key);
		if (label) text += (text ? "/" : "") + label;
	}
	return text;
}

export function safeMenuText(value: unknown) {
	return replaceTerminalControls(value).replace(WHITESPACE_PATTERN, " ").trim();
}

export function handleSearchInput(input: Input, data: string) {
	input.handleInput(data);
	const value = replaceTerminalControls(input.getValue());
	if (value === input.getValue()) return;
	// Older supported TUI hosts preserve the current cursor in setValue.
	if (typeof input.normalizeValue === "function") input.normalizeValue(value);
	else input.setValue(value);
}

export function replaceTerminalControls(value: unknown) {
	let text = "";
	for (const character of typeof value === "string" ? value : String(value)) {
		const codePoint = character.codePointAt(0) ?? 0;
		text += codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) ? " " : character;
	}
	return text;
}
