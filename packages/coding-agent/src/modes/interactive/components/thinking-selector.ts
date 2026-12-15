import type { ThinkingLevel } from "@super-pi/agent-core";
import {
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Input,
	matchesKey,
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
} from "@super-pi/tui";
import { PickerPanel, pickerTheme, renderChoices } from "./picker-panel.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

const THINKING_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

const LEVEL_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning (~32k tokens)",
	max: "Maximum reasoning",
	ultra: "Extra-high reasoning · proactive delegation when subagent is active",
	persistent: "∞ Persistent · keep working and verifying with a renewable 24h budget",
};

function getThinkingItemSearchText(item: SelectItem): string {
	return `${item.label} ${item.description ?? ""}${item.label.endsWith(" · 默认") ? " default" : ""}`;
}

export class ThinkingSelectorComponent extends PickerPanel implements Focusable {
	private searchInput: Input;
	private selectList: SelectList;
	private allItems: SelectItem[];
	private onSelect: (level: ThinkingLevel) => void;
	private onCancel: () => void;
	private onSelectAsDefault?: (level: ThinkingLevel) => void;
	private _focused = false;
	private filterQuery = "";

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		currentLevel: ThinkingLevel,
		availableLevels: ThinkingLevel[],
		onSelect: (level: ThinkingLevel) => void,
		onCancel: () => void,
		onSelectAsDefault?: (level: ThinkingLevel) => void,
		defaultThinkingLevel?: ThinkingLevel,
	) {
		super();
		this.onSelect = onSelect;
		this.onCancel = onCancel;
		this.onSelectAsDefault = onSelectAsDefault;
		this.allItems = new Array<SelectItem>(availableLevels.length);
		for (let index = 0; index < availableLevels.length; index++) {
			const level = availableLevels[index]!;
			this.allItems[index] = {
				value: level,
				label: (level === currentLevel ? "✓ " : "") + level + (level === defaultThinkingLevel ? " · 默认" : ""),
				description: LEVEL_DESCRIPTIONS[level],
			};
		}

		this.searchInput = new Input();
		this.searchInput.onSubmit = () => this.selectList.handleInput("\r");
		this.addChild(this.searchInput);

		this.selectList = new SelectList(
			this.allItems,
			Math.max(1, this.allItems.length),
			pickerTheme(),
			THINKING_SELECT_LIST_LAYOUT,
		);
		for (let index = 0; index < this.allItems.length; index++) {
			if (this.allItems[index]?.value !== currentLevel) continue;
			this.selectList.setSelectedIndex(index);
			break;
		}
		this.selectList.onSelect = (item) => this.onSelect(item.value as ThinkingLevel);
		this.selectList.onCancel = () => this.onCancel();
		this.addChild(this.selectList);
	}

	override render(width: number): string[] {
		const extra = (this.onSelectAsDefault ? "Ctrl+S 设为默认" : "") +
			(width >= 65 ? "  " + keyDisplayText("app.thinking.cycle") + " 轮换" : "");
		return renderChoices(width, this.available, "思考等级", this.selectList, this.searchInput, extra);
	}

	private applyFilter(query: string): void {
		if (query === this.filterQuery) return;
		this.filterQuery = query;
		const filtered = query ? fuzzyFilter(this.allItems, query, getThinkingItemSearchText) : this.allItems;
		const selectedValue = this.selectList.getSelectedItem()?.value as ThinkingLevel | undefined;
		this.selectList.setItems(filtered, selectedValue);
	}

	handleInput(keyData: string): void {
		if (matchesKey(keyData, "ctrl+s") && this.onSelectAsDefault) {
			const item = this.selectList.getSelectedItem();
			if (item) this.onSelectAsDefault(item.value as ThinkingLevel);
			return;
		}

		const kb = getKeybindings();
		const isNavigation =
			kb.matches(keyData, "tui.select.up") ||
			kb.matches(keyData, "tui.select.down") ||
			kb.matches(keyData, "tui.select.confirm") ||
			kb.matches(keyData, "tui.select.cancel");
		if (isNavigation) {
			this.selectList.handleInput(keyData);
			return;
		}

		this.searchInput.handleInput(keyData);
		this.applyFilter(this.searchInput.getValue());
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}
