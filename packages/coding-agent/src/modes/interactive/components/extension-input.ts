import { PasteBuffer } from "@super-pi/tui";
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
	truncateToWidth, visibleWidth, truncatePanelText,
	type TUI,
} from "@super-pi/tui";
import { theme } from "../theme/theme.ts";
import { CountdownTimer } from "./countdown-timer.ts";
import { DialogPages } from "@super-pi/tui";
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
	private readonly pages = new DialogPages();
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
		this.pages.reset(this.baseTitle);
		this.placeholder = sanitizeDialogChoice(placeholder ?? "");
		this.input = new Input();
		if (opts?.timeout && opts.timeout > 0 && opts.tui) {
			this.countdown = new CountdownTimer(opts.timeout, opts.tui, seconds => {
				this.baseTitle = sanitizeDialogText(title) + " (" + seconds + "s)";
				this.invalidate();
			}, () => this.cancel());
		}
	}

	invalidate(): void {
		this.pages.update(this.baseTitle);
		this.input.invalidate();
	}

	render(width: number): string[] {
		if (this.closed) return [];
		const height = menuHeight(this.terminal?.rows ?? 24);
		const frame: string[] = [];
		if (height >= 5) frame.push(panelRule(width));
		const titleRows = Math.max(0, height - frame.length - 1 - Number(height >= 3));
		this.pages.layout(width - 2, titleRows);
		for (let i = this.pages.offset; titleRows && i < this.pages.end; i++) {
			frame.push(truncateToWidth(" " + theme.fg("accent", theme.bold(this.pages.lines[i]!)), width));
		}
		const prompt = this.input.render(width)[0]!;
		if (!this.input.getValue() && this.placeholder) {
			const prefix = prompt.trimEnd();
			const hint = truncatePanelText(this.placeholder, width - visibleWidth(prefix));
			frame.push(prefix + (hint ? theme.fg("dim", hint) : ""));
		} else frame.push(truncateToWidth(prompt, width));
		if (height >= 3) {
			const more = this.pages.overflowing ? "  " + keyHint("tui.select.pageDown", "翻页") : "";
			frame.push(truncateToWidth(" " + keyHint("tui.select.confirm", "提交") + "  " + keyHint("tui.select.cancel", "取消") + more, width));
		}
		return frame;
	}

	readonly selectionPaging = true;
	readonly guardPasteKeys = true;
	readonly batchEdits = true;
	private readonly paste = new PasteBuffer();

	acceptPaste(text: string): void {
		if (!this.closed) this.input.acceptPaste(text);
	}

	handleInput(keyData: string): void {
		keyData = this.paste.key(keyData, this);
		if (!keyData) return;
		if (this.closed || isKeyRelease(keyData)) return;
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			if (isKeyRepeat(keyData)) return;
			const submit = this.onSubmitCallback;
			const value = this.input.getValue();
			this.dispose();
			submit(value);
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.cancel();
		} else if (kb.matches(keyData, "tui.select.pageUp")) {
			this.pages.move(false);
		} else if (kb.matches(keyData, "tui.select.pageDown")) {
			this.pages.move(true);
		} else {
			this.input.handleInput(keyData);
		}
	}

	dispose(): void {
		this.paste.clear();
		this.countdown?.dispose();
		this.countdown = undefined;
		this.onSubmitCallback = ignoreClosedDialog;
		this.onCancelCallback = ignoreClosedDialog;
		this.closed = true;
		this.input.setValue("");
		this.pages.reset();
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
