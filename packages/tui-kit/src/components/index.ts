import type { Theme } from "@super-pi/coding-agent";
import {
	type Focusable,
	fuzzyFilter,
	Input,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	truncatePanelText,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@super-pi/tui";
import type { MenuScreen, MenuSettingItem } from "../types.ts";
import { createBrowseComponent } from "./browse.ts";
import type {
	BrowseOptions,
	MenuChangeResponse,
	MenuKeybindings,
	MenuScreenComponent,
	MenuScreenComponentOptions,
	MultiSelectOptions,
} from "./contracts.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { createInputComponent, type InputOptions } from "./input.ts";
import { createMultiSelectComponent } from "./multi-select.ts";
import { appendMutedLines, findItem, findValueIndex, focusRow, getSearchLabel, handleSearchInput, menuHint, MenuWindow, renderFrame, safeMenuText, truncateOwnedLines } from "./rendering.ts";
import { createReviewComponent, type ReviewOptions } from "./review.ts";

export { browseDialogLabel, browseDialogPages } from "./browse.ts";
export type {
	MenuInputSubmit,
	MenuMultiSelectChange,
	MenuScreenComponent,
	MenuScreenComponentOptions,
	MenuScreenEvent,
	MenuSettingChange,
} from "./contracts.ts";
export { safeMenuText } from "./rendering.ts";
export { reviewDialogPages } from "./review.ts";

export function createMenuScreenComponent<ScreenId extends string, ActionId extends string>(
	options: MenuScreenComponentOptions<ScreenId, ActionId>,
): MenuScreenComponent {
	let component: MenuScreenComponent;
	if (options.tui?.terminal && options.screen.kind !== "browse" && options.screen.kind !== "review") {
		options = { ...options, window: new MenuWindow(options.tui, options.keybindings, options.screen.lines) };
	}
	switch (options.screen.kind) {
		case "actions":
			component = createActionsComponent(options as ActionsOptions<ScreenId, ActionId>);
			break;
		case "detail":
			component = createDetailComponent(options as DetailOptions<ScreenId, ActionId>);
			break;
		case "browse":
			component = createBrowseComponent(options as BrowseOptions<ScreenId, ActionId>);
			break;
		case "choice":
			component = createChoiceComponent(options as ChoiceOptions<ScreenId, ActionId>);
			break;
		case "settings":
			component = createSettingsComponent(options as SettingsOptions<ScreenId, ActionId>);
			break;
		case "input":
			component = createInputComponent(options as InputOptions<ScreenId, ActionId>);
			break;
		case "review":
			component = createReviewComponent(options as ReviewOptions<ScreenId, ActionId>);
			break;
		case "multiSelect":
			component = createMultiSelectComponent(options as MultiSelectOptions<ScreenId, ActionId>);
			break;
	}
	options.window?.attach(component);
	Object.defineProperty(component, "__piTuiKitScreen", { value: true });
	return component;
}

type ActionsOptions<ScreenId extends string, ActionId extends string> = MenuScreenComponentOptions<
	ScreenId,
	ActionId
> & {
	screen: Extract<MenuScreen<ScreenId, ActionId>, { kind: "actions" }>;
};
type DetailOptions<ScreenId extends string, ActionId extends string> = MenuScreenComponentOptions<
	ScreenId,
	ActionId
> & {
	screen: Extract<MenuScreen<ScreenId, ActionId>, { kind: "detail" }>;
};
type ChoiceOptions<ScreenId extends string, ActionId extends string> = MenuScreenComponentOptions<
	ScreenId,
	ActionId
> & {
	screen: Extract<MenuScreen<ScreenId, ActionId>, { kind: "choice" }>;
};
type SettingsOptions<ScreenId extends string, ActionId extends string> = MenuScreenComponentOptions<
	ScreenId,
	ActionId
> & {
	screen: Extract<MenuScreen<ScreenId, ActionId>, { kind: "settings" }>;
};
function createActionsComponent<ScreenId extends string, ActionId extends string>(
	options: ActionsOptions<ScreenId, ActionId>,
): MenuScreenComponent {
	const items: SelectItem[] = options.screen.items.map((item) => ({
		value: item.id,
		label: safeMenuText(item.label),
		description: item.description ? safeMenuText(item.description) : undefined,
	}));
	const list = new SelectList(items, Math.min(items.length, 10), selectTheme(options.theme));
	setInitialSelection(list, items, options.selectedItemId);
	return commonListComponent(
		options,
		list,
		items,
		options.screen.lines ?? [],
		options.screen.hint ?? "back",
		(itemId) => {
			const source = findItem(options.screen.items, itemId);
			if (!source?.disabled) options.onEvent({ kind: "activate", itemId });
		},
	);
}

function createDetailComponent<ScreenId extends string, ActionId extends string>(
	options: DetailOptions<ScreenId, ActionId>,
): MenuScreenComponent {
	let disposed = false;
	return {
		render(width) {
			if (options.window) return options.window.render(options, width, [], options.screen.hint ?? "back", "");
			return renderFrame(
				options.screen.title,
				options.screen.lines,
				[],
				options.screen.hint ?? "back",
				width,
				options,
			);
		},
		invalidate() {},
		handleInput(data) {
			if (disposed) return;
			if (matchesKey(data, Key.ctrl("c"))) options.onEvent({ kind: "close" });
			else if (options.keybindings.matches(data, "tui.select.cancel")) {
				options.onEvent({ kind: options.screen.hint ?? "back" });
			}
		},
		async waitForPending() {},
		dispose() {
			if (disposed) return;
			disposed = true;
			options.onDispose?.();
		},
	};
}

function createChoiceComponent<ScreenId extends string, ActionId extends string>(
	options: ChoiceOptions<ScreenId, ActionId>,
): MenuScreenComponent {
	const border = new DynamicBorder((text: string) => options.theme.fg("border", text));
	const items: SelectItem[] = options.screen.items.map((item) => {
		const current = item.id === options.screen.currentItemId ? " ✓ current" : "";
		const unavailable = item.disabled
			? `unavailable${item.disabledReason ? `: ${safeMenuText(item.disabledReason)}` : ""}`
			: undefined;
		return {
			value: item.id,
			label: `${item.disabled ? "[-] " : ""}${safeMenuText(item.label)}${current}`,
			description:
				[unavailable, item.description ? safeMenuText(item.description) : undefined]
					.filter((value): value is string => Boolean(value))
					.join(" · ") || undefined,
		};
	});
	const viewportSize = Math.min(items.length, options.screen.viewportSize ?? 10);
	const list = new SelectList(items, viewportSize, selectTheme(options.theme));
	const initialId = items.some((item) => item.value === options.selectedItemId)
		? options.selectedItemId
		: items[0]?.value;
	let selectedIndex = Math.max(0, findValueIndex(items, initialId));
	setInitialSelection(list, items, initialId);
	const select = (index: number) => {
		if (items.length === 0) return;
		selectedIndex = Math.max(0, Math.min(index, items.length - 1));
		list.setSelectedIndex(selectedIndex);
		const selectedItemId = items[selectedIndex]?.value;
		if (selectedItemId) options.onSelectionChange?.(selectedItemId);
	};
	const move = (delta: number) => {
		if (items.length === 0) return;
		const index = selectedIndex;
		select((index + delta + items.length) % items.length);
	};
	const activate = (itemId: string | undefined) => {
		if (!itemId) return;
		const item = findItem(options.screen.items, itemId);
		if (!item?.disabled) options.onEvent({ kind: "activate", itemId });
	};
	let disposed = false;
	return {
		render(width) {
			const safeWidth = Math.max(1, width);
			const selected = options.screen.items[selectedIndex];
			if (options.window) {
				const cols = Math.min(96, safeWidth);
				const rows = items.length ? list.render(cols, options.window.limit(false)) : [options.theme.fg("dim", "  无可选项")];
				return options.window.render(options, width, rows, options.screen.hint ?? "back", "select", undefined,
					selected?.disabledReason ? "Unavailable: " + selected.disabledReason : "", selected?.details);
			}
			const content: string[] = [];
			if (items.length === 0) content.push(options.theme.fg("dim", "  No choices available"));
			else {
				for (const line of list.render(safeWidth)) content.push(line);
				if (selected?.disabledReason || selected?.details?.length) {
					content.push("");
					if (selected.disabledReason) {
						for (const line of wrapTextWithAnsi(options.theme.fg("muted", `Unavailable: ${safeMenuText(selected.disabledReason)}`), safeWidth)) content.push(line);
					}
					appendMutedLines(content, selected.details ?? [], safeWidth, options.theme);
				}
			}
			const result: string[] = [];
			for (const line of border.render(safeWidth)) result.push(line);
			for (const line of wrapTextWithAnsi(
					options.theme.fg("accent", options.theme.bold(safeMenuText(options.screen.title))),
					safeWidth,
				)) result.push(line);
			appendMutedLines(result, options.screen.lines ?? [], safeWidth, options.theme);
			result.push("");
			for (const line of content) result.push(line);
			for (const line of wrapTextWithAnsi(
					options.theme.fg(
						"dim",
						menuHint(options.keybindings, options.screen.hint ?? "back", "select"),
					),
					safeWidth,
				)) result.push(line);
			for (const line of border.render(safeWidth)) result.push(line);
			return truncateOwnedLines(result, safeWidth);
		},
		invalidate() {
			border.invalidate();
			list.invalidate();
		},
		handleInput(data) {
			if (disposed) return;
			if (matchesKey(data, Key.ctrl("c"))) options.onEvent({ kind: "close" });
			else if (options.keybindings.matches(data, "tui.select.cancel")) {
				options.onEvent({ kind: options.screen.hint ?? "back" });
			} else if (options.keybindings.matches(data, "tui.select.up")) move(-1);
			else if (options.keybindings.matches(data, "tui.select.down")) move(1);
			else if (options.keybindings.matches(data, "tui.select.pageUp")) {
				const index = selectedIndex;
				select(index - Math.max(1, viewportSize));
			} else if (options.keybindings.matches(data, "tui.select.pageDown")) {
				const index = selectedIndex;
				select(index + Math.max(1, viewportSize));
			} else if (matchesKey(data, Key.home)) select(0);
			else if (matchesKey(data, Key.end)) select(items.length - 1);
			else if (options.keybindings.matches(data, "tui.select.confirm") || data === " ") {
				activate(items[selectedIndex]?.value);
			}
			options.tui.requestRender();
		},
		async waitForPending() {},
		dispose() {
			if (disposed) return;
			disposed = true;
			options.onDispose?.();
		},
	};
}

// Pi's current SettingsList cannot initialize its cursor, enforce disabled rows, expose search
// focus, or await rejected saves. Keep this adapter local while matching its public presentation.
function createSettingsComponent<ScreenId extends string, ActionId extends string>(
	options: SettingsOptions<ScreenId, ActionId>,
): MenuScreenComponent {
	const searchInput = new Input();
	const border = new DynamicBorder((text: string) => options.theme.fg("border", text));
	const searchableItems = options.screen.items.map((item) => ({
		item,
		label: safeMenuText(item.label),
	}));
	let filteredItems = searchableItems;
	const committed = new Map(options.screen.items.map((item) => [item.id, item.currentValue]));
	const displayed = new Map(committed);
	const latestRequested = new Map<string, string>();
	let selectedIndex = Math.max(
		0,
		filteredItems.findIndex(({ item }) => item.id === options.selectedItemId),
	);
	let pending = Promise.resolve();
	let disposed = false;
	let closing = false;
	const selectedItem = () => filteredItems[selectedIndex]?.item;
	const closeAfterPending = (kind: "back" | "close") => {
		if (closing || disposed) return;
		closing = true;
		void pending.then(() => {
			if (!disposed) options.onEvent({ kind });
		});
	};
	const select = (index: number) => {
		if (filteredItems.length === 0) return;
		selectedIndex = (index + filteredItems.length) % filteredItems.length;
		const item = selectedItem();
		if (item) options.onSelectionChange?.(item.id);
	};
	const applyFilter = () => {
		filteredItems = fuzzyFilter(
			searchableItems,
			searchInput.getValue(),
			getSearchLabel,
		);
		selectedIndex = 0;
		const item = selectedItem();
		if (item) options.onSelectionChange?.(item.id);
	};
	const activate = () => {
		const item = selectedItem();
		if (!item || item.disabled || closing || disposed) return;
		const values = item.values ?? [item.currentValue];
		if (values.length === 0) return;
		const currentValue = displayed.get(item.id) ?? item.currentValue;
		const currentIndex = values.indexOf(currentValue);
		const value = values[(currentIndex + 1) % values.length] ?? currentValue;
		displayed.set(item.id, value);
		latestRequested.set(item.id, value);
		const operation = pending.then(async () => {
			if (disposed) return;
			const previousValue = committed.get(item.id) ?? item.currentValue;
			let response: MenuChangeResponse<ScreenId> = false;
			try {
				response =
					(await options.onSettingChange?.({
						itemId: item.id,
						value,
						previousValue,
					})) ?? false;
			} catch (error) {
				options.onError?.(error);
			}
			if (disposed) return;
			const accepted = typeof response === "boolean" ? response : response.accepted;
			if (accepted) committed.set(item.id, value);
			else if (latestRequested.get(item.id) === value) displayed.set(item.id, previousValue);
			options.tui.requestRender();
			if (accepted && typeof response !== "boolean") {
				closing = true;
				void pending.then(() => {
					if (!disposed) options.onTransition?.(response.transition);
				});
			}
		});
		pending = operation.catch(() => undefined);
	};
	const component: MenuScreenComponent & Focusable = {
		get focused() {
			return searchInput.focused;
		},
		set focused(value: boolean) {
			searchInput.focused = value;
		},
		render(width) {
			if (options.window) {
				const rows = renderSettingsRows(filteredItems, searchableItems, selectedIndex, displayed, Math.min(width, 96), options);
				return options.window.render(options, width, rows, "back", "change", searchInput, selectedItem()?.description);
			}
			const safeWidth = Math.max(1, width);
			const result: string[] = [];
			for (const line of border.render(safeWidth)) result.push(line);
			for (const line of wrapTextWithAnsi(
					options.theme.fg("accent", options.theme.bold(safeMenuText(options.screen.title))),
					safeWidth,
				)) result.push(line);
			appendMutedLines(result, options.screen.lines ?? [], safeWidth, options.theme);
			result.push("");
			for (const line of searchInput.render(safeWidth)) result.push(line);
			result.push("");
			for (const line of renderSettingsRows(
					filteredItems,
					searchableItems,
					selectedIndex,
					displayed,
					safeWidth,
					options,
				)) result.push(line);
			result.push("");
			for (const line of wrapTextWithAnsi(options.theme.fg("dim", settingsHint(options.keybindings)), safeWidth)) result.push(line);
			for (const line of border.render(safeWidth)) result.push(line);
			return truncateOwnedLines(result, safeWidth);
		},
		invalidate() {
			border.invalidate();
			searchInput.invalidate();
		},
		handleInput(data) {
			if (disposed || closing) return;
			if (matchesKey(data, Key.ctrl("c"))) closeAfterPending("close");
			else if (options.keybindings.matches(data, "tui.select.cancel")) {
				closeAfterPending("back");
			} else if (options.keybindings.matches(data, "tui.select.up")) {
				select(selectedIndex - 1);
			} else if (options.keybindings.matches(data, "tui.select.down")) {
				select(selectedIndex + 1);
			} else if (options.keybindings.matches(data, "tui.select.pageUp")) select(0);
			else if (options.keybindings.matches(data, "tui.select.pageDown")) {
				select(filteredItems.length - 1);
			} else if (options.keybindings.matches(data, "tui.select.confirm") || data === " ") {
				activate();
			} else {
				const previous = searchInput.getValue();
				handleSearchInput(searchInput, data);
				if (searchInput.getValue() !== previous) applyFilter();
			}
			options.tui.requestRender();
		},
		waitForPending: () => pending,
		dispose() {
			if (disposed) return;
			disposed = true;
			options.onDispose?.();
		},
	};
	return component;
}

function renderSettingsRows<ScreenId extends string, ActionId extends string>(
	filteredItems: readonly { item: MenuSettingItem<ActionId>; label: string }[],
	allItems: readonly { item: MenuSettingItem<ActionId>; label: string }[],
	selectedIndex: number,
	displayed: ReadonlyMap<string, string>,
	width: number,
	options: SettingsOptions<ScreenId, ActionId>,
): string[] {
	if (allItems.length === 0) return [options.theme.fg("dim", "  No settings available")];
	if (filteredItems.length === 0) return [options.theme.fg("dim", "  No matching settings")];

	const limit = options.window?.limit(true) ?? Infinity;
	const maxVisible = Math.min(filteredItems.length, 10, Math.max(1, limit - Number(filteredItems.length > limit)));
	const startIndex = Math.max(
		0,
		Math.min(selectedIndex - Math.floor(maxVisible / 2), filteredItems.length - maxVisible),
	);
	const endIndex = Math.min(startIndex + maxVisible, filteredItems.length);
	let maxLabelWidth = 0;
	if (options.window) {
		for (let i = startIndex; i < endIndex; i++) maxLabelWidth = Math.max(maxLabelWidth, visibleWidth(filteredItems[i]!.label));
		maxLabelWidth = Math.min(30, maxLabelWidth, Math.floor(width * 0.6));
	} else {
		for (const candidate of allItems) maxLabelWidth = Math.max(maxLabelWidth, visibleWidth(candidate.label));
		maxLabelWidth = Math.min(30, maxLabelWidth);
	}
	const lines: string[] = [];
	for (let index = startIndex; index < endIndex; index += 1) {
		const candidate = filteredItems[index];
		if (!candidate) continue;
		const { item, label } = candidate;
		const selected = index === selectedIndex;
		const prefix = selected ? options.theme.bg ? "› " : options.theme.fg("accent", "→ ") : "  ";
		const shown = options.window ? truncatePanelText(label, maxLabelWidth) : label;
		const labelPadded = shown + " ".repeat(Math.max(0, maxLabelWidth - visibleWidth(shown)));
		const currentValue = safeMenuText(displayed.get(item.id) ?? item.currentValue);
		const value = item.disabled ? `(unavailable) ${currentValue}` : currentValue;
		const valueWidth = Math.max(0, width - visibleWidth(prefix) - maxLabelWidth - 2);
		let labelText = labelPadded;
		let valueText = truncatePanelText(value, valueWidth, "");
		if (selected) {
			labelText = options.theme.fg("accent", labelText);
			valueText = options.theme.fg("accent", valueText);
		} else if (item.disabled) {
			labelText = options.theme.fg("dim", labelText);
			valueText = options.theme.fg("dim", valueText);
		} else {
			valueText = options.theme.fg("muted", valueText);
		}
		const line = truncateToWidth(`${prefix}${labelText}  ${valueText}`, width, "");
		lines.push(selected && options.theme.bg ? focusRow(options.theme, line, width) : line);
	}
	if (lines.length < limit && (startIndex > 0 || endIndex < filteredItems.length)) {
		lines.push(options.theme.fg("dim", `  (${selectedIndex + 1}/${filteredItems.length})`));
	}
	const selected = filteredItems[selectedIndex]?.item;
	if (!options.window && selected?.description) {
		lines.push("");
		for (const line of wrapTextWithAnsi(
			safeMenuText(selected.description),
			Math.max(1, width - 4),
		)) {
			lines.push(options.theme.fg("dim", `  ${line}`));
		}
	}
	return lines;
}

function settingsHint(keybindings: MenuKeybindings) {
	const confirmKeys = uniqueHintKeys([...keybindings.getKeys("tui.select.confirm"), "space"]);
	const cancelKeys = uniqueHintKeys(
		keybindings.getKeys("tui.select.cancel").filter((key) => key !== "ctrl+c"),
	);
	return [
		"Type to search",
		...(confirmKeys ? [`${confirmKeys} to change`] : []),
		...(cancelKeys ? [`${cancelKeys} to go back`] : []),
		"Ctrl+C to close",
	].join(" · ");
}

function uniqueHintKeys(keys: readonly string[]) {
	return [...new Set(keys.map(displayHintKey).filter(Boolean))].join("/");
}

function displayHintKey(key: string) {
	if (key === "enter") return "Enter";
	if (key === "space") return "Space";
	if (key === "escape") return "Esc";
	if (key === "ctrl+c") return "Ctrl+C";
	if (key === "up") return "↑";
	if (key === "down") return "↓";
	return safeMenuText(key);
}

function commonListComponent<ScreenId extends string, ActionId extends string>(
	options: MenuScreenComponentOptions<ScreenId, ActionId>,
	list: SelectList,
	items: readonly SelectItem[],
	lines: readonly string[],
	destination: "back" | "close",
	onActivate: (itemId: string) => void,
): MenuScreenComponent {
	const initialIndex = Math.max(
		0,
		items.findIndex((item) => item.value === options.selectedItemId),
	);
	let selectedIndex = initialIndex;
	let disposed = false;
	const select = (index: number, wrap: boolean) => {
		if (items.length === 0) return;
		selectedIndex = wrap
			? (index + items.length) % items.length
			: Math.max(0, Math.min(index, items.length - 1));
		list.setSelectedIndex(selectedIndex);
		const itemId = items[selectedIndex]?.value;
		if (itemId) options.onSelectionChange?.(itemId);
	};
	return {
		render(width) {
			if (options.window) {
				const rows = list.render(Math.max(1, Math.min(width, 96)), options.window.limit(false));
				return options.window.render(options, width, rows, destination, "select");
			}
			return renderFrame(
				options.screen.title,
				lines,
				list.render(Math.max(1, width)),
				destination,
				width,
				options,
			);
		},
		invalidate() {
			list.invalidate();
		},
		handleInput(data) {
			if (disposed) return;
			if (matchesKey(data, Key.ctrl("c"))) {
				options.onEvent({ kind: "close" });
				return;
			}
			if (options.keybindings.matches(data, "tui.select.cancel")) {
				options.onEvent({ kind: destination });
				return;
			}
			if (options.keybindings.matches(data, "tui.select.up")) select(selectedIndex - 1, true);
			else if (options.keybindings.matches(data, "tui.select.down")) {
				select(selectedIndex + 1, true);
			} else if (options.keybindings.matches(data, "tui.select.pageUp")) {
				select(selectedIndex - Math.max(1, Math.min(items.length, 10)), false);
			} else if (options.keybindings.matches(data, "tui.select.pageDown")) {
				select(selectedIndex + Math.max(1, Math.min(items.length, 10)), false);
			} else if (matchesKey(data, Key.home)) select(0, false);
			else if (matchesKey(data, Key.end)) select(items.length - 1, false);
			else if (options.keybindings.matches(data, "tui.select.confirm")) {
				const itemId = items[selectedIndex]?.value;
				if (itemId) onActivate(itemId);
			}
			options.tui.requestRender();
		},
		async waitForPending() {},
		dispose() {
			if (disposed) return;
			disposed = true;
			options.onDispose?.();
		},
	};
}

function selectTheme(theme: Pick<Theme, "fg"> & Partial<Pick<Theme, "bg">>) {
	return {
		selectedPrefix: (text: string) => theme.fg("accent", text),
		selectedText: (text: string) => theme.bg ? text : focusRow(theme, text),
		selectedRow: theme.bg ? (text: string, width: number) => focusRow(theme, text, width) : undefined,
		description: (text: string) => theme.fg("muted", text),
		scrollInfo: (text: string) => theme.fg("dim", text),
		noMatch: (text: string) => theme.fg("warning", text),
	};
}

function setInitialSelection(list: SelectList, items: readonly SelectItem[], selectedId?: string) {
	if (!selectedId) return;
	const index = items.findIndex((item) => item.value === selectedId);
	if (index >= 0) list.setSelectedIndex(index);
}

export function settingForAction<ActionId extends string>(
	screen: Extract<MenuScreen<string, ActionId>, { kind: "settings" }>,
	itemId: string,
): MenuSettingItem<ActionId> | undefined {
	return screen.items.find((item) => item.id === itemId);
}
