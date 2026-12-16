import { PasteBuffer, isKeyRepeat, isKeyRelease, matchesKey, wrapTextWithAnsi, type TUI } from "@super-pi/tui";
import * as os from "node:os";
import {
	type Component,
	type Focusable,
	getKeybindings,
	Input,
	truncatePanelText,
	truncateToWidth,
	visibleWidth,
} from "@super-pi/tui";
import { KeybindingsManager } from "../../../core/keybindings.ts";
import { getAgentDir } from "../../../config.ts";
import { deleteSessionFile, type SessionDeletionResult } from "../../../core/session-deletion.ts";
import type { SessionInfo, SessionListProgress } from "../../../core/session-manager.ts";
import { canonicalizePath as _canonicalizePath } from "../../../utils/paths.ts";
import { theme } from "../theme/theme.ts";
import { panelHint, panelRule, panelTitle } from "./menu-panel.ts";
import { PickerPanel } from "./picker-panel.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { SESSION_DISPLAY_CONTROL_CHARACTER_PATTERN } from "./session-selector-search-regex.ts";
import { filterAndSortSessions, type NameFilter, type SortMode } from "./session-selector-search.ts";

type SessionScope = "current" | "all";

function ignoreSessionSelectorRender(): void {}

function displayPrefix(text: string, limit: number): string {
	const unit = text.charCodeAt(limit - 1);
	return text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? limit - 1 : limit).replace(SESSION_DISPLAY_CONTROL_CHARACTER_PATTERN, " ");
}

function shortenPath(path: string, home: string): string {
	if (!path) return path;
	if (path.startsWith(home)) {
		return `~${path.slice(home.length)}`;
	}
	return path;
}

function formatSessionDate(date: Date, now: number): string {
	const diffMs = now - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);

	if (diffMins < 1) return "now";
	if (diffMins < 60) return `${diffMins}m`;
	if (diffHours < 24) return `${diffHours}h`;
	if (diffDays < 7) return `${diffDays}d`;
	if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
	if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo`;
	return `${Math.floor(diffDays / 365)}y`;
}

function canonicalizePath(path: string | undefined): string | undefined {
	if (!path) return path;
	return _canonicalizePath(path);
}

class SessionSelectorHeader implements Component {
	private scope: SessionScope;
	private sortMode: SortMode;
	private nameFilter: NameFilter;
	private requestRender: () => void;
	private loading = false;
	private loadProgress: { loaded: number; total: number } | null = null;
	private showPath = false;
	private confirmingDeletePath: string | null = null;
	private statusMessage: { type: "info" | "error"; message: string } | null = null;
	private statusTimeout: ReturnType<typeof setTimeout> | null = null;
	private showRenameHint = false;

	constructor(scope: SessionScope, sortMode: SortMode, nameFilter: NameFilter, requestRender: () => void) {
		this.scope = scope;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.requestRender = requestRender;
	}

	setScope(scope: SessionScope): void {
		this.scope = scope;
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
	}

	setLoading(loading: boolean): void {
		this.loading = loading;
		// Progress is scoped to the current load; clear whenever the loading state is set
		this.loadProgress = null;
	}

	setProgress(loaded: number, total: number): void {
		this.loadProgress = { loaded, total };
	}

	setShowPath(showPath: boolean): void {
		this.showPath = showPath;
	}

	setShowRenameHint(show: boolean): void {
		this.showRenameHint = show;
	}

	setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
	}

	private clearStatusTimeout(): void {
		if (!this.statusTimeout) return;
		clearTimeout(this.statusTimeout);
		this.statusTimeout = null;
	}

	dispose(): void {
		this.clearStatusTimeout();
		this.statusMessage = null;
		this.requestRender = ignoreSessionSelectorRender;
	}

	setStatusMessage(msg: { type: "info" | "error"; message: string } | null, autoHideMs?: number): void {
		this.clearStatusTimeout();
		this.statusMessage = msg;
		if (!msg || !autoHideMs) return;

		this.statusTimeout = setTimeout(() => {
			this.statusMessage = null;
			this.statusTimeout = null;
			this.requestRender();
		}, autoHideMs);
	}

	invalidate(): void {}

	render(width: number): string[] {
		const title = this.scope === "current" ? "恢复会话 · 当前目录" : "恢复会话 · 全部";
		const sort = this.sortMode === "threaded" ? "分支" : this.sortMode === "recent" ? "最近" : "模糊";
		const scope = this.loading ? "加载中 " + (this.loadProgress ? this.loadProgress.loaded + "/" + this.loadProgress.total : "…")
			: (this.nameFilter === "all" ? "全部" : "已命名") + " · " + sort;
		const heading = panelTitle(title, scope, width);
		if (this.confirmingDeletePath !== null) {
			const prompt = " 删除此会话？ Y 删除  Enter/Esc 取消";
			return [theme.fg("error", truncateToWidth(prompt, width))];
		}
		if (this.statusMessage) {
			const color = this.statusMessage.type === "error" ? "error" : "accent";
			return [theme.fg(color, truncateToWidth(" " + this.statusMessage.message, width))];
		}
		const keys = keyHint("app.session.toggleSort", "排序") + "  " + keyHint("app.session.toggleNamedFilter", "已命名") +
			"  " + keyHint("app.session.togglePath", this.showPath ? "隐藏路径" : "路径") +
			(this.showRenameHint ? "  " + keyHint("app.session.rename", "重命名") : "") +
			"  " + keyHint("app.session.delete", "删除") + theme.fg("muted", '  "短语" 精确搜索');
		return [heading, truncateToWidth(" " + keys, width), panelHint(width, "恢复", "取消", keyText("tui.input.tab") + " 范围")];
	}
}

/** A session tree node for hierarchical display */
interface SessionTreeNode {
	session: SessionInfo;
	children: SessionTreeNode[];
	latestActivity: number;
}

/** Flattened node for display with tree structure info */
interface FlatSessionNode {
	session: SessionInfo;
	depth: number;
	isLast: boolean;
	/** For each ancestor level, whether there are more siblings after it */
	ancestorContinues: boolean[];
}

/**
 * Build a tree structure from sessions based on parentSessionPath.
 * Returns root nodes sorted by modified date (descending).
 */
function buildSessionTree(sessions: SessionInfo[]): SessionTreeNode[] {
	const byPath = new Map<string, SessionTreeNode>();

	for (const session of sessions) {
		const sessionPath = canonicalizePath(session.path) ?? session.path;
		byPath.set(sessionPath, { session, children: [], latestActivity: session.modified.getTime() });
	}

	const roots: SessionTreeNode[] = [];

	for (const session of sessions) {
		const sessionPath = canonicalizePath(session.path) ?? session.path;
		const node = byPath.get(sessionPath)!;
		const parentPath = canonicalizePath(session.parentSessionPath);

		if (parentPath && byPath.has(parentPath)) {
			byPath.get(parentPath)!.children.push(node);
		} else {
			roots.push(node);
		}
	}

	const updateLatestActivity = (node: SessionTreeNode): number => {
		let latestActivity = node.session.modified.getTime();
		for (const child of node.children) {
			latestActivity = Math.max(latestActivity, updateLatestActivity(child));
		}
		node.latestActivity = latestActivity;
		return latestActivity;
	};

	for (const root of roots) {
		updateLatestActivity(root);
	}

	// Sort children and roots by latest activity in each subtree (descending)
	const sortNodes = (nodes: SessionTreeNode[]): void => {
		nodes.sort((a, b) => b.latestActivity - a.latestActivity);
		for (const node of nodes) {
			sortNodes(node.children);
		}
	};
	sortNodes(roots);

	return roots;
}

/**
 * Flatten tree into display list with tree structure metadata.
 */
function flattenSessionTree(roots: SessionTreeNode[]): FlatSessionNode[] {
	const result: FlatSessionNode[] = [];

	const walk = (node: SessionTreeNode, depth: number, ancestorContinues: boolean[], isLast: boolean): void => {
		result.push({ session: node.session, depth, isLast, ancestorContinues });

		for (let i = 0; i < node.children.length; i++) {
			const childIsLast = i === node.children.length - 1;
			// Only show continuation line for non-root ancestors
			const continues = depth > 0 ? !isLast : false;
			walk(node.children[i]!, depth + 1, [...ancestorContinues, continues], childIsLast);
		}
	};

	for (let i = 0; i < roots.length; i++) {
		walk(roots[i]!, 0, [], i === roots.length - 1);
	}

	return result;
}

/**
 * Custom session list component with multi-line items and search
 */
class SessionList implements Component, Focusable {
	public getSelectedSessionPath(): string | undefined {
		const selected = this.filteredSessions[this.selectedIndex];
		return selected?.session.path;
	}
	private allSessions: SessionInfo[] = [];
	private filteredSessions: FlatSessionNode[] = [];
	private flat = false;
	private readonly home = os.homedir();
	private selectedIndex: number = 0;
	private searchInput: Input;
	private showCwd = false;
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private keybindings: KeybindingsManager;
	private showPath = false;
	private confirmingDeletePath: string | null = null;
	private currentSessionCanonicalPath?: string;
	private currentSessionPaths = new Set<string>();
	public onSelect?: (sessionPath: string) => void;
	public onCancel?: () => void;
	public onExit: () => void = () => {};
	public onToggleScope?: () => void;
	public onToggleSort?: () => void;
	public onToggleNameFilter?: () => void;
	public onTogglePath?: (showPath: boolean) => void;
	public onDeleteConfirmationChange?: (path: string | null) => void;
	public onDeleteSession?: (sessionPath: string) => Promise<void>;
	public onRenameSession?: (sessionPath: string) => void;
	public onError?: (message: string) => void;
	private maxVisible: number = 10; // Max sessions visible (one line each)

	// Focusable implementation - propagate to searchInput for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		sessions: SessionInfo[],
		showCwd: boolean,
		sortMode: SortMode,
		nameFilter: NameFilter,
		keybindings: KeybindingsManager,
		currentSessionFilePath?: string,
	) {
		this.allSessions = sessions;
		this.filteredSessions = [];
		this.searchInput = new Input();
		this.showCwd = showCwd;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.keybindings = keybindings;
		this.currentSessionCanonicalPath = canonicalizePath(currentSessionFilePath);
		this.updateCurrentSessionPaths();
		this.filterSessions("");

		// Handle Enter in search input - select current item
		this.searchInput.onSubmit = () => {
			if (this.filteredSessions[this.selectedIndex]) {
				const selected = this.filteredSessions[this.selectedIndex];
				if (this.onSelect) {
					this.onSelect(selected.session.path);
				}
			}
		};
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
		this.filterSessions(this.searchInput.getValue());
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
		this.filterSessions(this.searchInput.getValue());
	}

	setSessions(sessions: SessionInfo[], showCwd: boolean): void {
		this.allSessions = sessions;
		this.showCwd = showCwd;
		this.updateCurrentSessionPaths();
		this.filterSessions(this.searchInput.getValue());
	}

	private updateCurrentSessionPaths(): void {
		this.currentSessionPaths = new Set<string>();
		if (!this.currentSessionCanonicalPath) return;
		for (const session of this.allSessions) {
			if (this.isCurrentSessionPath(session.path)) this.currentSessionPaths.add(session.path);
		}
	}

	dispose(): void {
		this.currentSessionPaths.clear();
		this.deleteShown = false;
		this.deleteTerminal = undefined;
		this.allSessions = [];
		this.filteredSessions = [];
		this.searchInput.setValue("");
		this.confirmingDeletePath = null;
		this.paste.clear();
	}

	private filterSessions(query: string): void {
		if (this.confirmingDeletePath !== null) this.setConfirmingDeletePath(null);
		const trimmed = query.trim();
		const filtered = filterAndSortSessions(this.allSessions, query, this.sortMode, this.nameFilter);
		if (this.sortMode === "threaded" && !trimmed) {
			this.filteredSessions = flattenSessionTree(buildSessionTree(filtered));
			this.flat = false;
		} else {
			// Only flat display nodes are reusable. Never mutate the session objects.
			if (!this.flat) this.filteredSessions = [];
			this.flat = true;
			for (let i = 0; i < filtered.length; i++) {
				const node = this.filteredSessions[i];
				if (node) node.session = filtered[i]!;
				else this.filteredSessions.push({ session: filtered[i]!, depth: 0, isLast: true, ancestorContinues: [] });
			}
			this.filteredSessions.length = filtered.length;
		}
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredSessions.length - 1));
	}

	private setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
		this.deleteShown = false;
		this.onDeleteConfirmationChange?.(path);
	}

	private startDeleteConfirmationForSelectedSession(): void {
		const selected = this.filteredSessions[this.selectedIndex];
		if (!selected) return;

		// Prevent deleting current session
		if (this.isCurrentSessionPath(selected.session.path)) {
			this.onError?.("Cannot delete the currently active session");
			return;
		}

		this.setConfirmingDeletePath(selected.session.path);
	}

	private isCurrentSessionPath(path: string): boolean {
		if (!this.currentSessionCanonicalPath) return false;
		return (canonicalizePath(path) ?? path) === this.currentSessionCanonicalPath;
	}

	invalidate(): void {}

	private deleteShown = false;
	private deleteTerminal?: PickerPanel["terminal"];
	private deleteRows = 0;
	private deleteColumns = 0;

	beginFrame(terminal?: PickerPanel["terminal"]): void {
		this.deleteShown = false;
		this.deleteTerminal = terminal;
	}

	render(width: number, height = 12): string[] {
		if (this.confirmingDeletePath !== null) {
			const session = this.filteredSessions[this.selectedIndex]?.session;
			this.deleteShown = false;
			if (!session || session.path !== this.confirmingDeletePath || height < 2 || width < 32 || width > (this.deleteTerminal?.columns ?? width)) return [truncateToWidth(" 放大窗口 · Esc 取消", width)];
			const name = displayPrefix(session.name || session.firstMessage || session.id, width * 4);
			const path = session.path.replace(SESSION_DISPLAY_CONTROL_CHARACTER_PATTERN, " ");
			const rows = wrapTextWithAnsi(path, width - 2);
			if (rows.length + 1 > height) return [truncateToWidth(" 放大窗口查看待删会话 · Esc 取消", width)];
			const result = [theme.fg("error", truncatePanelText("› " + name, width))];
			for (const row of rows) result.push("  " + row);
			this.deleteRows = this.deleteTerminal?.rows ?? 0;
			this.deleteColumns = this.deleteTerminal?.columns ?? 0;
			this.deleteShown = true;
			return result;
		}
		const lines: string[] = [];
		if (height >= 2) lines.push(this.searchInput.render(width)[0]!);
		const available = height - lines.length;
		this.maxVisible = Math.max(1, Math.min(10, available - Number(this.filteredSessions.length > available)));

		if (this.filteredSessions.length === 0) {
			let emptyMessage: string;
			if (this.nameFilter === "named") {
				const toggleKey = keyText("app.session.toggleNamedFilter");
				if (this.showCwd) {
					emptyMessage = `  No named sessions found. Press ${toggleKey} to show all.`;
				} else {
					emptyMessage = `  No named sessions in current folder. Press ${toggleKey} to show all, or Tab to view all.`;
				}
			} else if (this.showCwd) {
				// "All" scope - no sessions anywhere that match filter
				emptyMessage = "  No sessions found";
			} else {
				// "Current folder" scope - hint to try "all"
				emptyMessage = "  No sessions in current folder. Press Tab to view all.";
			}
			lines.push(theme.fg("muted", truncateToWidth(emptyMessage, width, "…")));
			return lines;
		}

		// Calculate visible range with scrolling
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filteredSessions.length - this.maxVisible),
		);
		const endIndex = Math.min(startIndex + this.maxVisible, this.filteredSessions.length);

		const now = Date.now();
		// Render visible sessions (one line each with tree structure)
		for (let i = startIndex; i < endIndex; i++) {
			const node = this.filteredSessions[i]!;
			const session = node.session;
			const isSelected = i === this.selectedIndex;
			const isConfirmingDelete = session.path === this.confirmingDeletePath;
			const isCurrent = this.currentSessionPaths.has(session.path);

			// Build tree prefix
			const prefix = this.buildTreePrefix(node, width);

			// Session display text (name or first message)
			const hasName = !!session.name;
			const displayText = session.name ?? session.firstMessage ?? "";
			const normalizedMessage = displayPrefix(displayText, width * 4).trim();

			// Right side: message count and age
			const age = formatSessionDate(session.modified, now);
			const msgCount = String(session.messageCount);
			let rightPart = `${msgCount} ${age}`;
			if (this.showCwd && session.cwd) {
				rightPart = `${shortenPath(session.cwd, this.home)} ${rightPart}`;
			}
			if (this.showPath) {
				rightPart = `${shortenPath(session.path, this.home)} ${rightPart}`;
			}

			// Cursor
			const cursor = isSelected ? theme.fg("accent", "› ") : "  ";

			// Calculate available width for message
			const prefixWidth = visibleWidth(prefix);
			const rightWidth = visibleWidth(rightPart) + 2; // +2 for spacing
			const availableForMsg = width - 2 - prefixWidth - rightWidth; // -2 for cursor

			const truncatedMsg = truncatePanelText((isCurrent ? "✓ " : "") + normalizedMessage, Math.max(10, availableForMsg), "…");

			// Style message
			let messageColor: "error" | "warning" | "accent" | null = null;
			if (isConfirmingDelete) {
				messageColor = "error";
			} else if (isCurrent) {
				messageColor = "accent";
			} else if (hasName) {
				messageColor = "warning";
			}
			let styledMsg = messageColor ? theme.fg(messageColor, truncatedMsg) : truncatedMsg;
			if (isSelected) {
				styledMsg = theme.bold(styledMsg);
			}

			// Build line
			const leftPart = cursor + theme.fg("dim", prefix) + styledMsg;
			const leftWidth = visibleWidth(leftPart);
			const spacing = Math.max(1, width - leftWidth - visibleWidth(rightPart));
			const remaining = Math.max(0, width - leftWidth - spacing);
			const right = truncatePanelText(rightPart, remaining);
			const styledRight = theme.fg(isConfirmingDelete ? "error" : "dim", right);
			let line = truncateToWidth(leftPart + " ".repeat(spacing) + styledRight, width);
			if (isSelected) {
				const pad = Math.max(0, width - visibleWidth(line));
				line = theme.bg("selectedBg", line + " ".repeat(pad));
			}
			lines.push(line);
		}

		// Add scroll indicator if needed
		if (lines.length < height && (startIndex > 0 || endIndex < this.filteredSessions.length)) {
			const scrollText = `  (${this.selectedIndex + 1}/${this.filteredSessions.length})`;
			const scrollInfo = theme.fg("muted", truncateToWidth(scrollText, width, ""));
			lines.push(scrollInfo);
		}

		return lines;
	}

	private buildTreePrefix(node: FlatSessionNode, width: number): string {
		if (!node.depth) return "";
		const start = Math.max(0, node.ancestorContinues.length - Math.floor(width / 9));
		let prefix = start ? "… " : "";
		for (let i = start; i < node.ancestorContinues.length; i++) prefix += node.ancestorContinues[i] ? "│  " : "   ";
		return prefix + (node.isLast ? "└─ " : "├─ ");
	}

	readonly selectionPaging = true;
	readonly guardPasteKeys = true;
	get batchEdits(): boolean { return this.confirmingDeletePath === null; }
	private readonly paste = new PasteBuffer();

	acceptPaste(text: string): void {
		if (this.confirmingDeletePath === null) {
			this.searchInput.acceptPaste(text);
			this.filterSessions(this.searchInput.getValue());
		}
	}

	handleInput(keyData: string): void {
		keyData = this.paste.key(keyData, this);
		if (!keyData) return;
		const kb = getKeybindings();

		if (isKeyRelease(keyData)) return;
		// Handle delete confirmation state first - intercept all keys
		if (this.confirmingDeletePath !== null) {
			if (isKeyRepeat(keyData)) return;
			if (matchesKey(keyData, "y") || matchesKey(keyData, "shift+y")) {
				if (!this.deleteShown || this.deleteRows !== (this.deleteTerminal?.rows ?? 0) ||
					this.deleteColumns !== (this.deleteTerminal?.columns ?? 0)) return;
				const pathToDelete = this.confirmingDeletePath;
				this.setConfirmingDeletePath(null);
				void this.onDeleteSession?.(pathToDelete);
				return;
			}
			if (kb.matches(keyData, "tui.select.cancel") || kb.matches(keyData, "tui.select.confirm") || matchesKey(keyData, "n") || matchesKey(keyData, "shift+n")) {
				this.setConfirmingDeletePath(null);
				return;
			}
			// Ignore all other keys while confirming
			return;
		}

		if (kb.matches(keyData, "tui.input.tab")) {
			if (this.onToggleScope) {
				this.onToggleScope();
			}
			return;
		}

		if (kb.matches(keyData, "app.session.toggleSort")) {
			this.onToggleSort?.();
			return;
		}

		if (this.keybindings.matches(keyData, "app.session.toggleNamedFilter")) {
			this.onToggleNameFilter?.();
			return;
		}

		// Ctrl+P: toggle path display
		if (kb.matches(keyData, "app.session.togglePath")) {
			this.showPath = !this.showPath;
			this.onTogglePath?.(this.showPath);
			return;
		}

		// Ctrl+D: initiate delete confirmation (useful on terminals that don't distinguish Ctrl+Backspace from Backspace)
		if (kb.matches(keyData, "app.session.delete")) {
			if (!isKeyRepeat(keyData)) this.startDeleteConfirmationForSelectedSession();
			return;
		}

		// Rename selected session
		if (kb.matches(keyData, "app.session.rename")) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected) {
				this.onRenameSession?.(selected.session.path);
			}
			return;
		}

		// Ctrl+Backspace: non-invasive convenience alias for delete
		// Only triggers deletion when the query is empty; otherwise it is forwarded to the input
		if (kb.matches(keyData, "app.session.deleteNoninvasive")) {
			if (this.searchInput.getValue().length > 0) {
				this.searchInput.handleInput(keyData);
				this.filterSessions(this.searchInput.getValue());
				return;
			}

			this.startDeleteConfirmationForSelectedSession();
			return;
		}

		// Up arrow
		if (kb.matches(keyData, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		}
		// Down arrow
		else if (kb.matches(keyData, "tui.select.down")) {
			this.selectedIndex = Math.min(this.filteredSessions.length - 1, this.selectedIndex + 1);
		}
		// Page up - jump up by maxVisible items
		else if (kb.matches(keyData, "tui.select.pageUp")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisible);
		}
		// Page down - jump down by maxVisible items
		else if (kb.matches(keyData, "tui.select.pageDown")) {
			this.selectedIndex = Math.min(this.filteredSessions.length - 1, this.selectedIndex + this.maxVisible);
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected && this.onSelect) {
				this.onSelect(selected.session.path);
			}
		}
		// Escape - cancel
		else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.onCancel) {
				this.onCancel();
			}
		}
		// Pass everything else to search input
		else {
			const before = this.searchInput.getValue();
			this.searchInput.handleInput(keyData);
			if (before !== this.searchInput.getValue()) this.filterSessions(this.searchInput.getValue());
		}
	}
}

type SessionsLoader = (onProgress?: SessionListProgress) => Promise<SessionInfo[]>;

/**
 * Component that renders a session selector
 */
export class SessionSelectorComponent extends PickerPanel implements Focusable {
	readonly selectionPaging = true;
	readonly guardPasteKeys = true;
	get batchEdits(): boolean { return this.mode === "rename" || this.sessionList.batchEdits; }
	acceptPaste(text: string): void {
		if (this.mode === "rename") this.renameInput.acceptPaste(text);
		else this.sessionList.acceptPaste(text);
	}
	handleInput(data: string): void {
		if (this.mode === "rename") {
			const kb = getKeybindings();
			if (kb.matches(data, "tui.select.cancel")) {
				this.exitRenameMode();
				return;
			}
			this.renameInput.handleInput(data);
			return;
		}

		this.sessionList.handleInput(data);
	}

	private canRename = true;
	private sessionList: SessionList;
	private header: SessionSelectorHeader;
	private keybindings: KeybindingsManager;
	private scope: SessionScope = "current";
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private currentSessions: SessionInfo[] | null = null;
	private allSessions: SessionInfo[] | null = null;
	private currentSessionsLoader: SessionsLoader;
	private allSessionsLoader: SessionsLoader;
	private requestRender: () => void;
	private renameSession?: (sessionPath: string, currentName: string | undefined) => Promise<void>;
	private currentLoading = false;
	private allLoading = false;
	private allLoadSeq = 0;
	private lifecycleGeneration = 0;
	private disposed = false;
	private deleteSessionOperation: (sessionPath: string) => SessionDeletionResult;

	private mode: "list" | "rename" = "list";
	private renameInput = new Input();
	private renameTargetPath: string | null = null;

	// Focusable implementation - propagate to sessionList for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.sessionList.focused = value;
		this.renameInput.focused = value;
		if (value && this.mode === "rename") {
			this.renameInput.focused = true;
		}
	}

	override render(width: number): string[] {
		this.sessionList.beginFrame(this.terminal);
		const height = this.available;
		const lines: string[] = [];
		if (height >= 6) lines.push(panelRule(width));
		if (this.mode === "rename") {
			if (height >= 3) lines.push(panelTitle("重命名会话", "", width));
			lines.push(this.renameInput.render(width)[0]!);
			if (height >= 2) lines.push(panelHint(width, "保存", "取消"));
			return lines;
		}
		const header = this.header.render(width);
		if (height >= 2 || header.length === 1) lines.push(header[0]!);
		const hint = header.length > 1 && height >= 4;
		const extra = hint && height >= 8;
		const capacity = height - lines.length - Number(hint) - Number(extra);
		if (capacity > 0) {
			const list = this.sessionList.render(width, capacity);
			for (const line of list) lines.push(line);
		}
		if (extra) lines.push(header[1]!);
		if (hint) lines.push(header[2]!);
		return lines;
	}

	constructor(
		currentSessionsLoader: SessionsLoader,
		allSessionsLoader: SessionsLoader,
		onSelect: (sessionPath: string) => void,
		onCancel: () => void,
		onExit: () => void,
		requestRender: () => void,
		options?: {
			/** Lease domain of the active host; defaults to the startup agent directory. */
			agentDir?: string;
			renameSession?: (sessionPath: string, currentName: string | undefined) => Promise<void>;
			showRenameHint?: boolean;
			keybindings?: KeybindingsManager;
		},
		currentSessionFilePath?: string,
	) {
		super();
		const agentDir = options?.agentDir ?? getAgentDir();
		this.deleteSessionOperation = (sessionPath) => deleteSessionFile(sessionPath, agentDir);
		this.keybindings = options?.keybindings ?? KeybindingsManager.create();
		this.currentSessionsLoader = currentSessionsLoader;
		this.allSessionsLoader = allSessionsLoader;
		this.requestRender = requestRender;
		this.header = new SessionSelectorHeader(this.scope, this.sortMode, this.nameFilter, this.requestRender);
		const renameSession = options?.renameSession;
		this.renameSession = renameSession;
		this.canRename = !!renameSession;
		this.header.setShowRenameHint(options?.showRenameHint ?? this.canRename);

		// Create session list (starts empty, will be populated after load)
		this.sessionList = new SessionList(
			[],
			false,
			this.sortMode,
			this.nameFilter,
			this.keybindings,
			currentSessionFilePath,
		);

		this.addChild(this.sessionList);

		this.renameInput.onSubmit = (value) => {
			void this.confirmRename(value);
		};

		// Ensure header status timeouts are cleared when leaving the selector
		const clearStatusMessage = () => this.header.setStatusMessage(null);
		this.sessionList.onSelect = (sessionPath) => {
			clearStatusMessage();
			onSelect(sessionPath);
		};
		this.sessionList.onCancel = () => {
			clearStatusMessage();
			onCancel();
		};
		this.sessionList.onExit = () => {
			clearStatusMessage();
			onExit();
		};
		this.sessionList.onToggleScope = () => this.toggleScope();
		this.sessionList.onToggleSort = () => this.toggleSortMode();
		this.sessionList.onToggleNameFilter = () => this.toggleNameFilter();
		this.sessionList.onRenameSession = (sessionPath) => {
			if (!renameSession) return;
			if (this.scope === "current" && this.currentLoading) return;
			if (this.scope === "all" && this.allLoading) return;

			const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
			const session = sessions.find((s) => s.path === sessionPath);
			this.enterRenameMode(sessionPath, session?.name);
		};

		// Sync list events to header
		this.sessionList.onTogglePath = (showPath) => {
			this.header.setShowPath(showPath);
			this.requestRender();
		};
		this.sessionList.onDeleteConfirmationChange = (path) => {
			this.header.setConfirmingDeletePath(path);
			this.requestRender();
		};
		this.sessionList.onError = (msg) => {
			this.header.setStatusMessage({ type: "error", message: msg }, 3000);
			this.requestRender();
		};

		// Handle session deletion
		this.sessionList.onDeleteSession = async (sessionPath: string) => {
			const lifecycleGeneration = this.lifecycleGeneration;
			const result = await this.deleteSessionOperation(sessionPath);
			if (lifecycleGeneration !== this.lifecycleGeneration) return;

			if (result.ok) {
				if (this.currentSessions) {
					this.currentSessions = this.currentSessions.filter((s) => s.path !== sessionPath);
				}
				if (this.allSessions) {
					this.allSessions = this.allSessions.filter((s) => s.path !== sessionPath);
				}

				const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
				const showCwd = this.scope === "all";
				this.sessionList.setSessions(sessions, showCwd);

				const msg = result.method === "trash" ? "Session moved to trash" : "Session deleted";
				this.header.setStatusMessage({ type: "info", message: msg }, 2000);
				await this.refreshSessionsAfterMutation();
				if (lifecycleGeneration !== this.lifecycleGeneration) return;
			} else {
				const errorMessage = result.error ?? "Unknown error";
				this.header.setStatusMessage({ type: "error", message: `Failed to delete: ${errorMessage}` }, 3000);
			}

			this.requestRender();
		};

		// Start loading current sessions immediately
		this.loadCurrentSessions();
	}

	private loadCurrentSessions(): void {
		void this.loadScope("current", "initial");
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.lifecycleGeneration++;
		this.allLoadSeq++;
		this.currentLoading = false;
		this.allLoading = false;
		this.header.dispose();
		this.sessionList.dispose();
		this.currentSessions = [];
		this.allSessions = [];
		this.renameInput.setValue("");
		this.renameTargetPath = null;
		this.requestRender = ignoreSessionSelectorRender;
	}

	private enterRenameMode(sessionPath: string, currentName: string | undefined): void {
		this.mode = "rename";
		this.renameTargetPath = sessionPath;
		this.renameInput.setValue(currentName ?? "");
		this.renameInput.focused = true;

		this.clear();
		this.addChild(this.renameInput);
		this.requestRender();
	}

	private exitRenameMode(): void {
		this.mode = "list";
		this.renameTargetPath = null;

		this.clear();
		this.addChild(this.sessionList);

		this.requestRender();
	}

	private async confirmRename(value: string): Promise<void> {
		const next = value.trim();
		if (!next) return;
		const target = this.renameTargetPath;
		if (!target) {
			this.exitRenameMode();
			return;
		}

		// Find current name for callback
		const renameSession = this.renameSession;
		if (!renameSession) {
			this.exitRenameMode();
			return;
		}

		try {
			await renameSession(target, next);
			await this.refreshSessionsAfterMutation();
		} finally {
			this.exitRenameMode();
		}
	}

	private async loadScope(scope: SessionScope, reason: "initial" | "refresh" | "toggle"): Promise<void> {
		if (this.disposed) return;
		const lifecycleGeneration = this.lifecycleGeneration;
		const showCwd = scope === "all";

		// Mark loading
		if (scope === "current") {
			this.currentLoading = true;
		} else {
			this.allLoading = true;
		}

		const seq = scope === "all" ? ++this.allLoadSeq : undefined;
		this.header.setScope(scope);
		this.header.setLoading(true);
		this.requestRender();

		const onProgress = (loaded: number, total: number) => {
			if (lifecycleGeneration !== this.lifecycleGeneration) return;
			if (scope !== this.scope) return;
			if (seq !== undefined && seq !== this.allLoadSeq) return;
			this.header.setProgress(loaded, total);
			this.requestRender();
		};

		try {
			const sessions = await (scope === "current"
				? this.currentSessionsLoader(onProgress)
				: this.allSessionsLoader(onProgress));

			if (lifecycleGeneration !== this.lifecycleGeneration) return;
			if (scope === "current") {
				this.currentSessions = sessions;
				this.currentLoading = false;
			} else {
				this.allSessions = sessions;
				this.allLoading = false;
			}

			if (scope !== this.scope) return;
			if (seq !== undefined && seq !== this.allLoadSeq) return;

			this.header.setLoading(false);
			this.sessionList.setSessions(sessions, showCwd);
			this.requestRender();
		} catch (err) {
			if (lifecycleGeneration !== this.lifecycleGeneration) return;
			if (scope === "current") {
				this.currentLoading = false;
			} else {
				this.allLoading = false;
			}

			if (scope !== this.scope) return;
			if (seq !== undefined && seq !== this.allLoadSeq) return;

			const message = err instanceof Error ? err.message : String(err);
			this.header.setLoading(false);
			this.header.setStatusMessage({ type: "error", message: `Failed to load sessions: ${message}` }, 4000);

			if (reason === "initial") {
				this.sessionList.setSessions([], showCwd);
			}
			this.requestRender();
		}
	}

	private toggleSortMode(): void {
		// Cycle: threaded -> recent -> relevance -> threaded
		this.sortMode = this.sortMode === "threaded" ? "recent" : this.sortMode === "recent" ? "relevance" : "threaded";
		this.header.setSortMode(this.sortMode);
		this.sessionList.setSortMode(this.sortMode);
		this.requestRender();
	}

	private toggleNameFilter(): void {
		this.nameFilter = this.nameFilter === "all" ? "named" : "all";
		this.header.setNameFilter(this.nameFilter);
		this.sessionList.setNameFilter(this.nameFilter);
		this.requestRender();
	}

	private async refreshSessionsAfterMutation(): Promise<void> {
		await this.loadScope(this.scope, "refresh");
	}

	private toggleScope(): void {
		if (this.scope === "current") {
			this.scope = "all";
			this.header.setScope(this.scope);

			if (this.allSessions !== null) {
				this.header.setLoading(false);
				this.sessionList.setSessions(this.allSessions, true);
				this.requestRender();
				return;
			}

			if (!this.allLoading) {
				void this.loadScope("all", "toggle");
			}
			return;
		}

		this.scope = "current";
		this.header.setScope(this.scope);
		this.header.setLoading(this.currentLoading);
		this.sessionList.setSessions(this.currentSessions ?? [], false);
		this.requestRender();
	}

	getSessionList(): SessionList {
		return this.sessionList;
	}
}
