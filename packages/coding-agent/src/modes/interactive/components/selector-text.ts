import {
  ANSI_CSI_PATTERN,
  ANSI_ESCAPE_PATTERN,
  ANSI_OSC_PATTERN,
  ANSI_STRING_PATTERN,
  CHOICE_INK,
  CONTROL_PATTERN,
  DIALOG_CONTROL_PATTERN,
  WHITESPACE_PATTERN,
} from "./selector-regex.ts";

export const MAX_UI_FIELD = 180;
export const MAX_UI_ERROR = 500;

function escapeDialogControl(character: string): string {
	return "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0");
}
export function sanitizeDialogText(value: string): string {
	return value.replace(DIALOG_CONTROL_PATTERN, escapeDialogControl);
}
// A space, unattached combining mark or default-ignorable code point
// cannot identify a decision. U+2800 is a full cell with no raised dots.
export function hasChoiceText(label: string): boolean {
	return CHOICE_INK.test(label);
}

export function sanitizeDialogChoice(value: string): string {
	return sanitizeDialogText(value).replaceAll("\n", "\\n");
}

export function unknownSessionText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "symbol") return value.description ?? "";
  try { return `${value}`; } catch { return "[无法转换的值]"; }
}

export function sanitizeSessionText(value: unknown, maxLength = MAX_UI_FIELD): string {
  let text = unknownSessionText(value);
  text = text
    .replace(ANSI_OSC_PATTERN, "")
    .replace(ANSI_STRING_PATTERN, "")
    .replace(ANSI_CSI_PATTERN, "")
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_PATTERN, " ")
    .replace(WHITESPACE_PATTERN, " ")
    .trim();
  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1))}…` : text;
}
