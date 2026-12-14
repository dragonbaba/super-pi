import type { ExtensionAPI, InputEvent, ToolCallEvent, ToolExecutionEndEvent, ToolCatalogSnapshot } from "@super-pi/coding-agent";
import { Type } from "typebox";

function readToolCatalog(pi: ExtensionAPI): ToolCatalogSnapshot {
  return pi.getToolCatalog?.() ?? { tools: pi.getAllTools(), activeTools: pi.getActiveTools() };
}

const CORE_TOOL_NAMES = [
  "codemode",
  "read",
  "grep",
  "ast_search",
  "find",
  "ls",
  "bash",
  "powershell",
  "edit",
  "write",
  "copy",
  "delete",
  "move",
  "file_batch",
  "file_result",
  "lsp_diagnostics",
  "lsp_fix",
  "lsp_navigate",
  "tool_search",
] as const;

const PLAN_MODE_TOOL_NAMES = ["plan_mode_question", "plan_mode_complete"] as const;

/** Explicit state takes precedence; only hosts without the field use the legacy name heuristic. */
function planOwnsToolSelection(catalog: ToolCatalogSnapshot, active: ReadonlySet<string>): boolean {
  if (catalog.selectionMode !== undefined) return catalog.selectionMode === "plan";
  for (let index = 0; index < PLAN_MODE_TOOL_NAMES.length; index++) {
    if (!active.has(PLAN_MODE_TOOL_NAMES[index])) return false;
  }
  return true;
}

const PRESERVABLE_POLICY_TOOL_NAMES = ["goal_complete", "goal_blocked", "inspect_image"] as const;
const POLICY_OWNED_TOOL_NAMES = new Set<string>([
  ...PLAN_MODE_TOOL_NAMES,
  ...PRESERVABLE_POLICY_TOOL_NAMES,
]);

const CATEGORY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  browser: ["browser", "web", "chrome", "page", "screenshot", "浏览器", "网页", "截图"],
  web_search: ["web_search", "web search", "public web search", "网页搜索", "网络搜索"],
  browser_debug: ["browser_debug", "devtools", "cdp", "chrome devtools", "local preview", "localhost", "browser debugging", "浏览器调试", "本地预览", "本地页面预览", "前端调试"],
  delegation: ["delegation", "delegate", "subagent", "agent", "parallel", "委派", "子代理", "并行"],
  memory: ["memory", "recall", "session", "history", "remember", "记忆", "回忆", "会话"],
  skills: ["skill", "skills", "procedure", "workflow", "技能", "流程"],
  mcp: ["mcp", "remote", "integration", "external tool", "远程工具", "外部工具", "集成"],
  navigation: ["navigation", "lsp", "diagnostic", "symbol", "reference", "导航", "诊断", "符号", "引用"],
};

const CATEGORY_ENTRIES = Object.entries(CATEGORY_ALIASES);
const CATEGORY_PREFIX_BOUNDARY = /[\s:]/u;
const HAN = /\p{Script=Han}/u;
const LOOKUP_VERBS = new Set(["搜索", "搜", "检索", "查询", "查找", "查", "寻找", "翻查"]);
const MEMORY_TERMS = new Set(["记忆", "会话", "对话", "聊天", "回忆"]);
const WEB_TERMS = new Set(["网页", "网络", "互联网", "公网"]);
const SCOPE_SUFFIX = /^(?:$|[\s:：，、。！？]|里|中|上|内)/u;
const MEMORY_SUFFIX = /^(?:记录|历史)/u;
const WEB_SUFFIX = /^(?:资料|信息|内容)/u;
const OFFLINE_DIRECTIVE = /(?:不(?:要|许|得|可|允许)|别|勿|禁止|严禁|避免)\s*$/u;
const OFFLINE_STATE = /(?:不(?:用|必|能|需要)?|无需|无须|无法|未)\s*$/u;
const REQUEST_BOUNDARY = /(?:[，、,。；;]|请)\s*$/u;
const ONLINE_DIRECTIVE = /(?:^|[，、,。；;]|请|先|再|帮忙|帮我|并)\s*$/u;
const ONLINE_PREFIX = /(?:\s|需要|允许|可以)\s*$/u;
const SERVER_QUERY = /^(\S+)\s+\S/u;
const CATEGORY_SEARCH_TEXT: Readonly<Record<string, string>> = {
  ...Object.fromEntries(CATEGORY_ENTRIES.map(([category, aliases]) => [category, aliases.join(" ")])),
  media: "media audio recording video 音频 录音 录屏 视频 音轨",
};
const MEDIA_FORMATS = new Set(["wav", "wave", "mp3", "m4a", "aac", "flac", "ogg", "opus", "mp4", "m4v", "mkv", "webm", "mov", "avi"]);
const MEDIA_SUFFIX = /\.([a-z0-9]+)["']?$/u;
const PATH_START = /(?:^|\s)(?:["']|[a-z]:[\\/]|\.{0,2}[\\/])/u;
const ENGLISH_WORD = /[a-z0-9]/u;

// A format like avi is a whole token in avi_export, but not in lsp_navigate.
function matchesFormat(text: string, term: string): boolean {
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1)) {
    if (!ENGLISH_WORD.test(text.charAt(at - 1)) && !ENGLISH_WORD.test(text.charAt(at + term.length))) return true;
  }
  return false;
}
const TOKEN_SPLIT = /[^\p{L}\p{N}\p{M}]+/u;
const EMPTY_TERMS: readonly string[] = Object.freeze([]);
const CJK_TERM = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const WORD_SEGMENTER = new Intl.Segmenter("und", { granularity: "word" });
const BROWSER_DEBUG_QUERY = /\b(?:browser_debug|cdp|devtools|localhost)\b|chrome_devtools_|\blocal (?:html|page|preview)\b|\b(?:browser|frontend|dom) debug(?:ging)?\b|\b(?:dom|javascript) inspection\b|\binspect (?:dom|javascript)\b|\bui validation\b|\bvalidate ui\b|本地(?:网页|页面|预览)|(?:浏览器|前端|网页|页面)调试|(?:dom|javascript)\s*检查|(?:ui|界面)\s*验证/iu;
const BROWSER_APPROVAL_PAUSE = Object.freeze({ block: true,
  reason: "[BROWSER_APPROVAL_PAUSED] Browser Harness reported incomplete Chrome approval. Stop this automatic browser workflow and wait for user direction; do not retry Browser Harness or switch to another browser/profile to bypass it. DevTools is available for separately directed local preview and debugging, but does not prove approval of the original connection.",
});

/** Primitive pause/session identity; stable hooks inspect failures, never progress. */
class BrowserRoutingGuard {
  awaitingUser = false;
  sessionId: string | undefined;
  approvalGeneration = 0;
  readonly reset = (): void => { this.awaitingUser = false; this.approvalGeneration++; };
  readonly dispose = (): void => { this.reset(); this.sessionId = undefined; };
  readonly observeSelection = (data: unknown): void => {
    if (this.sessionId === undefined || data === null || typeof data !== "object"
      || !("sessionId" in data) || data.sessionId !== this.sessionId
      || !("phase" in data) || !("approvalGeneration" in data)) return;
    if (data.phase === "begin") data.approvalGeneration = this.approvalGeneration;
    else if (data.phase === "commit" && data.approvalGeneration === this.approvalGeneration) this.awaitingUser = false;
  };
  readonly observeInput = (event: InputEvent): void => {
    // A fresh user-directed task may choose CDP; this does not grant Chrome permission.
    if (event.source !== "extension") this.reset();
  };
  readonly observeResult = (event: ToolExecutionEndEvent): void => {
    if (event.toolName !== "browser_exec" || !event.isError) return;
    const content = event.result?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      if (block.text.startsWith("[BROWSER_EXEC_PERMISSION_REQUIRED]")
        || block.text.startsWith("[BROWSER_EXEC_ABORTED] [BROWSER_APPROVAL_PENDING]")
        || block.text.startsWith("[BROWSER_EXEC_TIMEOUT] [BROWSER_APPROVAL_PENDING]")
        || block.text.startsWith("[BROWSER_EXEC_TIMEOUT] Browser deadline exceeded. An earlier Chrome approval prompt")) {
        this.awaitingUser = true;
        this.approvalGeneration++;
        return;
      }
    }
  };
  readonly checkCall = (event: ToolCallEvent) => {
    if (this.awaitingUser && (event.toolName === "browser_exec" || event.toolName.startsWith("chrome_devtools_"))) return BROWSER_APPROVAL_PAUSE;
    return undefined;
  };
}

function categoryFor(name: string): string {
  if (name === "browser_exec") return "browser";
  if (name === "web_search") return "web_search";
  if (name.startsWith("chrome_devtools_")) return "browser_debug";
  if (name === "subagent" || name === "subagent_tasks") return "delegation";
  if (name === "memory" || name === "memory_search" || name === "session_search") return "memory";
  if (name === "skill_manage") return "skills";
  if (name === "read_media") return "media";
  if (name === "mcp_search_tools") return "mcp";
  if (name.startsWith("lsp_")) return "navigation";
  return "other";
}

function isAvailableWebSearch(tool: ToolCatalogSnapshot["tools"][number]): boolean {
  return tool.name === "web_search" && tool.available !== false;
}

// ICU can split even 互联网 into three single characters. Restore compound boundaries
// before both scope selection and scoring so unrelated topics cannot match on 联 or 网.
function searchWord(text: string, word: Intl.SegmentData): string {
  // Preserve 浏览器 in offline lookups too. An isolated 器 also matches 传感器.
  if (text.startsWith("浏览器", word.index)) return "浏览器";
  if (text.startsWith("联网", word.index + 1)) {
    const compound = text.slice(word.index, word.index + 3);
    // ICU also joins the conjunction in 并联网搜索 as 并联 + 网.
    if (compound === "互联网" || compound === "物联网" || compound === "车联网" || compound === "并联网") return compound;
  }
  return text.startsWith("联网", word.index) ? "联网" : word.segment;
}

function normalizedTerms(query: string): string[] {
  // Drive letters and arbitrary filename components are not capability keywords.
  const suffix = MEDIA_SUFFIX.exec(query)?.[1];
  if (suffix && MEDIA_FORMATS.has(suffix)) {
    const start = query.search(PATH_START);
    const prefix = query.slice(0, start < 0 ? Math.max(0, query.lastIndexOf(" ")) : start);
    query = prefix ? prefix + " " + suffix : suffix;
  }
  if (query === "read_media") return [query];
  const terms = new Set<string>();
  for (const part of query.split(TOKEN_SPLIT)) {
    if (!part) continue;
    if (CJK_TERM.test(part)) {
      let end = 0;
      for (const word of WORD_SEGMENTER.segment(part)) {
        if (!word.isWordLike || word.index < end) continue;
        const term = searchWord(part, word);
        terms.add(term);
        end = word.index + term.length;
      }
    } else terms.add(part);
  }
  return Array.from(terms);
}

function requestedCategory(query: string): string | undefined {
  let longest = 0;
  let requested: string | undefined;
  for (const [category, aliases] of CATEGORY_ENTRIES) {
    for (let index = 0; index < aliases.length; index++) {
      const alias = aliases[index]!;
      if (query === alias) return category;
      if (alias.length > longest && query.startsWith(alias) && CATEGORY_PREFIX_BOUNDARY.test(query.charAt(alias.length))) {
        longest = alias.length; requested = category;
      }
    }
  }
  return requested;
}

function startsWithLookup(text: string): boolean {
  for (const verb of LOOKUP_VERBS) if (text.startsWith(verb)) return true;
  return false;
}

// Keep every occurrence for intent. Only scoring uses a deduplicated set of terms.
// An offline lookup still ranks capabilities but cannot fall back to web search.
function lookupScope(query: string): "memory" | "web_search" | "offline" | null | undefined {
  if (!HAN.test(query)) return undefined;
  let lookup = false;
  let offline = false;
  let offlineTopic = false;
  let scope: "memory" | "web_search" | undefined;
  let end = 0;
  for (const word of WORD_SEGMENTER.segment(query)) {
    if (!word.isWordLike || word.index < end) continue;
    const term = searchWord(query, word);
    end = word.index + term.length;
    if (LOOKUP_VERBS.has(term)) lookup = true;
    else if (term === "联网" || term === "并联网") {
      const before = query.slice(0, end - "联网".length);
      const after = query.slice(end).trimStart();
      // A prohibition applies to the search even if a previous clause named the web.
      const state = OFFLINE_STATE.exec(before);
      if (OFFLINE_DIRECTIVE.test(before)) offline = true;
      else if (state) {
        if (SCOPE_SUFFIX.test(after) || startsWithLookup(after) || REQUEST_BOUNDARY.test(before.slice(0, state.index))) offline = true;
        else offlineTopic = true;
      } else if (!scope && (ONLINE_DIRECTIVE.test(before) || startsWithLookup(after)
        || (ONLINE_PREFIX.test(before) && (!lookup || SCOPE_SUFFIX.test(after))))) {
        // 请联网 can span modifiers even after an earlier lookup in another clause.
        scope = "web_search";
      }
    } else if (!scope && (MEMORY_TERMS.has(term) || (!offlineTopic && WEB_TERMS.has(term)))) {
      // After 无需联网, a noun like 网页资料 cannot infer a web request across
      // intervening modifiers. Explicit 联网 directives above still take precedence.
      // Segmentation alone does not make the noun a scope (e.g. 聊天 in 聊天机器人).
      const suffix = query.slice(end);
      const memory = MEMORY_TERMS.has(term);
      if (SCOPE_SUFFIX.test(suffix) || (memory ? MEMORY_SUFFIX : WEB_SUFFIX).test(suffix) || startsWithLookup(suffix)) {
        scope = memory ? "memory" : "web_search";
      }
    }
    if (scope === "memory" && lookup) return scope;
  }
  if (offline || (offlineTopic && !scope)) return "offline";
  return lookup ? scope ?? null : undefined;
}

function hasServerScope(query: string, catalog: ToolCatalogSnapshot, plan: boolean, active: ReadonlySet<string>): boolean {
  const first = SERVER_QUERY.exec(query)?.[1];
  if (!first) return false;
  for (const tool of catalog.tools) {
    if (tool.mcpServer && tool.available !== false && (!plan || active.has(tool.name))
      && tool.mcpServer.toLowerCase() === first) return true;
  }
  return false;
}

interface ToolCandidate {
  name: string;
  category: string;
  score: number;
}
interface ToolSearchDetails {
  query: string;
  matches: ToolCandidate[];
  added: string[];
  rejected: string[];
  alreadyActive?: string[];
  blocked?: "browser_approval";
}

const DISCOVERED_TOOL_GUIDANCE = "Read the current full instructions and schema with describeTools([name]); callTool(name, args) uses the exact returned name in this script. Direct top-level controls such as subagent use their exposed schema outside CodeMode. Discovery does not execute a tool or grant authorization.";

function compareCandidates(left: ToolCandidate, right: ToolCandidate): number {
  if (left.score !== right.score) return right.score - left.score;
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

export default function toolClassificationExtension(pi: ExtensionAPI): void {
  const browserRouting = new BrowserRoutingGuard();
  pi.on("input", browserRouting.observeInput);
  pi.on("tool_execution_end", browserRouting.observeResult);
  pi.on("tool_call", browserRouting.checkCall);
  pi.on("session_tree", browserRouting.reset);
  const stopUserSelection = pi.events.on("super-pi:chrome-devtools:user-selection", browserRouting.observeSelection);
  pi.on("session_shutdown", browserRouting.dispose);
  pi.on("session_shutdown", stopUserSelection);
  pi.registerTool({
    name: "tool_search",
    label: "Tool Search",
    description: "Search registered inactive Pi tools by capability and activate the best matches for this session. In Plan mode, search only reports tools in the selected plan. Use exact:true when checking a registered name, especially one from earlier history; this never activates category or description matches. Use when the stable core tools cannot perform the task. Use web search for keyword lookup through SearXNG when configured, and browser/browser_exec for reading or interacting with pages in the user's browser. Use browser_debug or a chrome_devtools_* name for local HTML/localhost preview, DOM/JavaScript inspection, UI validation, or an explicitly requested CDP endpoint; these tools can be activated here and may launch an isolated browser. Choose by task and required login/profile, not by which connection failed. Incomplete Browser Harness approval pauses automatic browser switching until user direction; a new CDP profile does not inherit the original login or establish its approval.",
    promptSnippet: "Search and activate conditional tools when the stable core tool pack is insufficient",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 200, description: "Capability, exact tool name, or category. Use memory for prior conversations or saved facts, web search for public lookup, browser for page interaction, browser_debug for local preview/DOM/JavaScript/CDP, delegation, skills, or mcp. Chinese lookups can name the search scope explicitly. For a server and capability, use mcp_search_tools with the original query after activation." }),
      exact: Type.Optional(Type.Boolean({ description: "Match only the exact registered name, without category or description matches. Use true to check a name remembered from session history; a missing name cannot be activated." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: "Maximum tools to activate; defaults to 6." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params) {
      const trimmedQuery = params.query.trim();
      const exactName = params.exact === true ? trimmedQuery : undefined;
      const query = trimmedQuery.toLowerCase().normalize("NFC");
      const prefix = exactName === undefined ? requestedCategory(query) : undefined;
      const scope = exactName === undefined && !prefix ? lookupScope(query) : undefined;
      const requested = prefix ?? (scope === "offline" ? undefined : scope) ?? undefined;
      const terms = exactName === undefined ? normalizedTerms(query) : EMPTY_TERMS;
      const browserDebug = requested === "browser_debug"
        || (requested === undefined || requested === "browser") && BROWSER_DEBUG_QUERY.test(query);
      const wordScoreLimit = (terms.length + 1) ** 2;
      const limit = params.limit ?? 6;
      const candidates: ToolCandidate[] = [];
      const alreadyActive: string[] = [];
      let exactActive: string | undefined;
      if (browserDebug && browserRouting.awaitingUser) return {
        content: [{ type: "text", text: BROWSER_APPROVAL_PAUSE.reason }], isError: true,
        details: { query: params.query, matches: [], added: [], rejected: [], blocked: "browser_approval" } as ToolSearchDetails,
      };
      const catalog = readToolCatalog(pi);
      const active = catalog.activeTools;
      const activeSet = new Set(active);
      const planSelection = planOwnsToolSelection(catalog, activeSet);
      // The bridge owns raw/qualified ambiguity, paging, visibility and schema budgets.
      const scopedMcp = exactName === undefined && prefix === undefined && !browserDebug
        && hasServerScope(query, catalog, planSelection, activeSet);
      const guidance = scopedMcp
        ? "If mcp_search_tools is active, pass the original query to it to select the remote capability. " + DISCOVERED_TOOL_GUIDANCE
        : DISCOVERED_TOOL_GUIDANCE;
      const category = scopedMcp ? "mcp" : browserDebug ? "browser_debug"
        : requested === "web_search" && ((planSelection && !activeSet.has("web_search")) || !catalog.tools.some(isAvailableWebSearch)) ? "browser" : requested;
      const unscoped = category === undefined && (scope === null || scope === "offline");
      let fallbackWeb = false;
      for (const tool of catalog.tools) {
        if (
          tool.name === "tool_search"
          || tool.available === false
          || planSelection && !activeSet.has(tool.name)
          || POLICY_OWNED_TOOL_NAMES.has(tool.name)
          || exactName !== undefined && tool.name !== exactName
        ) continue;

        const toolCategory = categoryFor(tool.name);
        if (toolCategory === "browser_debug" && !browserDebug) continue;
        if (toolCategory === "browser" && browserDebug) continue;
        if (category !== undefined && category !== toolCategory) continue;
        const name = tool.name.toLowerCase().normalize("NFC");
        const isActive = activeSet.has(tool.name);
        if (isActive && (!unscoped || name === query)) {
          if (name === query) exactActive = tool.name;
          if (category === toolCategory && alreadyActive.length < limit) alreadyActive.push(tool.name);
          continue;
        }
        // In a generic lookup, prefer relevant capabilities to a generic search verb.
        if (unscoped && toolCategory === "web_search") {
          fallbackWeb = scope !== "offline";
          continue;
        }
        // Each covered term outweighs all possible name bonuses. Exact names and
        // category routing outweigh the entire word score, regardless of term count.
        let score = name === query ? 2 * wordScoreLimit : category === toolCategory ? wordScoreLimit : 0;
        if (category === undefined && browserDebug && toolCategory === "browser_debug") score += wordScoreLimit;
        if (category === undefined) {
          // Don't infer conversation retrieval from a topic (会话管理) or product name (Pi).
          if (unscoped && toolCategory === "memory" && name !== query &&
            !terms.includes("memory") && !terms.includes("session")) continue;
          const description = tool.description.toLowerCase().normalize("NFC");
          const categoryText = CATEGORY_SEARCH_TEXT[toolCategory] ?? toolCategory;
          for (const term of terms) {
            // Standalone 联网 must not score every 物联网/互联网 description.
            if (unscoped && (LOOKUP_VERBS.has(term) || term === "联网")) continue;
            if (scope === "offline" && toolCategory === "browser" && WEB_TERMS.has(term)) continue;
            if (MEDIA_FORMATS.has(term)) {
              if (matchesFormat(name, term)) score += terms.length + 2;
              else if (toolCategory === "media" || matchesFormat(description, term)) score += terms.length + 1;
            } else if (name.includes(term)) score += terms.length + 2;
            else if (description.includes(term) || categoryText.includes(term)) score += terms.length + 1;
          }
        }
        if (score > 0) {
          if (!isActive) candidates.push({ name: tool.name, category: toolCategory, score });
          else if (alreadyActive.length < limit) alreadyActive.push(tool.name);
        }
      }
      if (fallbackWeb && candidates.length === 0 && alreadyActive.length === 0) {
        if (activeSet.has("web_search")) alreadyActive.push("web_search");
        else candidates.push({ name: "web_search", category: "web_search", score: 1 });
      }
      candidates.sort(compareCandidates);
      if (candidates.length > limit) candidates.length = limit;

      if (exactActive !== undefined) {
        alreadyActive.length = 0;
        alreadyActive.push(exactActive);
      }
      if (exactActive !== undefined || candidates.length === 0) {
        return {
          content: [{ type: "text", text: `${alreadyActive.length > 0 ? `Matching tools already active: ${alreadyActive.join(", ")}.` : `No inactive tools matched: ${params.query}. Inspect ALL_TOOLS for active tools and top-level schemas for direct controls. Do not repeat this lookup until the catalog changes; choose a current tool for the capability. History does not establish current availability or authorization.`} ${guidance}` }],
          details: {
            query: params.query,
            matches: [] as ToolCandidate[],
            added: [] as string[],
            rejected: [] as string[],
            alreadyActive,
          },
        };
      }

      const requestedTools = candidates.map((candidate) => candidate.name);
      pi.setActiveTools([...active, ...requestedTools]);
      const activeAfter = new Set(pi.getActiveTools());
      const added = requestedTools.filter((name) => activeAfter.has(name));
      const rejected = requestedTools.filter((name) => !activeAfter.has(name));
      return {
        content: [{
          type: "text",
          text: (added.length > 0
            ? `Activated conditional tools: ${added.join(", ")}${rejected.length > 0 ? `; rejected: ${rejected.join(", ")}` : ""}`
            : `Conditional tool activation was rejected: ${rejected.join(", ")}`) + `\n${guidance}`,
        }],
        details: { query: params.query, matches: candidates, added, rejected, alreadyActive },
      };
    },
  });

  pi.registerCommand("tool-classes", {
    description: "Show active core/conditional Pi tool classification",
    handler: async (_args, ctx) => {
      const active = pi.getActiveTools();
      const conditional = active.filter((name) => !CORE_TOOL_NAMES.includes(name as (typeof CORE_TOOL_NAMES)[number]));
      ctx.ui.notify(
        `Core: ${CORE_TOOL_NAMES.filter((name) => active.includes(name)).join(", ")}\nConditional active: ${conditional.join(", ") || "none"}`,
        "info",
      );
    },
  });

  pi.on("session_start", (_event, ctx) => {
    browserRouting.sessionId = ctx.sessionManager.getSessionId();
    browserRouting.reset();
    const catalog = readToolCatalog(pi);
    const activeBeforeReset = catalog.activeTools;
    const allTools = catalog.tools;
    const activeSet = new Set(activeBeforeReset);

    // An explicit --tools/SDK allowlist exposes only the selected definitions,
    // and Pi activates that entire visible catalog before session_start. Keep
    // the caller's exact selection instead of replacing conditional tools with
    // the default core pack. This also preserves --no-tools (both lists empty).
    if (activeBeforeReset.length === allTools.length) {
      let explicitSelection = true;
      for (let index = 0; index < allTools.length; index += 1) {
        if (activeSet.has(allTools[index].name)) continue;
        explicitSelection = false;
        break;
      }
      if (explicitSelection) return;
    }
    if (planOwnsToolSelection(catalog, activeSet)) return;

    const available = new Set<string>();
    for (let index = 0; index < allTools.length; index += 1) {
      if (allTools[index].available !== false) available.add(allTools[index].name);
    }
    const nextActive: string[] = [];
    for (let index = 0; index < CORE_TOOL_NAMES.length; index += 1) {
      const name = CORE_TOOL_NAMES[index];
      if (available.delete(name) && (name !== "powershell" || activeSet.has(name))) nextActive.push(name);
    }
    for (let index = 0; index < PRESERVABLE_POLICY_TOOL_NAMES.length; index += 1) {
      const name = PRESERVABLE_POLICY_TOOL_NAMES[index];
      if (available.delete(name) && activeSet.has(name)) nextActive.push(name);
    }
    // Discovery can load ordinary contracts behind CodeMode. Dropping an already
    // active direct control would require changing the provider prefix to restore it.
    for (const tool of allTools) {
      if (tool.directControl && available.has(tool.name) && activeSet.has(tool.name) && !POLICY_OWNED_TOOL_NAMES.has(tool.name)) {
        nextActive.push(tool.name);
      }
    }
    pi.setActiveTools(nextActive);
  });
}
