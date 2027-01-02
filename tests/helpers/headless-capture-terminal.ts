import assert from "node:assert/strict";
import { createRequire } from "node:module";
import type { Terminal } from "../../packages/tui/src/terminal.ts";

const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require("@xterm/headless") as {
	Terminal: new (options: Record<string, unknown>) => {
		write(data: string, callback?: () => void): void;
		dispose(): void;
		buffer: { active: { length: number; viewportY: number; getLine(index: number): { translateToString(trimRight: boolean): string } | undefined } };
	};
};

export class HeadlessCaptureTerminal implements Terminal {
	columns: number;
	rows: number;
	readonly kittyProtocolActive = false;
	lastFrame = "";
	framesReceived = 0;
	private readonly onWriteComplete = () => { this.pendingWrites--; };
	private readonly emulator: InstanceType<typeof HeadlessTerminal>;
	private pendingWrites = 0;
	private frameWriteCompletion: ((generation: number, error?: Error) => void) | undefined;

	constructor(columns: number, rows: number) {
		this.columns = columns;
		this.rows = rows;
		this.emulator = new HeadlessTerminal({ columns, cols: columns, rows, scrollback: 10_000, allowProposedApi: true });
	}

	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.pendingWrites++;
		this.emulator.write(data, this.onWriteComplete);
	}
	setFrameWriteCompletionListener(listener: ((generation: number, error?: Error) => void) | undefined): void {
		this.frameWriteCompletion = listener;
	}
	writeFrame(data: string, generation: number): void {
		this.framesReceived++;
		this.lastFrame = data;
		this.write(data);
		this.frameWriteCompletion?.(generation);
	}
	cancelFrameWrite(): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}

	async flush(): Promise<void> {
		for (let attempt = 0; attempt < 1_000 && this.pendingWrites > 0; attempt++) {
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
		}
		assert.equal(this.pendingWrites, 0, "headless terminal writes must drain");
	}

	logicalLines(): string[] {
		return this.readLines(0, this.emulator.buffer.active.length);
	}

	viewportLines(): string[] {
		const start = this.emulator.buffer.active.viewportY;
		return this.readLines(start, start + this.rows);
	}

	private readLines(start: number, end: number): string[] {
		const result: string[] = [];
		const buffer = this.emulator.buffer.active;
		for (let index = start; index < end; index++) result.push(buffer.getLine(index)?.translateToString(true) ?? "");
		while (result.length > 0 && result.at(-1) === "") result.pop();
		return result;
	}

	dispose(): void {
		this.emulator.dispose();
	}
}
