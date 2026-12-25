import { createHash, randomUUID } from "node:crypto";
import { piToolName, piToolServerPrefix } from "./security.js";

const PAGE_SIZE = 32;
const WHITESPACE = /\s/u;
const DESKTOP_LAUNCHER = /(?:^|[\\/])windows-desktop\.ps1$/i;
const WINDOWS_DRIVER = /(?:^|[\\/])Sbroenne\.WindowsMcp\.exe$/i;
const UIA_TASK = /^(?:uia|ui automation|windows uia|桌面操作|窗口|控件|点击控件|填写表单|批量输入)$/iu;
const UIA_TOOLS = ["window_management", "ui_snapshot", "ui_batch"];
const UIA_HINT = 'Verify the window with window_management find. Use ui_snapshot with mode "auto" once, then reuse observed IDs in ui_batch on that window (steps as a JSON string, stopOnError true). Prefer value input and targeted reads. Split before a click that depends on readback. Refresh stale IDs and check partial results before retrying.';

export function isWindowsDesktop(config) {
  if (config.transport !== "stdio") return false;
  if (WINDOWS_DRIVER.test(config.command)) return true;
  for (const arg of config.args ?? []) if (DESKTOP_LAUNCHER.test(arg)) return true;
  return false;
}

export function windowsUiaTools(state, term, eligible) {
  if (!state?.catalogReady || state.serverInfo?.name !== "sbroenne.windows-mcp") return;
  if (!UIA_TASK.test(term) && term.toLowerCase() !== state.config.id.toLowerCase()) return;
  const names = [];
  for (const raw of UIA_TOOLS) {
    if (!state.tools.has(raw)) return;
    const name = piToolName(state.config.id, raw);
    if (!eligible || eligible.has(name)) names.push(name);
  }
  return { names, hint: names.length === UIA_TOOLS.length ? UIA_HINT : undefined };
}

export function discoveryScope(runtime, query, server, nameKind, exact) {
  if (server !== undefined || nameKind === "raw") return { server, term: query };
  const qualified = query.startsWith("mcp__");
  const split = qualified ? -1 : query.search(WHITESPACE);
  const single = !qualified && split < 0;
  if (single && (exact || nameKind)) return { term: query };
  const word = qualified ? "" : (single ? query : query.slice(0, split)).toLowerCase();
  const owners = [];
  for (const { config, catalogReady, tools } of runtime.states.values()) {
    if (!config.enabled) continue;
    // Leave a known raw name unscoped for exactTools to check visibility and ambiguity.
    if (single && catalogReady && tools.has(query)) return { term: query };
    if (qualified ? !query.startsWith(piToolServerPrefix(config.id)) : word !== config.id.toLowerCase()) continue;
    if (!single || isWindowsDesktop(config)) owners.push(config.id);
  }
  if (owners.length > 1) return { ambiguous: owners };
  const term = split < 0 || !owners.length ? query : query.slice(split).trimStart();
  return { server: owners[0], term, qualified };
}

export function visibleServers(runtime, eligible, ids = runtime.states.keys()) {
  const servers = [];
  for (const id of ids) {
    const state = runtime.states.get(id);
    if (!state?.config.enabled) continue;
    if (eligible && state.catalogReady) {
      let visible = false;
      for (const raw of state.tools.keys()) {
        if (eligible.has(piToolName(id, raw))) { visible = true; break; }
      }
      if (!visible) continue;
    } else if (eligible && !eligible.has("mcp_search_tools")) continue;
    servers.push(id);
  }
  return servers;
}

export function directoryResult(status, text, fields = {}) {
  return { content: [{ type: "text", text }], details: { status, ...fields } };
}

export function listNames(state, eligible, offset, revision, generation) {
  if (!state.catalogReady) return directoryResult("not_ready", "The selected MCP catalog is unavailable. Check /mcp-status.", { names: [] });
  const id = state.config.id;
  const names = [];
  // A cursor belongs to the exact catalog, session boundary and visible order.
  state.directoryId ??= randomUUID();
  const hash = createHash("sha256").update(state.directoryId).update(String(generation));
  let count = 0;
  for (const raw of state.tools.keys()) {
    const name = piToolName(id, raw);
    if (eligible && !eligible.has(name)) continue;
    hash.update("\0").update(name);
    if (count >= offset && names.length < PAGE_SIZE) names.push(name);
    count++;
  }
  const current = hash.digest("hex");
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > count || ((offset > 0 || revision !== undefined) && revision !== current)) {
    return directoryResult("stale_page", "Restart the names directory at offset 0 without a revision.", { names: [] });
  }
  const nextOffset = offset + names.length < count ? offset + names.length : null;
  const next = nextOffset === null ? "" : `\nNext page: offset ${nextOffset}, revision ${current}`;
  return directoryResult("names", `MCP tools for ${id} (${count} visible):\n${names.join("\n")}${next}`, { server: id, names, total: count, nextOffset, revision: current });
}

export function exactTools(runtime, term, server, eligible, nameKind) {
  const names = [];
  const owners = [];
  const config = nameKind === "raw" ? undefined : runtime.toolConfig(term);
  let known = config !== undefined && (server === undefined || server === config.id);
  if (known && (!eligible || eligible.has(term))) {
    names.push(term);
    owners.push(config.id);
  }
  if (nameKind === "qualified") return { names, owners, known };
  for (const state of runtime.states.values()) {
    const id = state.config.id;
    if (!state.catalogReady || !state.config.enabled || (server !== undefined && server !== id)) continue;
    if (!state.tools.has(term)) continue;
    const name = piToolName(id, term);
    known = true;
    if (eligible && !eligible.has(name)) continue;
    names.push(name);
    owners.push(id);
  }
  return { names, owners, known };
}
