import { type SelectItem, SelectList, type SelectListLayoutOptions } from "@super-pi/tui";
import { PickerPanel, pickerTheme, renderChoices } from "./picker-panel.ts";

const SHOW_IMAGES_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

/**
 * Component that renders a show images selector with borders
 */
export class ShowImagesSelectorComponent extends PickerPanel {
	private selectList: SelectList;

	constructor(currentValue: boolean, onSelect: (show: boolean) => void, onCancel: () => void) {
		super();

		const items: SelectItem[] = [
			{ value: "yes", label: currentValue ? "✓ Yes" : "Yes", description: "Show images inline in terminal" },
			{ value: "no", label: currentValue ? "No" : "✓ No", description: "Show text placeholder instead" },
		];

		// Create selector
		this.selectList = new SelectList(items, 5, pickerTheme(), SHOW_IMAGES_SELECT_LIST_LAYOUT);

		// Preselect current value
		this.selectList.setSelectedIndex(currentValue ? 0 : 1);

		this.selectList.onSelect = (item) => {
			onSelect(item.value === "yes");
		};

		this.selectList.onCancel = () => {
			onCancel();
		};

		this.addChild(this.selectList);
	}

	override render(width: number): string[] {
		return renderChoices(width, this.available, "终端图片", this.selectList);
	}

	getSelectList(): SelectList {
		return this.selectList;
	}
}
