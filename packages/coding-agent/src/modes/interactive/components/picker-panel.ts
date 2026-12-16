import { Container, type Focusable, Input, RELEASE_COMPONENT_RENDER_CACHE, truncatePanelText, truncateToWidth, type SelectList, type Text, type TUI, visibleWidth } from "@super-pi/tui";
import { getSelectListTheme, getSettingsListTheme, theme } from "../theme/theme.ts";
import { CONTENT_COLUMNS, panelHint, panelRule, panelTitle } from "./menu-panel.ts";

function selectedRow(text: string, width: number): string {
	return theme.bg("selectedBg", text + " ".repeat(Math.max(0, width - visibleWidth(text))));
}

export function pickerTheme() {
	return { ...getSelectListTheme(), selectedRow, noMatch: () => theme.fg("muted", "  无匹配") };
}

export function settingsTheme() {
	return { ...getSettingsListTheme(), selectedRow, cursor: "› ", panelHint: settingsHint };
}

function settingsHint(width: number): string {
	return panelHint(width, "更改", "返回", "Space 切换");
}

export function renderChoices(width: number, height: number, title: string, list: SelectList, input?: Input,
	extra = "", description?: Text): string[] {
	const lines: string[] = [];
	const cols = Math.min(width, CONTENT_COLUMNS);
	if (height >= 6) lines.push(panelRule(width));
	if (height >= 4) lines.push(panelTitle(title, "", cols));
	if (description && height >= 7) {
		const info = description.render(cols);
		for (let i = 0; i < Math.min(info.length, height - 6); i++) lines.push(theme.fg("muted", info[i]!));
	}
	if (input && height >= 2) lines.push(input.render(cols)[0]!);
	const footer = height >= 3;
	const rows = list.render(cols, height - lines.length - Number(footer));
	for (const row of rows) lines.push(row);
	if (footer) lines.push(panelHint(cols, "选择", "返回", extra));
	return lines;
}

/** Inline selectors share space with the transcript, status and footer. */
export class PickerPanel extends Container {
	terminal?: Pick<TUI["terminal"], "rows"> & { readonly columns?: number };

	protected get available(): number {
		return Math.max(1, (this.terminal?.rows ?? 24) - 3);
	}
}

/** Each owner keeps just the last viewport. Cursor movement reuses unchanged lines. */
export abstract class SearchPicker extends PickerPanel implements Focusable {
	protected readonly searchInput = new Input();
	protected selectedIndex = 0;
	protected status = "";
	protected detail(): string { return ""; }
	protected empty(): string { return "无匹配"; }
	protected hint(width: number): string { return panelHint(width, "确认", "返回"); }
	protected abstract title(): string;
	protected abstract count(): number;
	protected abstract row(index: number, active: boolean, width: number): string;
	private top = 0;
	private painted = -1;
	private height = -1;
	private width = -1;
	private frame?: string[];
	private hasDetail = false;

	constructor() {
		super();
		this.addChild(this.searchInput);
	}

	get focused(): boolean { return this.searchInput.focused; }
	set focused(value: boolean) {
		this.searchInput.focused = value;
		this.invalidate();
	}

	override invalidate(): void {
		this.frame = undefined;
		super.invalidate();
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void { this.frame = undefined; }

	override render(width: number): string[] {
		const height = this.available;
		const same = width === this.width && height === this.height;
		if (same && this.frame && this.painted === this.selectedIndex) return this.frame;
		this.height = height;
		this.width = width;
		const cols = Math.min(width, CONTENT_COLUMNS);
		const detail = height >= 7 ? this.detail() : "";
		const status = height >= 8 && this.status;
		const header = height >= 4;
		const rule = height >= 6;
		const search = height >= 2;
		const footer = height >= 3;
		const size = Math.min(10, height - Number(header) - Number(rule) - Number(search) - Number(footer) - Number(!!detail) - Number(!!status));
		const count = this.count();
		const start = Math.max(0, Math.min(count - size, this.selectedIndex, Math.max(this.top, this.selectedIndex - size + 1)));
		const end = Math.min(count, start + size);
		const old = same && start === this.top && this.hasDetail === !!detail ? this.frame : undefined;
		this.hasDetail = !!detail;
		const lines: string[] = [];
		if (rule) lines.push(old?.[0] ?? panelRule(width));
		if (header) {
			const range = count > size ? (start + 1) + "–" + end + " / " + count : String(count);
			lines.push(old?.[lines.length] ?? panelTitle(this.title(), range, cols));
		}
		if (search) lines.push(old?.[lines.length] ?? this.searchInput.render(cols)[0]!);
		if (!count) lines.push(theme.fg("muted", truncatePanelText("  " + this.empty(), cols)));
		for (let i = start; i < end; i++) {
			const active = this.selectedIndex === i;
			const cached = !active && i !== this.painted ? old?.[lines.length] : undefined;
			lines.push(cached ?? this.row(i, active, cols));
		}
		if (detail) lines.push(theme.fg("muted", truncatePanelText("  " + detail, cols)));
		if (status) lines.push(truncateToWidth("  " + status, cols));
		if (footer) lines.push(old?.[lines.length] ?? this.hint(cols));
		this.top = start;
		this.painted = this.selectedIndex;
		this.frame = lines;
		return lines;
	}
}
