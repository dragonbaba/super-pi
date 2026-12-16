const UNDO_STACK_LIMIT = 1_000;
const UNDO_BUDGET_BYTES = 16 * 1024 * 1024;
// Accounting estimates, not VM object sizes. Include the state, cursor,
// array and paste registry even when a snapshot contains no text.
const SNAPSHOT_OVERHEAD_BYTES = 256;
const STRING_SLOT_BYTES = 32;
const PASTE_SLOT_BYTES = 64;

export function undoTextBytes(text: string): number {
	return STRING_SLOT_BYTES + 2 * text.length;
}

export function editorUndoBytes(lines: readonly string[], pastes: ReadonlyMap<number, string>): number {
	let bytes = 0;
	for (let i = 0; i < lines.length; i++) bytes += undoTextBytes(lines[i]!);
	if (pastes.size) {
		for (const text of pastes.values()) bytes += PASTE_SLOT_BYTES + undoTextBytes(text);
	}
	return bytes;
}

/** A private history per field. The latest edit remains undoable even if
 * its detached snapshot alone exceeds the budget. No older step then survives.
 */
export class UndoStack<S> {
	private readonly stack: (S | undefined)[] = [];
	private readonly costs: number[] = [];
	private first = 0;
	private count = 0;
	private bytes = 0;

	push(state: S, payloadBytes: number): void {
		// Clone before eviction so a failed snapshot leaves history intact.
		const snapshot = structuredClone(state);
		const cost = SNAPSHOT_OVERHEAD_BYTES + payloadBytes;
		while (this.count && (this.count === UNDO_STACK_LIMIT || this.bytes + cost > UNDO_BUDGET_BYTES)) {
			this.stack[this.first] = undefined;
			this.bytes -= this.costs[this.first]!;
			this.first = (this.first + 1) % UNDO_STACK_LIMIT;
			this.count--;
		}
		const index = (this.first + this.count) % UNDO_STACK_LIMIT;
		this.stack[index] = snapshot;
		this.costs[index] = cost;
		this.bytes += cost;
		this.count++;
	}

	pop(): S | undefined {
		if (!this.count) return undefined;
		this.count--;
		const index = (this.first + this.count) % UNDO_STACK_LIMIT;
		const snapshot = this.stack[index];
		this.stack[index] = undefined;
		this.bytes -= this.costs[index]!;
		return snapshot;
	}

	clear(): void {
		this.stack.length = 0;
		this.costs.length = 0;
		this.first = this.count = this.bytes = 0;
	}

	get length(): number {
		return this.count;
	}
}
