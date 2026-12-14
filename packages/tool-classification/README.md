# @super-pi/tool-classification

Keeps Pi's initial model-visible tool surface small and deterministic, then activates conditional tools additively through `tool_search`.

An exact tool name (case-insensitive, with surrounding whitespace ignored) ranks
ahead of incidental description keywords. Normal activity and permission filters
still apply. Browser tools are selected by task and target profile, with a narrow
pause after an incomplete Browser Harness approval.

A leading category alias followed by whitespace or `:` scopes a longer query to
that category: `memory action add` searches memory tools. If all matching tools
are already active, the result is empty; generic verbs do not activate another
category as a fallback. Browser-debugging phrases retain precedence over a
shorter browser prefix, so `browser DOM inspection` selects DevTools.

## Classes

- Core: `read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`, `copy`, `delete`, `move`, `file_batch`, `file_result`, `lsp_diagnostics`, `lsp_fix`, `lsp_navigate`, `tool_search`, when registered and allowed by the caller's selection. The core pack also retains `powershell` when the host selected it and it is available.
- Discover `read_media` by exact name, terms such as `录音` and `音频`, or format and filename queries such as `avi` and `combat.mp4`. It reports local track information and reads audio clips and timed video frames under the current read policy. The model route determines whether it can receive audio.
- Browser: `browser` discovers `browser_exec` for public-web reading and interaction in the user's browser.
- Web search: `web search` and `网页搜索` discover `web_search` when [SearXNG is configured](../../docs/web-search.md). Without a configured search tool, a general keyword search can still discover Browser Use.
- Browser debugging: `browser_debug`, `cdp`, local-preview queries, DOM/JavaScript inspection, UI validation and exact `chrome_devtools_*` names discover DevTools for those tasks. The model can activate these tools without a manual enable command. A missing endpoint may launch an isolated profile; choose the correct target and do not assume the user's login is present.
- Direct controls already enabled by the host stay visible from the first request. This includes the foreground `subagent` launcher and, when enabled, `tasks` and `subagent_tasks`. A delegation lookup reports active controls. On a restricted surface use the current schemas, and request background work only when a management control is available.
- Memory/session: `memory`, `memory_search`, `session_search`.
- Skill management: `skill_manage`.
- MCP: `mcp_search_tools`.
- Other registered tools remain searchable by name and description, except policy-owned Goal, Plan-mode, and `inspect_image` tools. English and Chinese category aliases are supported.

Chinese lookups recognize a conversation or public web scope even after a product name or number.
For example, `Pi 查询对话记录` selects memory tools. `历史` alone has no memory scope.
Search keeps `物联网`, `车联网` and `互联网` intact when the segmenter splits them.
`查询互联网协议` can match an installed protocol tool, while `联网查询互联网协议` asks for a web lookup.
In `查询多端联网同步架构文档`, connectivity is the topic. Matching capabilities
(including active ones) take precedence over a configured `web_search` fallback.
In `查询不联网时的本地缓存策略` or `请勿联网，查询缓存策略`, discovery still ranks
matching capabilities and skips that fallback even when none match. An explicit
request such as `请联网查询无需联网的缓存策略` still selects web search for
an offline subject, unless the request also prohibits going online. These heuristics
apply to the current lookup only. Discovery submits no query, leaves existing tools
active and does not change network permissions.

Search activates inactive tools and reports an exact active-name match without
activating unrelated description matches. Exhausted categories report active
names too. Results include `alreadyActive` alongside `added` and `rejected`;
read the current full contract with `describeTools([name])` before unfamiliar use,
then use the exact accepted name with `callTool(name, args)` in the same script.
Search does not execute tools or grant authorization. An empty result does not establish that a tool
is missing: `subagent` may already be exposed directly to the model. Call that
top-level tool using its schema; CodeMode deliberately excludes orchestration
tools and now identifies them as `TOOL_DIRECT_ONLY` when documentation is requested.
Do not replace this route with an external agent CLI merely because it is absent
from CodeMode's `ALL_TOOLS`.

The session-start reset occurs before the first provider request. Later activation is additive. CodeMode's provider entry definition stays fixed across local/MCP tool activation, ordering and schema refresh. Current contracts are read on demand. Top-level controls and authoritative prompt guidelines still affect the actual request; a fixed entry does not guarantee provider cache hits.

The session canonicalizes active definitions by exact registered name, including
top-level controls and the gateway. Equivalent selections do not reorder provider
declarations or prompt guidance. Ordinary-tool capability hints, Skills visibility
and scoped operating guidelines use the permitted registry rather than the active
subset. Changes to model-facing instructions and the visible control set reach
the next request. The host checks current execution rules on each invocation.
Approvals and directory grants do not contribute to the provider cache key.
The maintained wire matrix covers all ten built-in APIs;
see [cross-provider evidence](../../docs/evidence/provider-prefix-matrix-2026-11-16.md).

Known conditional providers omit `promptSnippet` and `promptGuidelines`; their complete operating contracts stay in tool descriptions/schemas. Keep those instructions available through paged `describeTools`, rather than rebuilding the entry definition. The pinned Chrome DevTools npm package is patched in place and must be re-audited after package reinstall/update.

Generic browsing searches do not activate DevTools. An actual Browser Harness
permission-required result (or a timeout after a reported approval prompt) pauses
automatic Browser Harness retries and CDP discovery/calls, including already active tools, until new user
input or a successful explicit `/chrome-devtools enable`/tool selection in that
session. Selection must add an active tool; an explicit enable command/button can
resume even when tools were already active. Partial or complete deselection,
unchanged selections, canceled/failed selections and another session's selection
do not clear it. A selection submitted before a later approval failure cannot
clear that newer pause when its settings save finishes. Extension-generated
continuations do not clear this pause. New user input
allows task selection again; it does not approve Chrome or authorize bypassing a
still-pending prompt. The model must follow that input and the tools' instructions.
Other browser failures do not disable CDP. The pause owns a boolean, a generation counter, a session ID and stable
callbacks; it retains no tool result, browser reference, timer or listener per call.
Session replacement, branch switching and shutdown clear it; shutdown also releases
the one user-selection event subscription. Existing explicit
tool allowlists and Plan-mode restrictions still govern every activation.

A resumed Plan selection is preserved exactly. If the user includes `tool_search` in Plan, lookup only reports tools already selected for that mode. Exiting Plan restores the previous selection. Active Goal tools and the model-driven `inspect_image` fallback are retained alongside the core pack.

Use `/tool-classes` to inspect the current active split. From the monorepo root,
run the maintained offline activation and search regressions:

```bash
node --experimental-strip-types --test tests/mcp-background-activation.test.ts tests/tool-search-hot-paths.test.ts
```

The former package-local RPC smoke command is not provided by this checkout.
These regressions do not substitute for a real RPC session audit. Restart Pi after
installation or settings changes.
