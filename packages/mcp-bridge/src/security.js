import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  ANSI_CSI_PATTERN,
  ANSI_ESCAPE_PATTERN,
  ANSI_OSC_PATTERN,
  ANSI_STRING_PATTERN,
  CONTROL_PATTERN,
  EDGE_UNDERSCORE_PATTERN,
  TRAILING_REPLACEMENT_CHARACTER_PATTERN,
  UNSAFE_TOOL_NAME_PATTERN,
} from "./regex.js";

export const MAX_CONFIG_BYTES = 256 * 1024;
const requireHost = createRequire(import.meta.url);
export const MAX_SERVERS = 16;
export const MAX_SCHEMA_BYTES = 16 * 1024;
export const MAX_TOOL_CATALOG_BYTES = 2 * 1024 * 1024;
export const MAX_ACTIVATED_SCHEMA_BYTES = 48 * 1024;
export const MAX_TEXT_BYTES = 50 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CONTENT_ITEMS = 256;
export const MAX_TRANSPORT_RESPONSE_BYTES = 10 * 1024 * 1024;
export const MAX_SSE_EVENT_BYTES = 4 * 1024 * 1024;

/** Diagnostics created by local catalog validation, never remote protocol text. */
export class McpCatalogError extends Error {}

export function sanitizeText(value, maxLength = 1000) {
  let text = value === null || value === undefined
    ? ""
    : typeof value === "string"
      ? value
      : typeof value === "symbol"
        ? value.description ?? ""
        : `${value}`;
  text = text
    .replace(ANSI_OSC_PATTERN, "")
    .replace(ANSI_STRING_PATTERN, "")
    .replace(ANSI_CSI_PATTERN, "")
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(CONTROL_PATTERN, "");
  if (text.length > maxLength) {
    let end = Math.max(0, maxLength - 1);
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    text = text.slice(0, end) + "…";
  }
  return text;
}

export function truncateUtf8(value, maxBytes = MAX_TEXT_BYTES) {
  const clean = sanitizeText(value, Number.MAX_SAFE_INTEGER);
  const bytes = Buffer.byteLength(clean, "utf8");
  if (bytes <= maxBytes) return clean;
  const notice = `\n\n[MCP output truncated: ${bytes} bytes total]`;
  const available = maxBytes - Buffer.byteLength(notice);
  if (available < 0) return "";
  let low = 0;
  let high = Math.min(clean.length, available);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(clean.substring(0, mid), "utf8") <= available) low = mid;
    else high = mid - 1;
  }
  if (low > 0 && clean.charCodeAt(low - 1) >= 0xd800 && clean.charCodeAt(low - 1) <= 0xdbff) low--;
  return clean.substring(0, low) + notice;
}

export function boundedJson(value, maxBytes = MAX_TEXT_BYTES) {
  // Kept lazy so the extension's compatibility gate can run on older hosts.
  const { serializeMcpStructured } = requireHost("@super-pi/coding-agent/internal/tool-result-source");
  return truncateUtf8(serializeMcpStructured(value), maxBytes);
}

export function validateJsonShape(value, maxBytes = MAX_SCHEMA_BYTES, maxDepth = 32) {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) throw new McpCatalogError("MCP tool schema exceeds the size limit");
  const stack = [{ value, depth: 0 }];
  const seen = new Set();
  while (stack.length) {
    const item = stack.pop();
    if (item.depth > maxDepth) throw new McpCatalogError("MCP tool schema exceeds the depth limit");
    if (!item.value || typeof item.value !== "object") continue;
    if (seen.has(item.value)) throw new McpCatalogError("MCP tool schema contains a cycle");
    seen.add(item.value);
    for (const child of Object.values(item.value)) stack.push({ value: child, depth: item.depth + 1 });
  }
  return JSON.parse(serialized);
}

/** Canonicalize an already validated JSON graph while preserving array order. */
export function canonicalJsonShape(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalJsonShape);
  const result = Object.create(null);
  for (const key of Object.keys(value).sort()) result[key] = canonicalJsonShape(value[key]);
  return result;
}

function slug(value, maxLength) {
  const text = typeof value === "string" ? value : `${value}`;
  return text.toLowerCase().replace(UNSAFE_TOOL_NAME_PATTERN, "_").replace(EDGE_UNDERSCORE_PATTERN, "").slice(0, maxLength) || "tool";
}

/** The name prefix every tool of this server shares; truncation below never reaches it. */
export function piToolServerPrefix(serverId) {
  return `mcp__${slug(serverId, 20)}__`;
}

export function piToolName(serverId, remoteName) {
  const full = slug(remoteName, Infinity);
  const base = `${piToolServerPrefix(serverId)}${full.slice(0, 32)}`;
  // A shortened name carries a hash: servers ship tools that differ only past
  // the cut (`..._libraries` and `..._libraries_for_cli`).
  if (full.length <= 32 && base.length <= 58) return base;
  const hash = createHash("sha256").update(`${serverId}\0${remoteName}`).digest("hex").slice(0, 8);
  return `${base.slice(0, 49)}_${hash}`;
}
