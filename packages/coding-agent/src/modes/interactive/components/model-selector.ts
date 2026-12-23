import { type Model, modelsAreEqual } from "@super-pi/ai";
import { fuzzyFilter, getKeybindings, type Input, matchesKey, type TUI } from "@super-pi/tui";
import type { ModelRuntime } from "../../../core/model-runtime.ts";
import { refreshModelCatalogs } from "../../../utils/abort.ts";
import { getModelSelectorSearchText } from "../model-search.ts";
import { theme } from "../theme/theme.ts";
import { panelHint, panelRow } from "./menu-panel.ts";
import { SearchPicker } from "./picker-panel.ts";
import { sanitizeDialogChoice as clean } from "./selector-text.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

interface ModelItem {
	provider: string;
	id: string;
	model: Model<any>;
}

function getSelectorItemSearchText(item: ModelItem): string {
	return getModelSelectorSearchText(item.model);
}

// In compact searches like "opus55", a greedy match can consume "op" in "anthropic".
// Use the scoped picker's ID-first order, keeping provider-qualified searches unchanged.
const COMPACT_VERSION = /^\s*[a-z]+[0-9]+\s*$/i;

function getVersionSearchText(item: ModelItem): string {
	return getModelSelectorSearchText(item.model, true);
}

interface ScopedModelItem {
	model: Model<any>;
	thinkingLevel?: string;
}

interface DefaultModelReference {
	provider: string;
	id: string;
}

type ModelScope = "all" | "scoped";

/**
 * Component that renders a model selector with search
 */
export class ModelSelectorComponent extends SearchPicker {
	private allModels: ModelItem[] = [];
	private scopedModelItems: ModelItem[] = [];
	private activeModels: ModelItem[] = [];
	private filteredModels: ModelItem[] = [];
	private currentModel?: Model<any>;
	private modelRuntime: ModelRuntime;
	private onSelectCallback: (model: Model<any>) => void;
	private onSelectAsDefaultCallback?: (model: Model<any>) => void;
	private onCancelCallback: () => void;
	private errorMessage?: string;
	private refreshStatusMessage = "正在刷新模型目录…";
	private refreshStatusSuccess = false;
	private tui: TUI;
	private scopedModels: ReadonlyArray<ScopedModelItem>;
	private defaultModel?: DefaultModelReference;
	private scope: ModelScope = "all";
	private readonly refreshAbortController = new AbortController();
	private refreshTimeout?: ReturnType<typeof setTimeout>;
	private closed = false;

	constructor(
		tui: TUI,
		currentModel: Model<any> | undefined,
		modelRuntime: ModelRuntime,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		onSelect: (model: Model<any>) => void,
		onCancel: () => void,
		initialSearchInput?: string,
		onSelectAsDefault?: (model: Model<any>) => void,
		defaultModel?: DefaultModelReference,
	) {
		super();

		this.tui = tui;
		this.currentModel = currentModel;
		this.modelRuntime = modelRuntime;
		this.scopedModels = scopedModels;
		this.scope = scopedModels.length > 0 ? "scoped" : "all";
		this.onSelectCallback = onSelect;
		this.onSelectAsDefaultCallback = onSelectAsDefault;
		this.onCancelCallback = onCancel;
		this.defaultModel = defaultModel;

		this.terminal = tui.terminal;
		if (initialSearchInput) {
			this.searchInput.setValue(initialSearchInput);
		}
		this.searchInput.onSubmit = () => {
			// Enter on search input selects the first filtered item
			if (this.filteredModels[this.selectedIndex]) {
				this.handleSelect(this.filteredModels[this.selectedIndex].model);
			}
		};
		// Render the current snapshot immediately, then refresh in the background.
		this.loadModelsFromSnapshot();
		if (initialSearchInput) this.filterModels(initialSearchInput);
		this.refreshStatus();
		this.tui.requestRender();
		void this.refreshModels();
	}

	private loadModelsFromSnapshot(): void {
		const snapshot = this.modelRuntime.getAvailableSnapshot();
		const models = new Array<ModelItem>(snapshot.length);
		for (let index = 0; index < snapshot.length; index++) {
			const model = snapshot[index]!;
			models[index] = { provider: model.provider, id: model.id, model };
		}
		this.allModels = this.sortModels(models);
		const scopedModels = new Array<ScopedModelItem>(this.scopedModels.length);
		const scopedModelItems = new Array<ModelItem>(this.scopedModels.length);
		for (let index = 0; index < this.scopedModels.length; index++) {
			const scoped = this.scopedModels[index]!;
			const refreshed = this.modelRuntime.getModel(scoped.model.provider, scoped.model.id);
			const current = refreshed ? { ...scoped, model: refreshed } : scoped;
			scopedModels[index] = current;
			scopedModelItems[index] = {
				provider: current.model.provider,
				id: current.model.id,
				model: current.model,
			};
		}
		this.scopedModels = scopedModels;
		this.scopedModelItems = scopedModelItems;
		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		this.filteredModels = this.activeModels;
		let currentIndex = -1;
		for (let index = 0; index < this.filteredModels.length; index++) {
			if (!modelsAreEqual(this.currentModel, this.filteredModels[index]!.model)) continue;
			currentIndex = index;
			break;
		}
		this.selectedIndex =
			currentIndex >= 0 ? currentIndex : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
	}

	private async refreshModels(): Promise<void> {
		const timeoutMs = 15_000;
		let timedOut = false;
		this.refreshTimeout = setTimeout(() => {
			timedOut = true;
			this.refreshAbortController.abort();
		}, timeoutMs);
		try {
			const result = await refreshModelCatalogs(this.modelRuntime, this.refreshAbortController.signal);
			if (this.closed) return;
			this.refreshStatusMessage = "";
			if ((result.aborted && timedOut) || result.errors.size > 0) {
				this.errorMessage = undefined;
				this.refreshStatusMessage = "刷新失败，使用缓存目录";
				this.refreshStatusSuccess = false;
			} else {
				this.errorMessage = this.modelRuntime.getError();
				if (!this.errorMessage) {
					this.refreshStatusMessage = "模型目录已刷新";
					this.refreshStatusSuccess = true;
				}
			}
			const focused = this.filteredModels[this.selectedIndex];
			this.loadModelsFromSnapshot();
			this.filterModels(this.searchInput.getValue());
			if (focused) for (let i = 0; i < this.filteredModels.length; i++) {
				if (!modelsAreEqual(focused.model, this.filteredModels[i]!.model)) continue;
				this.selectedIndex = i;
				break;
			}
			this.refreshStatus();
			this.tui.requestRender();
		} catch (_error) {
			if (this.closed) return;
			this.errorMessage = undefined;
			this.refreshStatusMessage = "刷新失败，使用缓存目录";
			this.refreshStatusSuccess = false;
			this.refreshStatus();
			this.tui.requestRender();
		} finally {
			if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
		}
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.refreshTimeout) clearTimeout(this.refreshTimeout);
		this.refreshAbortController.abort();
		this.refreshTimeout = undefined;
		this.allModels = [];
		this.activeModels = [];
		this.scopedModelItems = [];
		this.filteredModels = [];
		this.scopedModels = [];
		this.searchInput.setValue("");
		this.invalidate();
	}

	private sortModels(models: ModelItem[]): ModelItem[] {
		// Sort: current model first, then by provider
		models.sort((a, b) => {
			const aIsCurrent = modelsAreEqual(this.currentModel, a.model);
			const bIsCurrent = modelsAreEqual(this.currentModel, b.model);
			if (aIsCurrent && !bIsCurrent) return -1;
			if (!aIsCurrent && bIsCurrent) return 1;
			return a.provider.localeCompare(b.provider);
		});
		return models;
	}

	private isDefaultModel(model: Model<any>): boolean {
		return this.defaultModel?.provider === model.provider && this.defaultModel.id === model.id;
	}

	protected title(): string {
		return this.scopedModels.length
			? "切换模型 · " + (this.scope === "all" ? "全部" : "已选范围") + "  " + keyDisplayText("tui.input.tab") + " 切换范围"
			: "切换模型 · 已配置  /login 添加";
	}

	protected hint(width: number): string {
		return panelHint(width, "切换", "取消", this.onSelectAsDefaultCallback ? "Ctrl+S 设为默认" : "");
	}

	private refreshStatus(): void {
		this.status = this.errorMessage ? theme.fg("error", clean(this.errorMessage))
			: theme.fg(this.refreshStatusSuccess ? "success" : "muted", this.refreshStatusMessage);
		this.invalidate();
	}

	private setScope(scope: ModelScope): void {
		if (this.scope === scope) return;
		this.scope = scope;
		this.activeModels = this.scope === "scoped" ? this.scopedModelItems : this.allModels;
		let currentIndex = -1;
		for (let index = 0; index < this.activeModels.length; index++) {
			if (modelsAreEqual(this.currentModel, this.activeModels[index]!.model)) { currentIndex = index; break; }
		}
		this.selectedIndex = currentIndex >= 0 ? currentIndex : 0;
		this.filterModels(this.searchInput.getValue());
	}

	private filterModels(query: string): void {
		this.filteredModels = query
			? fuzzyFilter(this.activeModels, query, COMPACT_VERSION.test(query) ? getVersionSearchText : getSelectorItemSearchText)
			: this.activeModels;
		// When filtering by a query, move the selector to the top row so the best
		// match is highlighted. When the query is cleared, keep the current position
		// clamped to the (restored) list length.
		this.selectedIndex = query ? 0 : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
		this.invalidate();
	}

	protected count(): number { return this.filteredModels.length; }

	protected row(index: number, active: boolean, width: number): string {
		const item = this.filteredModels[index]!;
		const badges = (modelsAreEqual(this.currentModel, item.model) ? "✓ " : "") +
			(this.isDefaultModel(item.model) ? "默认 " : "");
		return panelRow(badges + clean(item.id), active, width, clean(item.provider));
	}

	protected detail(): string {
		const item = this.filteredModels[this.selectedIndex];
		return item ? clean(item.provider + " · " + item.model.name) : "";
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.input.tab")) {
			if (this.scopedModelItems.length > 0) {
				const nextScope: ModelScope = this.scope === "all" ? "scoped" : "all";
				this.setScope(nextScope);
			}
			return;
		}
		// Up arrow - wrap to bottom when at top
		if (kb.matches(keyData, "tui.select.up")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filteredModels.length - 1 : this.selectedIndex - 1;
		}
		// Down arrow - wrap to top when at bottom
		else if (kb.matches(keyData, "tui.select.down")) {
			if (this.filteredModels.length === 0) return;
			this.selectedIndex = this.selectedIndex === this.filteredModels.length - 1 ? 0 : this.selectedIndex + 1;
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selectedModel = this.filteredModels[this.selectedIndex];
			if (selectedModel) {
				this.handleSelect(selectedModel.model);
			}
		}
		// Escape or Ctrl+C
		else if (kb.matches(keyData, "tui.select.cancel")) {
			this.dispose();
			this.onCancelCallback();
		}
		else if (matchesKey(keyData, "ctrl+s") && this.onSelectAsDefaultCallback) {
			const selectedModel = this.filteredModels[this.selectedIndex];
			if (selectedModel) {
				this.dispose();
				this.onSelectAsDefaultCallback(selectedModel.model);
			}
		}
		// Pass everything else to search input
		else {
			const before = this.searchInput.getValue();
			this.searchInput.handleInput(keyData);
			if (before !== this.searchInput.getValue()) this.filterModels(this.searchInput.getValue());
			else this.invalidate();
		}
	}

	private handleSelect(model: Model<any>): void {
		this.dispose();
		this.onSelectCallback(model);
	}

	getSearchInput(): Input {
		return this.searchInput;
	}
}
