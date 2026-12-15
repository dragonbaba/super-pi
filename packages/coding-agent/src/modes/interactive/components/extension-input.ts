/**
 * Simple text input component for extensions.
 */

import {
	Container,
	type Focusable,
	getKeybindings,
	Input,
	RELEASE_COMPONENT_RENDER_CACHE,
	isKeyRelease,
	isKeyRepeat,
	wrapTextWithAnsi,
	truncateToWidth,
	type TUI,
} from "@super-pi/tui";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { menuHeight, panelRule } from "./menu-panel.ts";
import { sanitizeDialogText, sanitizeDialogChoice } from "./selector-text.ts";
import { keyHint } from "./keybinding-hints.ts";

export interface ExtensionInputOptions {
	tui?: TUI;
	timeout?: number;
}

export class ExtensionInputComponent extends Container implements Focusable {
	private input: Input;
	private onSubmitCallback: (value: string) => void;
	private onCancelCallback: () => void;
	private terminal?: TUI["terminal"];
	private lines: string[] = [];
	private offset = 0;
	private width = -1;
	private titleRows = 1;
	private placeholder: string;
	private closed = false;
	private baseTitle: string;
	private countdown: CountdownTimer | undefined;

	// Focusable implementation - propagate to input for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		title: string,
		placeholder: string | undefined,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		opts?: ExtensionInputOptions,
	) {
		super();

		this.onSubmitCallback = onSubmit;
		this.onCancelCallback = onCancel;
		this.terminal = opts?.tui?.terminal;
		this.baseTitle = sanitizeDialogText(title);
		this.placeholder = sanitizeDialogChoice(placeholder ?? "");
		this.input = new Input();
		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(opts.timeout, opts.tui, seconds => {
				this.baseTitle = sanitizeDialogText(title) + " (" + seconds + "s)";
				this.invalidate();
			}, () => this.onCancelCallback());
		}
	}

	invalidate(): void {
		this.width = -1;
		this.input.invalidate();
	}

	render(width: number): string[] {
		if (this.closed) return [];
		const height = menuHeight(this.terminal?.rows ?? 24);
		const frame: string[] = [];
		if (height >= 5) frame.push(panelRule(width));
		if (width !== this.width) {
			this.width = width;
			this.lines = wrapTextWithAnsi(this.baseTitle, Math.max(1, width - 2));
		}
		this.titleRows = Math.max(0, height - frame.length - 1 - Number(height >= 3));
		this.offset = Math.min(this.offset, Math.max(0, this.lines.length - this.titleRows));
		const end = Math.min(this.lines.length, this.offset + this.titleRows);
		for (let i = this.offset; i < end; i++) frame.push(truncateToWidth(" " + theme.fg("accent", theme.bold(this.lines[i]!)), width));
		const prompt = this.input.render(width)[0]!;
		const hint = this.input.getValue() || !this.placeholder ? "" : theme.fg("dim", this.placeholder);
		frame.push(hint ? truncateToWidth(prompt.trimEnd() + hint, width) : truncateToWidth(prompt, width));
		if (height >= 3) {
			const more = this.lines.length > this.titleRows ? "  " + keyHint("tui.select.pageDown", "翻页") : "";
			frame.push(truncateToWidth(" " + keyHint("tui.select.confirm", "提交") + "  " + keyHint("tui.select.cancel", "取消") + more, width));
		}
		return frame;
	}

	handleInput(keyData: string): void {
		if (this.closed || isKeyRelease(keyData)) return;
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			if (!isKeyRepeat(keyData)) this.onSubmitCallback(this.input.getValue());
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancelCallback();
		} else if (kb.matches(keyData, "tui.select.pageUp")) {
			this.offset = Math.max(0, this.offset - this.titleRows);
		} else if (kb.matches(keyData, "tui.select.pageDown")) {
			this.offset = Math.min(this.lines.length, this.offset + this.titleRows);
		} else {
			this.input.handleInput(keyData);
		}
	}

	dispose(): void {
		this.countdown?.dispose();
		this.countdown = undefined;
		this.onSubmitCallback = ignoreClosedDialog;
		this.onCancelCallback = ignoreClosedDialog;
		this.closed = true;
		this.input.setValue("");
		this.lines = [];
		this.terminal = undefined;
		this.placeholder = "";
		this.baseTitle = "";
	}

	cancel(): void {
		const cancel = this.onCancelCallback;
		this.dispose();
		cancel();
	}

	[RELEASE_COMPONENT_RENDER_CACHE](): void {
		this.dispose();
	}
}

function ignoreClosedDialog(): void {}
