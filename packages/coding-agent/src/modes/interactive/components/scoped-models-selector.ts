import type { Model } from "@super-pi/ai";
import { fuzzyFilter, getKeybindings, type Input, Key, matchesKey } from "@super-pi/tui";
import { getModelSearchText } from "../model-search.ts";
import { theme } from "../theme/theme.ts";
import { panelHint, panelRow } from "./menu-panel.ts";
import { SearchPicker } from "./picker-panel.ts";
import { sanitizeDialogChoice as clean } from "./selector-text.ts";
import { keyText } from "./keybinding-hints.ts";

// EnabledIds: null = all enabled (no filter), string[] = explicit ordered list
type EnabledIds = string[] | null;

function isEnabled(enabledIds: EnabledIds, id: string): boolean {
	return enabledIds === null || enabledIds.includes(id);
}

function toggle(enabledIds: EnabledIds, id: string): EnabledIds {
	if (enabledIds === null) return [id]; // First toggle: start with only this one
	const index = enabledIds.indexOf(id);
	if (index >= 0) return [...enabledIds.slice(0, index), ...enabledIds.slice(index + 1)];
	return [...enabledIds, id];
}

function enableAll(enabledIds: EnabledIds, allIds: string[], targetIds?: string[]): EnabledIds {
	if (enabledIds === null) return null; // Already all enabled
	const targets = targetIds ?? allIds;
	const result = [...enabledIds];
	for (const id of targets) {
		if (!result.includes(id)) result.push(id);
	}
	if (result.length !== allIds.length) return result;
	for (const id of result) if (!allIds.includes(id)) return result;
	return null;
}

function clearAll(enabledIds: EnabledIds, allIds: string[], targetIds?: string[]): EnabledIds {
	if (enabledIds === null) {
		const result: string[] = [];
		if (targetIds) for (const id of allIds) if (!targetIds.includes(id)) result.push(id);
		return result;
	}
	const targets = new Set(targetIds ?? enabledIds);
	const result: string[] = [];
	for (const id of enabledIds) if (!targets.has(id)) result.push(id);
	return result;
}

function move(enabledIds: EnabledIds, id: string, delta: number): EnabledIds {
	if (enabledIds === null) return null;
	const list = [...enabledIds];
	const index = list.indexOf(id);
	if (index < 0) return list;
	const newIndex = index + delta;
	if (newIndex < 0 || newIndex >= list.length) return list;
	const previous = list[index]!;
	list[index] = list[newIndex]!;
	list[newIndex] = previous;
	return list;
}

function getSortedIds(enabledIds: EnabledIds, allIds: string[]): string[] {
	if (enabledIds === null) return allIds;
	const enabledSet = new Set(enabledIds);
	const ids = [...enabledIds];
	for (const id of allIds) if (!enabledSet.has(id)) ids.push(id);
	return ids;
}

interface ModelItem {
	fullId: string;
	model: Model<any> | undefined;
	enabled: boolean;
}

function getItemSearchText(item: ModelItem): string {
	return item.model ? getModelSearchText(item.model) : item.fullId;
}

function getItemIds(items: ModelItem[]): string[] {
	const ids: string[] = [];
	for (const item of items) ids.push(item.fullId);
	return ids;
}

export interface ModelsConfig {
	swarm?: boolean;
	allModels: Model<any>[];
	enabledModelIds: string[] | null;
	refreshStatus?: string;
}

export interface ModelsCallbacks {
	/** Called whenever the enabled model set or order changes (session-only, no persist) */
	onChange: (enabledModelIds: string[] | null) => void | Promise<void>;
	/** Called when user wants to persist current selection to settings */
	onPersist: (enabledModelIds: string[] | null) => void | Promise<void>;
	onCancel: () => void;
}

/**
 * Component for enabling/disabling models for Ctrl+P cycling.
 * Changes are session-only until explicitly persisted with Ctrl+S.
 */
export class ScopedModelsSelectorComponent extends SearchPicker {
	private readonly swarm: boolean;
	private modelsById: Map<string, Model<any>> = new Map();
	private allIds: string[] = [];
	private enabledIds: EnabledIds = null;
	private filteredItems: ModelItem[] = [];
	private callbacks: ModelsCallbacks;
	private isDirty = false;
	private summary = "";

	constructor(config: ModelsConfig, callbacks: ModelsCallbacks) {
		super();
		this.swarm = !!config.swarm;
		this.callbacks = callbacks;

		for (const model of config.allModels) {
			const fullId = `${model.provider}/${model.id}`;
			this.modelsById.set(fullId, model);
			this.allIds.push(fullId);
		}

		this.enabledIds = config.enabledModelIds === null ? null : [...config.enabledModelIds];
		this.filteredItems = this.buildItems();

		if (config.refreshStatus) this.setRefreshStatus(config.refreshStatus, "muted");
		this.summary = this.getFooterText();
	}

	updateModels(models: readonly Model<any>[], enabledModelIds?: string[] | null): void {
		const selectedId = this.filteredItems[this.selectedIndex]?.fullId;
		if (enabledModelIds !== undefined) this.enabledIds = enabledModelIds === null ? null : [...enabledModelIds];
		this.modelsById.clear();
		this.allIds = [];
		for (const model of models) {
			const fullId = `${model.provider}/${model.id}`;
			this.modelsById.set(fullId, model);
			this.allIds.push(fullId);
		}
		this.refresh();
		let refreshedIndex = -1;
		if (selectedId) for (let index = 0; index < this.filteredItems.length; index++) {
			if (this.filteredItems[index]!.fullId === selectedId) { refreshedIndex = index; break; }
		}
		if (refreshedIndex >= 0) {
			this.selectedIndex = refreshedIndex;
		}
	}

	setRefreshStatus(message: string, kind: "muted" | "success" | "warning"): void {
		this.status = theme.fg(kind, clean(message));
		this.invalidate();
	}

	private buildItems(): ModelItem[] {
		const items: ModelItem[] = [];
		for (const id of getSortedIds(this.enabledIds, this.allIds)) items.push({ fullId: id, model: this.modelsById.get(id), enabled: isEnabled(this.enabledIds, id) });
		return items;
	}

	private getFooterText(): string {
		let enabledCount = this.enabledIds === null ? this.allIds.length : 0;
		let unavailableCount = 0;
		if (this.enabledIds) for (const id of this.enabledIds) {
			if (this.modelsById.has(id)) enabledCount++;
			else unavailableCount++;
		}
		const countText = this.enabledIds === null ? "全部启用"
			: `${enabledCount}/${this.allIds.length} 启用${unavailableCount ? ` · ${unavailableCount} 不可用` : ""}`;
		return (this.isDirty ? "未保存 · " : "") + countText;
	}

	private refresh(): void {
		const query = this.searchInput.getValue();
		const items = this.buildItems();
		this.filteredItems = query
			? fuzzyFilter(items, query, getItemSearchText)
			: items;
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, this.filteredItems.length - 1));
		this.summary = this.getFooterText();
		this.invalidate();
	}

	private notifyChange(): void {
		this.callbacks.onChange(this.enabledIds === null ? null : [...this.enabledIds]);
	}

	protected title(): string { return this.swarm ? "Swarm 模型池 · " + this.summary : "模型范围 · " + this.summary + " · 仅本次会话"; }
	protected count(): number { return this.filteredItems.length; }

	protected row(index: number, active: boolean, width: number): string {
		const item = this.filteredItems[index]!;
		const mark = !item.model ? "不可用 " : item.enabled ? "✓ " : "○ ";
		return panelRow(mark + clean(item.model?.id ?? item.fullId), active, width, clean(item.model?.provider ?? ""));
	}

	protected detail(): string {
		const item = this.filteredItems[this.selectedIndex];
		return item?.model ? clean(item.model.provider + " · " + item.model.name) : item ? "模型不可用" : "";
	}

	protected hint(width: number): string {
		let extra = keyText("app.models.save") + " 保存";
		if (width >= 60) extra += "  " + keyText("app.models.enableAll") + " 全选  " + keyText("app.models.clearAll") + " 清空";
		if (width >= 80) extra += "  " + keyText("app.models.toggleProvider") + " 提供商";
		if (width >= 90) extra += "  " + keyText("app.models.reorderUp") + "/" + keyText("app.models.reorderDown") + " 排序";
		return panelHint(width, "切换", "返回", extra);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();

		// Navigation
		if (kb.matches(data, "tui.select.up")) {
			if (this.filteredItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filteredItems.length - 1 : this.selectedIndex - 1;
			return;
		}
		if (kb.matches(data, "tui.select.down")) {
			if (this.filteredItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filteredItems.length - 1 ? 0 : this.selectedIndex + 1;
			return;
		}

		// Reorder enabled models
		const reorderUp = kb.matches(data, "app.models.reorderUp");
		const reorderDown = kb.matches(data, "app.models.reorderDown");
		if (reorderUp || reorderDown) {
			if (this.enabledIds === null) return;
			const item = this.filteredItems[this.selectedIndex];
			if (item && isEnabled(this.enabledIds, item.fullId)) {
				const delta = reorderUp ? -1 : 1;
				const currentIndex = this.enabledIds.indexOf(item.fullId);
				const newIndex = currentIndex + delta;
				// Only move if within bounds
				if (newIndex >= 0 && newIndex < this.enabledIds.length) {
					this.enabledIds = move(this.enabledIds, item.fullId, delta);
					this.isDirty = true;
					this.refresh();
					for (let i = 0; i < this.filteredItems.length; i++) {
						if (this.filteredItems[i]!.fullId !== item.fullId) continue;
						this.selectedIndex = i;
						break;
					}
					this.notifyChange();
				}
			}
			return;
		}

		// Toggle on Enter
		if (kb.matches(data, "tui.select.confirm")) {
			const item = this.filteredItems[this.selectedIndex];
			if (item) {
				this.enabledIds = toggle(this.enabledIds, item.fullId);
				this.isDirty = true;
				this.refresh();
				this.notifyChange();
			}
			return;
		}

		// Enable all (filtered if search active, otherwise all)
		if (kb.matches(data, "app.models.enableAll")) {
			const targetIds = this.searchInput.getValue() ? getItemIds(this.filteredItems) : undefined;
			this.enabledIds = enableAll(this.enabledIds, this.allIds, targetIds);
			this.isDirty = true;
			this.refresh();
			this.notifyChange();
			return;
		}

		// Clear all (filtered if search active, otherwise all)
		if (kb.matches(data, "app.models.clearAll")) {
			const targetIds = this.searchInput.getValue() ? getItemIds(this.filteredItems) : undefined;
			this.enabledIds = clearAll(this.enabledIds, this.allIds, targetIds);
			this.isDirty = true;
			this.refresh();
			this.notifyChange();
			return;
		}

		// Toggle provider of current item
		if (kb.matches(data, "app.models.toggleProvider")) {
			const item = this.filteredItems[this.selectedIndex];
			if (item?.model) {
				const provider = item.model.provider;
				const providerIds: string[] = [];
				let allEnabled = true;
				for (const id of this.allIds) {
					if (this.modelsById.get(id)!.provider !== provider) continue;
					providerIds.push(id);
					if (!isEnabled(this.enabledIds, id)) allEnabled = false;
				}
				this.enabledIds = allEnabled
					? clearAll(this.enabledIds, this.allIds, providerIds)
					: enableAll(this.enabledIds, this.allIds, providerIds);
				this.isDirty = true;
				this.refresh();
				this.notifyChange();
			}
			return;
		}

		// Save/persist to settings
		if (kb.matches(data, "app.models.save")) {
			this.callbacks.onPersist(this.enabledIds === null ? null : [...this.enabledIds]);
			this.isDirty = false;
			this.summary = this.getFooterText();
			this.invalidate();
			return;
		}

		// Ctrl+C - clear search or cancel if empty
		if (matchesKey(data, Key.ctrl("c"))) {
			if (this.searchInput.getValue()) {
				this.searchInput.clear();
				this.refresh();
			} else {
				this.callbacks.onCancel();
			}
			return;
		}

		// Escape - cancel
		if (matchesKey(data, Key.escape)) {
			this.callbacks.onCancel();
			return;
		}

		// Pass everything else to search input
		this.searchInput.handleInput(data);
		this.refresh();
	}

	getSearchInput(): Input {
		return this.searchInput;
	}
}
