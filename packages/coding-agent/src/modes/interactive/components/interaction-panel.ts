import { PasteBuffer, RELEASE_COMPONENT_RENDER_CACHE } from "@super-pi/tui";
import { getKeybindings, Input, isKeyRelease, isKeyRepeat, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type TUI } from "@super-pi/tui";
import type { QuestionPage, QuestionPageResult } from "../../../core/extensions/types.ts";
import { MAX_QUESTION_ANSWER_LENGTH } from "../../../core/tools/question-dialogs.ts";
import { hasChoiceText, sanitizeDialogChoice, sanitizeDialogText } from "./selector-text.ts";
import { theme } from "../theme/theme.ts";
import { CONTENT_COLUMNS, menuHeight, panelRule } from "./menu-panel.ts";

import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

/** A temporary, keyboard-focused overlay. Content is prepared by its caller at open time. */
export class InteractionPanel {
	private selected = 0;
	private top = 0;
	private width = -1;
	private height = -1;
	private painted = -1;
	private columns = -1;
	private revealChoice = false;
	private page?: QuestionPage;
	private finishPage?: (result?: QuestionPageResult) => void;
	private input?: Input;
	private hasFocus = false;
	get focused(): boolean { return this.hasFocus; }
	set focused(value: boolean) {
		this.hasFocus = value;
		if (this.input) this.input.focused = value;
		this.frame = undefined;
	}
	private get editing(): boolean { return !!this.page && this.selected === this.page.options.length; }
	private get contentRows(): number {
		return Math.max(0, this.height - (this.height >= 4 ? 2 : 1) - (this.editing ? 1 : 0));
	}
	private questionRow = -1;
	private starts: number[] = [];
	private lines: string[] = [];
	private frame: string[] | undefined;
	private body: string;
	private readonly menuDetail: boolean;
	private formatBody?: () => string;
	private dimColor = "";
	private heightForTerminal(): number {
		return this.menuDetail ? menuHeight(this.terminal.rows) : Math.max(1, this.terminal.rows);
	}
	private progress = "";
	private heading?: string;
	private description?: string;
	private formatQuestion(): void {
		const page = this.page;
		this.progress = page && page.count > 1 ? (page.index + 1) + "/" + page.count + "  " : "";
		this.body = (this.progress ? theme.fg("dim", this.progress) : "") + theme.fg("accent", theme.bold(this.heading!));
		if (this.description) this.body += "\n" + theme.fg("muted", this.description);
	}

	setQuestion(title: string, description?: string): void {
		this.heading = sanitizeDialogText(title);
		this.description = description && sanitizeDialogText(description);
		this.invalidate();
	}
	private choices: readonly string[];
	private readonly terminal: TUI["terminal"];
	private done: ((index?: number) => void) | undefined;

	constructor(body: string | (() => string), choices: readonly string[], terminal: TUI["terminal"],
		done: (index?: number) => void, menuDetail = false) {
		this.menuDetail = menuDetail;
		if (typeof body === "function") {
			this.formatBody = body;
			this.dimColor = theme.getFgAnsi("dim");
			this.body = body();
		} else this.body = body;
		this.choices = choices;
		this.terminal = terminal;
		this.done = done;
	}

	static forQuestion(page: QuestionPage, terminal: TUI["terminal"], done: (result?: QuestionPageResult) => void): InteractionPanel {
		const choices = page.options.map(sanitizeDialogChoice);
		if (choices.length) choices.push(`${choices.length + 1}. 自定义回答…`);
		const panel = new InteractionPanel("", choices, terminal, () => done());
		panel.page = page;
		panel.setQuestion(page.title, page.description);
		panel.finishPage = done;
		panel.selected = page.selected;
		panel.input = new Input();
		panel.input.setValue(page.text, page.text.length);
		return panel;
	}

	private submitPage(back: boolean): void {
		const text = this.input!.getValue();
		if (!back && this.editing && (!text.trim() || text.length > MAX_QUESTION_ANSWER_LENGTH)) return;
		const finish = this.finishPage;
		this.dispose();
		finish?.({ back, selected: this.selected, text });
	}

	invalidate(): void {
		if (this.heading !== undefined) this.formatQuestion();
		if (this.formatBody && this.dimColor !== theme.getFgAnsi("dim")) {
			this.dimColor = theme.getFgAnsi("dim");
			this.body = this.formatBody();
		}
		this.width = -1;
		this.painted = -1;
		this.frame = undefined;
	}

	render(panelWidth: number): string[] {
		if (!this.done) return this.lines;
		const width = this.menuDetail ? Math.min(panelWidth, CONTENT_COLUMNS) : panelWidth;
		const height = this.heightForTerminal();
		if (width !== this.width) {
			this.width = width;
			this.lines = wrapTextWithAnsi(this.body, Math.max(1, width - 2));
			this.questionRow = -1;
			if (this.page) {
				for (let row = 0; row < this.lines.length; row++) {
					const plain = stripTerminalSequences(this.lines[row]!);
					if (hasChoiceText(row ? plain : plain.slice(this.progress.length))) {
						this.questionRow = row;
						break;
					}
				}
			}
			this.starts.length = 0;
			if (this.choices.length) this.lines.push("");
			for (let i = 0; i < this.choices.length; i++) {
				this.starts.push(this.lines.length);
				const wrapped = wrapTextWithAnsi(this.choices[i]!, Math.max(1, width - 4));
				for (let j = 0; j < wrapped.length; j++) {
					this.lines.push(wrapped[j]!);
				}
			}
			this.frame = undefined;
		}
		if (this.frame && this.height === height && this.columns === this.terminal.columns) return this.frame;
		this.columns = this.terminal.columns;
		this.painted = -1;
		this.height = height;
		const available = this.contentRows;
		if (this.revealChoice) {
			const start = this.starts[this.selected] ?? 0;
			const end = this.starts[this.selected + 1] ?? this.lines.length;
			this.top = Math.min(start, Math.max(this.top, end - available));
			this.revealChoice = false;
		}
		this.top = Math.max(0, Math.min(this.top, this.lines.length - available));
		const frame: string[] = [];
		const pinQuestion = this.editing && height >= 5 && this.questionRow >= 0 && this.top > this.questionRow;
		if (height >= 4) frame.push(pinQuestion ? " " + this.lines[this.questionRow]! : panelRule(panelWidth));
		const firstChoice = this.starts[0] ?? this.lines.length;
		const selectedStart = this.starts[this.selected] ?? this.lines.length;
		const selectedEnd = this.starts[this.selected + 1] ?? this.lines.length;
		const choice = this.choices[this.selected];
		const questionVisible = pinQuestion || (this.questionRow >= this.top && this.questionRow < this.top + available);
		const readable = choice === undefined ? this.editing && questionVisible
			: (!this.editing || questionVisible) && selectedStart >= this.top && selectedEnd <= this.top + available
				&& hasChoiceText(choice) && visibleWidth(choice) > 0;
		if (width >= 8 && width <= this.columns && available > 0 && readable) this.painted = this.selected;
		for (let i = this.top; i < Math.min(this.lines.length, this.top + available); i++) {
			const row = this.lines[i]!;
			if (i >= selectedStart && i < selectedEnd) {
				if (visibleWidth(row) + 2 > width) this.painted = -1;
				const text = truncateToWidth((i === selectedStart ? "› " : "  ") + row, width);
				frame.push(theme.bg("selectedBg", text + " ".repeat(Math.max(0, width - visibleWidth(text)))));
			} else frame.push(truncateToWidth((i >= firstChoice ? "  " : " ") + row, width));
		}
		if (this.editing && height > 1) frame.push(this.input!.render(width)[0]!);
		const multi = this.page !== undefined && this.page.count > 1;
		const confirm = multi ? (this.page!.index + 1 === this.page!.count ? "提交全部答案" : "下一题") : "确认";
		let help = this.choices.length ? "↑↓ 选择  " : "";
		if (this.choices.length || this.page) help += keyHint("tui.select.confirm", confirm) + "  ";
		if (this.lines.length > available) help += "PgUp/PgDn 翻页  ";
		if (!multi) help += keyHint("tui.select.cancel", "关闭");
		else {
			if (this.page!.index > 0) help += rawKeyHint("Esc", "上一题");
			else help = rawKeyHint(this.cancelKey(), "取消") + "  " + help;
		}
		if (this.editing && !this.input!.getValue().trim()) help = "请输入自定义回答  " + help;
		if (this.editing && this.input!.getValue().length > MAX_QUESTION_ANSWER_LENGTH) help = `回答最多 ${MAX_QUESTION_ANSWER_LENGTH} 字符  ` + help;
		frame.push(truncateToWidth(" " + help.trimEnd(), width));
		this.frame = frame;
		return frame;
	}

	private cancelKey(): string {
		const kb = getKeybindings();
		for (let index = 0; ; index++) {
			const key = kb.getKeyAt("tui.select.cancel", index);
			if (!key) break;
			if (!matchesKey("\x1b", key) && !matchesKey("\x1b[Z", key)) return key;
		}
		return "escape";
	}

	readonly selectionPaging = true;
	readonly guardPasteKeys = true;
	get batchEdits(): boolean { return this.editing; }
	private readonly paste = new PasteBuffer();

	acceptPaste(text: string): void {
		if (this.done && this.editing) {
			this.input!.acceptPaste(text);
			this.painted = -1;
			this.frame = undefined;
		}
	}

	handleInput(data: string): void {
		data = this.paste.key(data, this);
		if (!data) return;
		if (!this.done || isKeyRelease(data)) return;
		const kb = getKeybindings();
		const multi = this.page !== undefined && this.page.count > 1;
		if (multi && (matchesKey(data, "escape") || matchesKey(data, "shift+tab"))) {
			if (isKeyRepeat(data)) return;
			if (this.page!.index > 0) this.submitPage(true);
			else if (matchesKey(data, "escape") && this.cancelKey() === "escape") this.cancel();
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) return this.cancel();
		const down = kb.matches(data, "tui.select.down");
		const up = kb.matches(data, "tui.select.up");
		if ((down || up) && this.choices.length) {
			this.painted = -1;
			this.selected = Math.max(0, Math.min(this.choices.length - 1, this.selected + (down ? 1 : -1)));
			this.revealChoice = true;
			this.frame = undefined;
		} else if (kb.matches(data, "tui.select.confirm") && (this.choices.length || this.page) && !isKeyRepeat(data)) {
			if (this.height !== this.heightForTerminal() || this.columns !== this.terminal.columns) return;
			if (this.painted !== this.selected) {
				this.revealChoice = true;
				this.frame = undefined;
				return;
			}
			if (this.editing && this.height >= 2) return this.submitPage(false);
			const start = this.starts[this.selected];
			if (start === undefined || this.height < 2) return;
			if (start < this.top || start >= this.top + this.contentRows) {
				this.revealChoice = true;
				this.frame = undefined;
			} else if (this.page) this.submitPage(false);
			else { const done = this.done; this.dispose(); done(this.selected); }
		} else {
			const page = Math.max(1, this.contentRows);
			if (kb.matches(data, "tui.select.pageUp")) this.top -= page;
			else if (kb.matches(data, "tui.select.pageDown")) this.top += page;
			else if (up || down) this.top += down ? 1 : -1;
			else if (this.editing) this.input!.handleInput(data);
			else return;
			this.painted = -1;
			this.frame = undefined;
		}
	}

	cancel(): void { const done = this.done; this.dispose(); done?.(); }

	[RELEASE_COMPONENT_RENDER_CACHE](): void { this.dispose(); }

	dispose(): void {
		this.paste.clear();
		this.done = undefined;
		this.page = undefined;
		this.finishPage = undefined;
		this.input = undefined;
		this.heading = this.description = undefined;
		this.body = "";
		this.formatBody = undefined;
		this.choices = [];
		this.lines = [];
		this.starts = [];
		this.frame = undefined;
	}
}
