import { fuzzyFilter } from "../fuzzy.ts";
import { getKeybindings } from "../keybindings.ts";
import { GET_COMPONENT_RENDER_CACHE_CHILD } from "../component-cache.ts";
import { isFocusable, type Component } from "../tui.ts";
import { truncatePanelText, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../utils.ts";
import { Input } from "./input.ts";

export interface SettingItem {
	/** Unique identifier for this setting */
	id: string;
	/** Display label (left side) */
	label: string;
	/** Optional description shown when selected */
	description?: string;
	/** Current value to display (right side) */
	currentValue: string;
	/** If provided, Enter/Space cycles through these values */
	values?: string[];
	/** If provided, Enter opens this submenu. Receives current value and done callback. */
	submenu?: (currentValue: string, done: (selectedValue?: string) => void) => Component;
}

export interface SettingsListTheme {
	label: (text: string, selected: boolean) => string;
	value: (text: string, selected: boolean) => string;
	description: (text: string) => string;
	cursor: string;
	selectedRow?: (text: string, width: number) => string;
	panelHint?: (width: number) => string;
	hint: (text: string) => string;
}

export interface SettingsListOptions {
	enableSearch?: boolean;
}

function getSettingLabel(item: SettingItem): string {
	return item.label;
}

export class SettingsList implements Component {
	private items: SettingItem[];
	private filteredItems: SettingItem[];
	private theme: SettingsListTheme;
	private selectedIndex = 0;
	private maxVisible: number;
	private onChange: (id: string, newValue: string) => void;
	private onCancel: () => void;
	private searchInput?: Input;
	private hasFocus = false;
	get focused(): boolean { return this.hasFocus; }
	set focused(value: boolean) {
		this.hasFocus = value;
		if (this.searchInput) this.searchInput.focused = value && !this.submenuComponent;
		if (isFocusable(this.submenuComponent)) this.submenuComponent.focused = value;
	}
	private searchEnabled: boolean;

	// Submenu state
	private submenuComponent: Component | null = null;
	private submenuItemIndex: number | null = null;

	constructor(
		items: SettingItem[],
		maxVisible: number,
		theme: SettingsListTheme,
		onChange: (id: string, newValue: string) => void,
		onCancel: () => void,
		options: SettingsListOptions = {},
	) {
		this.items = items;
		this.filteredItems = items;
		this.maxVisible = maxVisible;
		this.theme = theme;
		this.onChange = onChange;
		this.onCancel = onCancel;
		this.searchEnabled = options.enableSearch ?? false;
		if (this.searchEnabled) {
			this.searchInput = new Input();
		}
	}

	hasSubmenu(): boolean { return this.submenuComponent !== null; }

	/** Update an item's currentValue */
	updateValue(id: string, newValue: string): void {
		const item = this.items.find((i) => i.id === id);
		if (item) {
			item.currentValue = newValue;
		}
	}

	invalidate(): void {
		this.submenuComponent?.invalidate?.();
	}

	[GET_COMPONENT_RENDER_CACHE_CHILD](): Component | undefined {
		return this.submenuComponent ?? undefined;
	}

	render(width: number, height = Infinity): string[] {
		// If submenu is active, render it instead
		if (this.submenuComponent) {
			const child = this.submenuComponent;
			if ("renderWithin" in child && typeof child.renderWithin === "function") return child.renderWithin(width, height);
			return child.render(width);
		}

		return this.renderMainList(width, height);
	}

	private renderMainList(width: number, height: number): string[] {
		const lines: string[] = [];

		if (this.searchEnabled && this.searchInput && height >= 2) {
			lines.push(...this.searchInput.render(width));
			if (!this.theme.panelHint && height >= 4) lines.push("");
		}

		if (this.items.length === 0) {
			lines.push(this.theme.hint("  No settings available"));
			if (this.searchEnabled) {
				if (lines.length < height) this.addHintLine(lines, width, height);
			}
			return lines;
		}

		const displayItems = this.searchEnabled ? this.filteredItems : this.items;
		if (displayItems.length === 0) {
			lines.push(truncateToWidth(this.theme.hint("  No matching settings"), width));
			if (lines.length < height) this.addHintLine(lines, width, height);
			return lines;
		}

		// Leave space for the hint, position and selected description where possible.
		const limit = Math.max(1, Math.min(this.maxVisible, height - lines.length - (height >= 7 ? 4 : 2)));
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(limit / 2), displayItems.length - limit),
		);
		const endIndex = Math.min(startIndex + limit, displayItems.length);

		// Calculate max label width for alignment
		let maxLabelWidth = 0;
		for (let i = startIndex; i < endIndex; i++) maxLabelWidth = Math.max(maxLabelWidth, visibleWidth(displayItems[i]!.label));
		maxLabelWidth = Math.min(30, maxLabelWidth, Math.max(1, Math.floor(width * 0.6)));

		// Render visible items
		for (let i = startIndex; i < endIndex; i++) {
			const item = displayItems[i];
			if (!item) continue;

			const isSelected = i === this.selectedIndex;
			const prefix = isSelected ? this.theme.cursor : "  ";
			const prefixWidth = visibleWidth(prefix);

			// Pad label to align values
			const label = truncatePanelText(item.label, maxLabelWidth);
			const labelPadded = label + " ".repeat(Math.max(0, maxLabelWidth - visibleWidth(label)));
			const labelText = this.theme.label(labelPadded, isSelected);

			// Calculate space for value
			const separator = "  ";
			const usedWidth = prefixWidth + maxLabelWidth + visibleWidth(separator);
			const valueMaxWidth = width - usedWidth - 2;

			const valueText = this.theme.value(truncatePanelText(item.currentValue, valueMaxWidth, ""), isSelected);

			const row = truncateToWidth(prefix + labelText + separator + valueText, width);
			lines.push(isSelected && this.theme.selectedRow ? this.theme.selectedRow(row, width) : row);
		}

		// Add scroll indicator if needed
		if (lines.length + 1 < height && (startIndex > 0 || endIndex < displayItems.length)) {
			const scrollText = `  (${this.selectedIndex + 1}/${displayItems.length})`;
			lines.push(this.theme.hint(truncateToWidth(scrollText, width - 2, "")));
		}

		// Add description for selected item
		const selectedItem = displayItems[this.selectedIndex];
		if (selectedItem?.description && lines.length + 1 < height) {
			if (!this.theme.panelHint) lines.push("");
			const wrappedDesc = wrapTextWithAnsi(selectedItem.description, Math.max(1, width - 4));
			for (const line of wrappedDesc) {
				if (lines.length + 1 >= height) break;
				lines.push(this.theme.description(`  ${line}`));
			}
		}

		// Add hint
		if (lines.length < height) this.addHintLine(lines, width, height);

		return lines;
	}

	handleInput(data: string): void {
		// If submenu is active, delegate all input to it
		// The submenu's onCancel (triggered by escape) will call done() which closes it
		if (this.submenuComponent) {
			this.submenuComponent.handleInput?.(data);
			return;
		}

		// Main list input handling
		const kb = getKeybindings();
		const displayItems = this.searchEnabled ? this.filteredItems : this.items;
		if (kb.matches(data, "tui.select.up")) {
			if (displayItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? displayItems.length - 1 : this.selectedIndex - 1;
		} else if (kb.matches(data, "tui.select.down")) {
			if (displayItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === displayItems.length - 1 ? 0 : this.selectedIndex + 1;
		} else if (
			kb.matches(data, "tui.select.confirm") ||
			(data === " " && (!this.searchEnabled || this.searchInput?.getValue().length === 0))
		) {
			this.activateItem();
		} else if (kb.matches(data, "tui.select.cancel")) {
			this.onCancel();
		} else if (this.searchEnabled && this.searchInput) {
			const before = this.searchInput.getValue();
			this.searchInput.handleInput(data);
			if (before !== this.searchInput.getValue()) this.applyFilter(this.searchInput.getValue());
		}
	}

	private activateItem(): void {
		const item = this.searchEnabled ? this.filteredItems[this.selectedIndex] : this.items[this.selectedIndex];
		if (!item) return;

		if (item.submenu) {
			// Open submenu, passing current value so it can pre-select correctly
			this.submenuItemIndex = this.selectedIndex;
			this.submenuComponent = item.submenu(item.currentValue, (selectedValue?: string) => {
				if (selectedValue !== undefined) {
					item.currentValue = selectedValue;
					this.onChange(item.id, selectedValue);
				}
				this.closeSubmenu();
			});
			this.focused = this.hasFocus;
		} else if (item.values && item.values.length > 0) {
			// Cycle through values
			const currentIndex = item.values.indexOf(item.currentValue);
			const nextIndex = (currentIndex + 1) % item.values.length;
			const newValue = item.values[nextIndex];
			item.currentValue = newValue;
			this.onChange(item.id, newValue);
		}
	}

	private closeSubmenu(): void {
		if (isFocusable(this.submenuComponent)) this.submenuComponent.focused = false;
		this.submenuComponent = null;
		this.focused = this.hasFocus;
		// Restore selection to the item that opened the submenu
		if (this.submenuItemIndex !== null) {
			this.selectedIndex = this.submenuItemIndex;
			this.submenuItemIndex = null;
		}
	}

	private applyFilter(query: string): void {
		this.filteredItems = fuzzyFilter(this.items, query, getSettingLabel);
		this.selectedIndex = 0;
	}

	private addHintLine(lines: string[], width: number, height: number): void {
		if (this.theme.panelHint) {
			lines.push(this.theme.panelHint(width));
			return;
		}
		if (lines.length + 1 < height) lines.push("");
		lines.push(
			truncateToWidth(
				this.theme.hint(
					this.searchEnabled
						? "  Type to search · Enter/Space to change · Esc to cancel"
						: "  Enter/Space to change · Esc to cancel",
				),
				width,
			),
		);
	}
}
