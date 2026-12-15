import { type SelectItem, SelectList, type SelectListLayoutOptions } from "@super-pi/tui";
import { getAvailableThemes } from "../theme/theme.ts";
import { PickerPanel, pickerTheme, renderChoices } from "./picker-panel.ts";

const THEME_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

/**
 * Component that renders a theme selector
 */
export class ThemeSelectorComponent extends PickerPanel {
	private selectList: SelectList;
	private onPreview: (themeName: string) => void;

	constructor(
		currentTheme: string,
		onSelect: (themeName: string) => void,
		onCancel: () => void,
		onPreview: (themeName: string) => void,
	) {
		super();
		this.onPreview = onPreview;

		// Get available themes and create select items
		const themes = getAvailableThemes();
		const themeItems: SelectItem[] = themes.map((name) => ({
			value: name,
			label: name === currentTheme ? "✓ " + name : name,
		}));

		// Create selector
		this.selectList = new SelectList(themeItems, 10, pickerTheme(), THEME_SELECT_LIST_LAYOUT);

		// Preselect current theme
		const currentIndex = themes.indexOf(currentTheme);
		if (currentIndex !== -1) {
			this.selectList.setSelectedIndex(currentIndex);
		}

		this.selectList.onSelect = (item) => {
			onSelect(item.value);
		};

		this.selectList.onCancel = () => {
			onCancel();
		};

		this.selectList.onSelectionChange = (item) => {
			this.onPreview(item.value);
		};

		this.addChild(this.selectList);
	}

	override render(width: number): string[] {
		return renderChoices(width, this.available, "主题", this.selectList);
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}
