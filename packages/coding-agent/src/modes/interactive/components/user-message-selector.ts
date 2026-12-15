import { RELEASE_COMPONENT_RENDER_CACHE, type Component, getKeybindings, truncateToWidth } from "@super-pi/tui";
import { theme } from "../theme/theme.ts";
import { CONTENT_COLUMNS, panelHint, panelRow, panelRule, panelTitle } from "./menu-panel.ts";
import { PickerPanel } from "./picker-panel.ts";
import { sanitizeDialogChoice } from "./selector-text.ts";
import { USER_MESSAGE_LINE_FEED_PATTERN } from "./user-message-selector-regex.ts";

interface UserMessageItem {
	id: string; // Entry ID in the session
	text: string; // The message text
	timestamp?: string; // Optional timestamp if available
}

/**
 * Custom user message list component with selection
 */
class UserMessageList implements Component {
	private messages: UserMessageItem[] = [];
	private selectedIndex: number = 0;
	public onSelect?: (entryId: string) => void;
	public onCancel?: () => void;


	constructor(messages: UserMessageItem[], initialSelectedId?: string) {
		// Store messages in chronological order (oldest to newest)
		this.messages = messages;
		const initialIndex = initialSelectedId ? messages.findIndex((message) => message.id === initialSelectedId) : -1;
		// Start with selected message if provided, else default to the most recent
		this.selectedIndex = initialIndex >= 0 ? initialIndex : Math.max(0, messages.length - 1);
	}

	invalidate(): void {
		this.frame = undefined;
	}

	private frame?: string[];
	private width = -1;
	private height = -1;
	private start = -1;
	private painted = -1;

	dispose(): void {
		this.frame = undefined;
		this.messages = [];
		this.onSelect = this.onCancel = undefined;
	}

	render(width: number, height = 21): string[] {
		const previous = this.width === width && this.height === height ? this.frame : undefined;
		if (previous && this.painted === this.selectedIndex) return previous;
		const lines: string[] = [];
		const cols = Math.min(width, CONTENT_COLUMNS);
		const count = this.messages.length;
		if (height >= 6) lines.push(previous?.[0] ?? panelRule(width));
		if (height >= 3) lines.push(panelTitle("从消息创建分支", (count ? this.selectedIndex + 1 : 0) + "/" + count, cols));
		const limit = Math.max(1, Math.min(10, height - lines.length - 1));
		const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(limit / 2), count - limit));
		if (!count) lines.push(truncateToWidth(theme.fg("muted", "  暂无用户消息"), cols));
		for (let i = start; i < Math.min(count, start + limit); i++) {
			if (previous && this.start === start && this.painted !== i && this.selectedIndex !== i) {
				lines.push(previous[lines.length]!);
				continue;
			}
			// Bound normalization before touching long prompts. Selection always uses the original entry ID.
			const text = this.messages[i]!.text;
			let stop = Math.min(text.length, cols * 4);
			if (stop && stop < text.length && text.charCodeAt(stop - 1) >= 0xd800 && text.charCodeAt(stop - 1) <= 0xdbff) stop--;
			const preview = text.slice(0, stop).replace(USER_MESSAGE_LINE_FEED_PATTERN, " ").trim();
			const label = sanitizeDialogChoice(preview) + (text.length > stop ? "…" : "");
			lines.push(panelRow(label, i === this.selectedIndex, cols, "#" + (i + 1)));
		}
		if (height >= 2) lines.push(previous?.[lines.length] ?? panelHint(cols, "新建分支", "取消"));
		this.width = width;
		this.height = height;
		this.painted = this.selectedIndex;
		this.start = start;
		return this.frame = lines;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		// Up arrow - go to previous (older) message, wrap to bottom when at top
		if (kb.matches(keyData, "tui.select.up")) {
			this.selectedIndex = this.selectedIndex === 0 ? this.messages.length - 1 : this.selectedIndex - 1;
		}
		// Down arrow - go to next (newer) message, wrap to top when at bottom
		else if (kb.matches(keyData, "tui.select.down")) {
			this.selectedIndex = this.selectedIndex === this.messages.length - 1 ? 0 : this.selectedIndex + 1;
		}
		// Enter - select message and branch
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.messages[this.selectedIndex];
			if (selected && this.onSelect) {
				this.onSelect(selected.id);
			}
		}
		// Escape - cancel
		else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.onCancel) {
				this.onCancel();
			}
		}
	}
}

/**
 * Component that renders a user message selector for branching
 */
export class UserMessageSelectorComponent extends PickerPanel {
	private emptyTimer?: ReturnType<typeof setTimeout>;
	dispose(): void {
		if (this.emptyTimer) clearTimeout(this.emptyTimer);
		this.emptyTimer = undefined;
		this.messageList.dispose();
	}
	[RELEASE_COMPONENT_RENDER_CACHE](): void { this.dispose(); }
	private messageList: UserMessageList;

	constructor(
		messages: UserMessageItem[],
		onSelect: (entryId: string) => void,
		onCancel: () => void,
		initialSelectedId?: string,
	) {
		super();

		// Create message list
		this.messageList = new UserMessageList(messages, initialSelectedId);
		this.messageList.onSelect = onSelect;
		this.messageList.onCancel = onCancel;

		this.addChild(this.messageList);

		// Auto-cancel if no messages
		if (messages.length === 0) {
			this.emptyTimer = setTimeout(onCancel, 100);
		}
	}

	override render(width: number): string[] { return this.messageList.render(width, this.available); }

	getMessageList(): UserMessageList {
		return this.messageList;
	}
}
