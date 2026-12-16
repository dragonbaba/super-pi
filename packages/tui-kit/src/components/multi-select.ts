import {
	type Focusable,
	fuzzyFilter,
	Input,
	Key,
	matchesKey,
	truncatePanelText,
	wrapTextWithAnsi,
} from "@super-pi/tui";
import type { ActionMenuItem, MenuMultiSelectItem } from "../types.ts";
import type { MenuChangeResponse, MenuScreenComponent, MultiSelectOptions } from "./contracts.ts";
import { findItemIndex, focusRow, getSearchText, handleSearchInput, renderFrame, safeMenuText } from "./rendering.ts";

type ToggleRow = { kind: "toggle"; item: MenuMultiSelectItem };
type ActionRow<ScreenId extends string, ActionId extends string> = {
	kind: "action";
	item: ActionMenuItem<ScreenId, ActionId>;
};
type MultiSelectRow<ScreenId extends string, ActionId extends string> =
	| ToggleRow
	| ActionRow<ScreenId, ActionId>;

export function createMultiSelectComponent<ScreenId extends string, ActionId extends string>(
	options: MultiSelectOptions<ScreenId, ActionId>,
): MenuScreenComponent {
	const searchInput = new Input();
	const toggleRows: ToggleRow[] = options.screen.items.map((item) => ({ kind: "toggle", item }));
	const actionRows: ActionRow<ScreenId, ActionId>[] = (options.screen.actions ?? []).map(
		(item) => ({ kind: "action", item }),
	);
	const searchableRows = toggleRows.map((row) => ({
		row,
		text: [safeMenuText(row.item.label), safeMenuText(row.item.searchText ?? "")]
			.filter(Boolean)
			.join(" "),
	}));
	let rows: MultiSelectRow<ScreenId, ActionId>[] = [...toggleRows, ...actionRows];
	const selected = new Map(options.screen.items.map((item) => [item.id, item.selected]));
	const committedSelected = new Map(selected);
	const revisions = new Map<string, number>();
	let selectedIndex = Math.max(
		0,
		rows.findIndex(({ item }) => item.id === options.selectedItemId),
	);
	let restoreItemId: string | undefined;
	let pending = Promise.resolve();
	let closing = false;
	let disposed = false;
	const selectedRow = () => rows[selectedIndex];
	const closeAfterPending = (kind: "back" | "close") => {
		if (closing || disposed) return;
		closing = true;
		void pending.then(() => {
			if (!disposed) options.onEvent({ kind });
		});
	};
	const setSelectedIndex = (index: number, rememberUserSelection: boolean) => {
		if (rows.length === 0) {
			selectedIndex = 0;
			return;
		}
		selectedIndex = Math.max(0, Math.min(index, rows.length - 1));
		const row = selectedRow();
		if (!row) return;
		if (rememberUserSelection) restoreItemId = undefined;
		options.onSelectionChange?.(row.item.id);
	};
	const selectIndex = (index: number) => setSelectedIndex(index, true);
	const move = (delta: number) => {
		if (rows.length === 0) return;
		selectIndex((selectedIndex + delta + rows.length) % rows.length);
	};
	const applyFilter = () => {
		if (!options.screen.enableSearch) return;
		const previouslySelectedId = selectedRow()?.item.id;
		const filteredRows = fuzzyFilter(
			searchableRows,
			searchInput.getValue(),
			getSearchText,
		);
		rows = [];
		for (const candidate of filteredRows) rows.push(candidate.row);
		for (const row of actionRows) rows.push(row);
		if (rows.length === 0) {
			if (previouslySelectedId) restoreItemId ??= previouslySelectedId;
			selectedIndex = 0;
			return;
		}
		const previousIndex = findItemIndex(rows, previouslySelectedId);
		if (previousIndex < 0 && previouslySelectedId) restoreItemId ??= previouslySelectedId;
		const restoreIndex = findItemIndex(rows, restoreItemId);
		const nextIndex = restoreIndex >= 0 ? restoreIndex : previousIndex >= 0 ? previousIndex : 0;
		if (restoreIndex >= 0) restoreItemId = undefined;
		setSelectedIndex(nextIndex, false);
	};
	const activate = () => {
		const row = selectedRow();
		if (!row || row.item.disabled) return;
		restoreItemId = undefined;
		if (row.kind === "action") {
			if (closing || disposed) return;
			closing = true;
			void pending.then(() => {
				if (!disposed) options.onEvent({ kind: "activate", itemId: row.item.id });
			});
			return;
		}
		const item = row.item;
		const previousSelected = selected.get(item.id) ?? false;
		const nextSelected = !previousSelected;
		selected.set(item.id, nextSelected);
		const revision = (revisions.get(item.id) ?? 0) + 1;
		revisions.set(item.id, revision);
		const operation = pending.then(async () => {
			if (disposed) return;
			let response: MenuChangeResponse<ScreenId> = false;
			try {
				response =
					(await options.onMultiSelectChange?.({
						itemId: item.id,
						selected: nextSelected,
						previousSelected,
					})) ?? false;
			} catch (error) {
				options.onError?.(error);
			}
			if (disposed) return;
			const accepted = typeof response === "boolean" ? response : response.accepted;
			if (accepted) committedSelected.set(item.id, nextSelected);
			else if (revisions.get(item.id) === revision) {
				selected.set(item.id, committedSelected.get(item.id) ?? false);
			}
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
	const component: MenuScreenComponent & Partial<Focusable> = {
		render(width) {
			const safeWidth = Math.max(1, options.window ? Math.min(96, width) : width);
			const requestedViewport = options.screen.viewportSize ?? 13;
			const limit = options.window?.limit(!!options.screen.enableSearch) ?? Infinity;
			const viewportSize = Math.min(requestedViewport, rows.length, Math.max(1, limit - Number(rows.length > limit)));
			const viewportStart = Math.max(
				0,
				Math.min(selectedIndex - Math.floor(viewportSize / 2), rows.length - viewportSize),
			);
			const rowContent: string[] = [];
			for (let index = viewportStart; index < Math.min(rows.length, viewportStart + viewportSize); index++) {
				const row = rows[index]!;
				const isSelected = index === selectedIndex;
				const prefix = isSelected ? "› " : "  ";
				const marker =
					row.kind === "toggle"
						? `${row.item.disabled ? "[-]" : selected.get(row.item.id) ? "[x]" : "[ ]"} `
						: "";
				const unavailable = row.item.disabled ? " (unavailable)" : "";
				const raw = `${prefix}${marker}${safeMenuText(row.item.label)}${unavailable}`;
				const label = options.window ? truncatePanelText(raw, safeWidth, "…") : raw;
				rowContent.push(isSelected ? focusRow(options.theme, label, safeWidth) : row.item.disabled ? options.theme.fg("dim", label) : label);
			}
			if (viewportSize < rows.length && viewportSize < limit) {
				rowContent.push(options.theme.fg("dim", `  (${selectedIndex + 1}/${rows.length})`));
			}
			const row = selectedRow();
			if (options.window) {
				const hint = row?.kind === "toggle" && row.item.disabled ? "Unavailable: " + (row.item.disabledReason ?? "") : "";
				if (!rows.length) rowContent.push(options.theme.fg("muted", "  无匹配"));
				const info = (rows.length && rows.length === actionRows.length ? "无匹配项  " : "") + hint + " " + (row?.item.description ?? "");
				return options.window.render(options, width, rowContent, options.screen.hint ?? "back",
					!row ? "" : row.kind === "action" ? "select" : "toggle", options.screen.enableSearch ? searchInput : undefined, info.trim());
			}
			const descriptions: string[] = [];
			if (row?.item.description) descriptions.push(row.item.description);
			if (row?.kind === "toggle" && row.item.disabled) descriptions.push(row.item.disabledReason ? `Unavailable: ${row.item.disabledReason}` : "Unavailable");
			if (descriptions.length > 0) {
				rowContent.push("");
				for (const description of descriptions) {
					for (const line of wrapTextWithAnsi(options.theme.fg("dim", `  ${safeMenuText(description)}`), safeWidth)) rowContent.push(line);
				}
			}
			let hasToggle = false;
			for (const candidate of rows) if (candidate.kind === "toggle") { hasToggle = true; break; }
			const content = options.screen.enableSearch
				? [
						...searchInput.render(safeWidth),
						"",
						...(options.screen.items.length === 0
							? [options.theme.fg("dim", "  No items available")]
							: !hasToggle
								? [options.theme.fg("dim", "  No matching items")]
								: []),
						...rowContent,
						options.theme.fg("dim", "Type to search"),
					]
				: rowContent;
			return renderFrame(
				options.screen.title,
				options.screen.lines ?? [],
				content,
				options.screen.hint ?? "back",
				width,
				options,
				row?.kind === "action" ? "select" : "toggle",
			);
		},
		invalidate() {
			if (options.screen.enableSearch) searchInput.invalidate();
		},
		handleInput(data) {
			if (disposed || closing) return;
			if (matchesKey(data, Key.ctrl("c"))) closeAfterPending("close");
			else if (options.keybindings.matches(data, "tui.select.cancel")) {
				closeAfterPending(options.screen.hint ?? "back");
			} else if (options.keybindings.matches(data, "tui.select.up")) move(-1);
			else if (options.keybindings.matches(data, "tui.select.down")) move(1);
			else if (options.keybindings.matches(data, "tui.select.pageUp")) {
				selectIndex(selectedIndex - (options.screen.viewportSize ?? 13));
			} else if (options.keybindings.matches(data, "tui.select.pageDown")) {
				selectIndex(selectedIndex + (options.screen.viewportSize ?? 13));
			} else if (options.keybindings.matches(data, "tui.select.confirm") || data === " ") {
				activate();
			} else if (options.screen.enableSearch) {
				handleSearchInput(searchInput, data);
				applyFilter();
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
	if (options.screen.enableSearch) {
		Object.defineProperty(component, "focused", {
			get: () => searchInput.focused,
			set: (value: boolean) => {
				searchInput.focused = value;
			},
		});
	}
	return component;
}
