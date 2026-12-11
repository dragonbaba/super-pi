import { EMPTY_READONLY_ARRAY } from "./collections.ts";
import type { LspPosition, LspTextEdit, WorkspaceEdit } from "./types.ts";

export function positionAt(text: string, offset: number): LspPosition {
	const boundedOffset = Math.max(0, Math.min(offset, text.length));
	let line = 0;
	let lineStart = 0;

	for (let index = 0; index < boundedOffset; index += 1) {
		if (text[index] === "\n") {
			line += 1;
			lineStart = index + 1;
		}
	}

	return { line, character: boundedOffset - lineStart };
}

function offsetAt(text: string, position: LspPosition) {
	let line = 0;
	let lineStart = 0;

	for (let index = 0; index < text.length && line < position.line; index += 1) {
		if (text[index] === "\n") {
			line += 1;
			lineStart = index + 1;
		}
	}

	if (line < position.line) return text.length;

	let lineEnd = text.indexOf("\n", lineStart);
	if (lineEnd < 0) lineEnd = text.length;
	return Math.min(lineStart + position.character, lineEnd);
}

export function applyTextEdits(text: string, edits: LspTextEdit[]) {
	let output = text;
	const sortedEdits = positionTextEdits(text, edits).sort((left, right) => {
		if (left.start !== right.start) return right.start - left.start;
		if (left.end !== right.end) return right.end - left.end;
		return right.index - left.index;
	});

	for (const { edit, start, end } of sortedEdits) {
		output = `${output.slice(0, start)}${edit.newText}${output.slice(end)}`;
	}

	return output;
}

export function hasOverlappingTextEdits(text: string, edits: LspTextEdit[]) {
	const positionedEdits = positionTextEdits(text, edits);
	for (let leftIndex = 0; leftIndex < positionedEdits.length; leftIndex += 1) {
		for (let rightIndex = leftIndex + 1; rightIndex < positionedEdits.length; rightIndex += 1) {
			if (textEditRangesConflict(positionedEdits[leftIndex], positionedEdits[rightIndex])) {
				return true;
			}
		}
	}
	return false;
}

function positionTextEdits(text: string, edits: LspTextEdit[]) {
	return edits.map((edit, index) => ({
		edit,
		index,
		start: offsetAt(text, edit.range.start),
		end: offsetAt(text, edit.range.end),
	}));
}

function textEditRangesConflict(
	left: { start: number; end: number },
	right: { start: number; end: number },
) {
	if (left.start === left.end && right.start === right.end) return false;

	if (left.start === left.end || right.start === right.end) {
		const insert = left.start === left.end ? left : right;
		const replacement = left.start === left.end ? right : left;
		return replacement.start < insert.start && insert.start < replacement.end;
	}

	return Math.max(left.start, right.start) < Math.min(left.end, right.end);
}

const WINDOWS_FILE_DRIVE = /^file:\/\/\/([A-Za-z])(?::|%3[Aa])(?=\/)/;

function matchesEditTarget(candidate: string | undefined, uri: string): boolean {
	if (candidate === uri) return true;
	if (process.platform !== "win32" || !candidate) return false;
	const targetDrive = WINDOWS_FILE_DRIVE.exec(uri);
	const candidateDrive = WINDOWS_FILE_DRIVE.exec(candidate);
	// Windows directories can be case-sensitive. Only fold the drive letter.
	return !!targetDrive && !!candidateDrive
		&& targetDrive[1].toUpperCase() === candidateDrive[1].toUpperCase()
		&& uri.slice(targetDrive[0].length) === candidate.slice(candidateDrive[0].length);
}

export function collectWorkspaceEdits(edit: WorkspaceEdit | undefined, uri: string): readonly LspTextEdit[] {
	if (!edit) return EMPTY_READONLY_ARRAY;
	if (edit.documentChanges) {
		const matchingEdits: LspTextEdit[] = [];
		for (const change of edit.documentChanges) {
			if (matchesEditTarget(change.textDocument?.uri, uri) && change.edits) matchingEdits.push(...change.edits);
		}
		return matchingEdits.length > 0 ? matchingEdits : EMPTY_READONLY_ARRAY;
	}

	const changes = edit.changes;
	if (changes?.[uri]) return changes[uri];
	if (changes && process.platform === "win32") {
		for (const candidate of Object.keys(changes)) {
			if (matchesEditTarget(candidate, uri)) return changes[candidate];
		}
	}
	return EMPTY_READONLY_ARRAY;
}
