# Secondary panels

## Surface inventory and acceptance checks

The baseline describes main at `d5ec468cd6`. The following sections track the migrated surfaces and the checks specific to each. Third-party custom components keep their own layout. Editors, trees and long reviews keep specialized content areas.

| Entry points | Current owner | Acceptance |
| --- | --- | --- |
| MCP servers, server actions, tools, authorization | [manager.js](../../packages/mcp-bridge/src/manager.js) | Separate refresh and reload from server rows. Preserve snapshot identity across drill-down, support search and real visible ranges. Never run a tool by browsing. Keep cancellation owned by the auth operation. |
| Ordinary extension choices, details, confirmation, input and editor | [interactive host](../../packages/coding-agent/src/modes/interactive/interactive-mode.ts) | Respect the caller's return values, abort, timeout, focus and draft. Existing RPC and custom components keep their contracts. |
| Model, model scope, thinking, settings, theme, image policy, OAuth, configuration | [built-in selectors](../../packages/coding-agent/src/modes/interactive/components/) | Separate focus from current/default badges. Keep search, preview rollback, provider refresh, multi-selection and provider-specific actions. |
| Goal, Plan and DevTools | [declarative menus](../../packages/tui-kit/src/runtime.ts) | Preserve screen stack, search, selected IDs, review pages, multi-select and RPC fallback. |
| Memory, skills, extension resources and task commands | [bounded selector](../../packages/coding-agent/src/modes/interactive/components/bounded-selector.ts) and extension UI | Preserve read-only and destructive action separation. Never load resource bodies solely to paint a row. |
| Session picker, tree, message history, session info and file changes | Interactive host and specialized browsers | Retain tree depth, matching, copy, rename and delete semantics. Give large content the available viewport. |
| Trust, permissions, questions, review and text entry | [approval selector](../../packages/coding-agent/src/modes/interactive/components/extension-selector.ts) and [interaction panel](../../packages/coding-agent/src/modes/interactive/components/interaction-panel.ts) | Keep full request access, visible default confirmation, paste and repeat defenses, multi-page answers and single settlement. A clipped or stale choice cannot authorize an action. |

Ordinary panels should open near the composer with a muted top rule, accent title, aligned metadata and a compact binding-aware footer. Use a pointer and selected background together. Reserve a distinct mark for the current value. Keep names readable in narrow terminals by dropping optional metadata first. Show overflow ranges only when needed. Escape returns one level or closes the root. Preserve search, selection and draft across transitions. Dedicated safety dialogs must own enough space for their controls.

Check interactive and startup layouts at 40×8, 60×16, 80×24, 120×40 and ultrawide sizes. Exercise light, dark and custom colors, wide and combining characters, pasted text, remapped keys, resize, streaming, reconnect, close, abort and reopen. Run source invariants and [allocation gates](hot-path-allocation-contract.md) for each hot-path change. Navigation should operate on visible rows, avoid network or disk discovery and release menu-owned references on exit.

## Historical MCP layout

For the original layout run the benchmark from revision `71ad1159d` after an offline build. The same commands on the current tree exercise the new manager. These fixtures inject a snapshot directly. The [configuration loader](../../packages/mcp-bridge/src/config.js) accepts up to **16 servers**, so 17 and larger are synthetic UI stress cases only. The old navigation failure at 40×8 with two servers is reachable in production. Current results include 16 servers on 60×16 and 80×24 and flag cases above the configuration limit.

```sh
node --expose-gc scripts/bench/tui-secondary-panels.ts --timing-only
node --expose-gc scripts/bench/tui-secondary-panels.ts
```

The fixture drives a synthetic server snapshot through the manager, interactive selector, Alt layout and synchronous fake terminal. It checks movement before timing and requires one write per move and zero bytes on an idle render. It calls the component input handler directly, excluding terminal key decoding, scheduling, real device latency and live discovery. It reports the first screen, changed text rows, bytes, elapsed times, process CPU, heap sampled every 32 moves, inspector samples including collected objects and a weak reference after cancellation, stop and two GC turns. Peak and post-GC heaps include the process and harness. Sampling changes timing. Compare the same mode, machine and coverage. Blocked cases have no timing result.

Windows, Node 26.13.0, 200 warmup movements and 1,000 measured movements per timed case at 80×24. Values below are historical observations, not CI thresholds.

| Servers | Row | p50 / p95 / max µs without sampling | CPU ms | Bytes per move | Sampled B per move | Sample run peak / post-GC heap B |
| --- | --- | --- | --- | --- | --- | --- |
| 2 | 8 | 66.1 / 122.0 / 2194.6 | 78 | 270 | 52,788 | 81,295,544 / 47,926,376 |
| 17 | 1 | 227.4 / 304.5 / 9336.4 | 282 | 268 | 183,018 | 80,855,672 / 47,985,640 |

The leading sampled sites were `sliceColumns` and `truncateToWidth` respectively. The sampled 17-server run reached 9,561 µs. Both timed cases changed two text rows. Navigation failed at 18 and 10,000 servers on 80×24, two on 40×8, 100 on 120×40 and 1,000 on 160×48. Both runs released 7/7 selectors while the mode, UI, terminal and abort controller remained reachable. A negative control retaining the selector on the mode through teardown failed all seven release checks. The two-server screen began at row 8 and used ten rows.

```text
MCP servers
 Select a server to inspect tools or manage authorization.
 Refresh status updates this snapshot. Escape closes the manager.
←/→ details | window 1/1
→ blender — cached; 26 tools
  godot-ai — connected; 47 tools
  Refresh status
  Reload configuration
enter select | ↑↓ navigate
escape/ctrl+c cancel
```

## Shared list host

A TUI extension can pass `{ menu: { rows, initialIndex, searchable, confirmLabel, cancelLabel } }` to `ui.select` for single-line choices. All fields are optional. The original string array is the selection and RPC contract. Optional display rows follow the same index order and contain a label, status, metadata and semantic tone. Keep RPC labels meaningful. Permission, details and question handling take precedence.

Run the same two commands with `--menu` for a separate generic list control. This selects directly through the host and excludes MCP actions and help. Do not use it as an MCP speed comparison. The panel owns a choice snapshot and search indices until disposal. The last immutable visible frame is invalidated by navigation, filtering, size, focus or theme changes. Ordinary moves build a viewport array and repaint the old and new selection. There is no per-move callback, Promise or controller in the panel. The host owns cancellation and focus restoration.

The 2 / 17 / 18 / 10,000 row controls at 80×24 wrote 342 B per move and two changed rows. Sampled allocation was 42,392 / 91,292 / 92,051 / 92,793 B per move, led by overlay column slicing. Peak sampled process heap reached 129.3 MB with 10,000 rows, then 43.6 MB after GC. Unsampled p95 was 90 / 188 / 175 / 184 µs and process CPU was 94 / 140 / 141 / 188 ms over 1,000 moves. Worst unsampled outlier was 11.14 ms. Both runs released 7/7 panels. This measures navigation after preparation, excluding initial filtering and list construction.

## MCP migration

The TUI manager now uses a compact bottom list for servers and actions. R takes a fresh state snapshot. Tab opens the operations list. Tool browsing uses catalog data only. Returning from a description restores the query, selected source index and visible range of the same snapshot. Server refresh follows the selected server ID. Connection status and authorization remain the bridge's responsibility. See the [MCP command guide](../../packages/mcp-bridge/README.md).

On the same Windows host the manager's 80×24 screen now covers rows 19–23 for two servers, including its rule. The historical ten lines became five. A move changed two rows and wrote 342 B, up from 270 B with the previous styling. Across 1,000 moves, unsampled p95 was 92.6 µs with two servers and 184.1 µs with 16. Process CPU was 78 / 157 ms. The 16-server maximum was 12.49 ms. Sampled allocation was 45,263 / 94,763 B per move, led by overlay column slicing. Sampled heap reached 81.6 MB for 16 and settled at 48.2 MB after GC. Both runs moved and released 9/9 views, including synthetic over-limit cases. These are navigation observations, not a speed guarantee for different layouts, actual terminal hosts or cold discovery.

The TUI regression in `tests/tui-secondary-panels.test.ts` walks 16 servers at 40×8, browses 47 tools, clears the underlying catalog while a filtered snapshot is open and checks the selected description, return path, refresh and explicit reload. The existing MCP lifecycle and background tests cover cancellation and RPC-compatible dialogs.

## Ordinary extension dialogs

A plain single-line choice list uses the same bottom host. Right opens an overflowing value and Left returns without submitting. Long or multiline prompts show bounded wrapped context. Inspection and input titles page through 4,095-unit windows with surrogate-safe boundaries. Confirmation bodies use the pageable approval path. Input reserves space for the field, supports paged titles and clears the value on close. The declarative kit applies selected backgrounds when supported, preserving its foreground-only fallback. Browse and adaptive review screens own their height and use bottom overlays. Other kit screens continue in the editor dock.

Add `--plain` to the benchmark commands for the string-only host. The 1,000-option regression verifies zero per-choice child components, bounded output and exact selection after inspection. For 1,000 moves on 2 / 10,000 items, p95 was 72 / 88 µs, process CPU was 78 / 93 ms and sampled allocation was 37,000 / 47,735 B per move, led by overlay slicing. The highest unsampled latency across sizes was 954 µs. At 10,000 items sampled process heap peaked at 129.2 MB and settled at 43.7 MB after GC. Both runs released 9/9 panels. Navigation writes two rows and 282 B at 80 columns. These controls exclude open, detail expansion, text editing and the declarative kit.

## Built-in selectors

Model, scope and login pickers share one viewport cache per open. A catalog refresh preserves the focused provider and ID. Search, resize, focus and theme invalidation drop cached rows. Thinking, theme and settings share the pointer and background, with separate current and default markers. Built-ins stay in the editor dock. Their row budget assumes three rows for other content. Additional widgets can still reduce space. Short terminals omit secondary description and shortcut text first.

Run `node --expose-gc scripts/bench/tui-secondary-panels.ts --auth` and repeat with `--timing-only`. This drives the real login picker through the inline host and Alt layout with synthetic provider names and a growing transcript area. No login takes place. For the previous version substitute the OAuth component from f30b0c4ae, omitting the 40×8 case only for timing because it failed the navigation assertion with neither option visible. The revised picker moved correctly and released 9/9 owners including 40×8.

At 80×24 with 16 entries and 1,000 alternating moves, old/new p95 was 160.4/19.9 µs, max 3,416/119 µs, CPU 109/15 ms, sampled bytes per move 66,313/8,344 and peak heap 80.2/56.7 MB. Timing-run heap after GC was 47.88/47.89 MB. The largest sampled site shifted from truncation to layout. The revised picker changed two rows instead of three because position now shows a visible range. Writes were 541/372 bytes per move. With two entries, CPU was unchanged at 47 ms. CPU is quantized. Layout, labels and coverage changed, so timings describe the whole interaction. No speed claim applies to model refresh, real authentication or settings submenus. The frame and queue probes reported zero frame copies, promises, abort controllers and wrappers.

## Goal, Plan and resource screens

On the TUI host with background colors, actions, choices, settings, multi-select, input and details open above the footer. Alt+↑/↓ pages the explanatory text independently of the selection. Existing remapped navigation takes precedence if it uses these keys. Fixed-size reviews retain the editor dock. RPC and hosts providing only foreground styling retain their list contracts. Memory and session cleanup use a shared bottom overlay and keep the default safe action. Skill filters have their own view and deletion requires a painted confirmation at the current size. Filtering uses loaded metadata on query, scope, sort or data change. Navigation reuses this filtered snapshot until disposal.

Run `node --expose-gc scripts/bench/tui-secondary-panels.ts --skills` and repeat with `--timing-only`. The 80×24 Alt fixture mounts the compiled skills manager with synthetic metadata. No files are read by the simulated skills. The previous component from 603d6dd6c was measured separately with the same bottom placement. It produced 25 lines for 23 slots. The current one fits 23. At 10,000 entries and 1,000 alternating moves, p95 was 826/169 µs, max 4.80/4.41 ms, CPU 766/141 ms and sampled allocation 1,034,763/109,946 bytes per move. The largest sampled site moved from filtering to column slicing. **Peak sampled heap increased** from 62.6 to 86.9 MB. Timing-run heap after GC was 48.63/48.23 MB. All three picker owners released. The 16-item timing maximum was 14.88/4.42 ms. Layout and writes changed (1,056/570 bytes per move), so the measurements cannot isolate CPU savings from filtering alone.

`node --expose-gc scripts/bench/session-clean-timeout-boundaries.ts --sample --lifecycle --runs 3 --warmup 1` recorded four wraps, 12 cleared fields and release of both owners and both initial and resized detail caches. The frame and queue gates recorded no full frame copies, per-frame promises, abort controllers or wrappers.

## Session navigation

The session picker, tree and fork list now calculate available rows on resize. The fork picker previews a bounded prefix and returns the original entry ID. History text and paths used by the underlying operations are unchanged. Refreshing the list clears any pending delete target. Session information anchors at bottom left. File changes use the existing extension selection host, including its long-label inspection. The tree fixture now checks both the updated panel and independent **pre-change** body hashes for five filters, seven queries and three widths. Narrow windows omit expanded shortcut help.

Run `node --expose-gc scripts/bench/tui-secondary-panels.ts --fork` with and without `--timing-only`. Nine synthetic scenarios navigated and released all nine list owners. At 80×24 with 10,000 entries the Alt fixture changed three rows (including the position) and wrote 493 bytes per move. For 1,000 moves p95 was 112.5 µs, max 3.52 ms, CPU 94 ms and sampled allocation 38,313 B/move, led by truncation. Peak sampled heap was 129.2 MB including fixture setup data and timing-run heap after GC was 48.1 MB. At 16 entries p95 was 108.9 µs and CPU 62 ms. These are candidate-only results. The fixture includes synthetic server snapshots for consistency across modes. Frame and queue gates reported zero copies, promises, abort controllers or wrappers.

## Permissions, trust and questions

The protected bottom overlay uses the available height, including the status row. A detailed choice can settle only after the selector renders its current focus at the current terminal dimensions. Long selected labels wrap. When the selection cannot fit, resize or move to a shorter choice. Escape still cancels. This guard concerns the rendered component frame. It cannot attest to physical display timing. Left/right and the configured paging keys move through bounded request windows. Startup confirmation and project trust share the selector, including the saved trust choice. Question pages use full-row focus, retain editable drafts and distinguish fragmented bracketed paste from selection input.

Run `node --expose-gc scripts/bench/permission-interaction.ts --include-collected`. The same harness was used with the selector and interactive host from 90660b7a0 and with the candidate. It submits no writes. A 1 MiB request plus a Unicode suffix goes through the permission hook, real overlay, forced renders, resize, paging and approval in a fake terminal. The harness now renders the final focus before Enter and measures the actual panel height. The original harness used one fewer render per approval. Its 645 ms and 253,760 sampled bytes excluded collected allocations and are not comparable with this table.

Windows, Node 26.13.0, 10 warmups and 100 measured prompts. Sampling includes collected objects. CPU is process time, peak RSS includes startup, and retained heap is the process delta after two GCs.

| Variant | Elapsed ms | CPU ms | Peak RSS KiB | Sampled B per approval | Post-GC heap delta B |
| --- | ---: | ---: | ---: | ---: | ---: |
| 90660b7a0 components | 681 | 718 | 293,856 | 6,256,709 | 1,146,232 |
| Protected panels | 706 | 798 | 297,408 | 6,431,852 | 1,228,608 |

The changed layout cost more in this run. The largest sampled sites were `authorizeToolCall` and `charCodeAt`. Column slicing increased from 72.9 to 101.5 MB across the sample. Both runs rendered 2,310 times including warmups, rebuilt 220 wrapping windows, used at most 16 rows and 4,080 cached detail code units, and released all tracked contexts and selectors with no pending timers. Frame and queue gates reported zero full frame copies and zero per-frame promises, abort controllers or wrappers.

A Windows ConPTY smoke test used the interactive renderer, process terminal and a synthetic MCP snapshot with two servers and 26/47 tools. In both dark and light themes a headless terminal read rows 19–23 at 80×24 and two changed text rows on movement. Selection survived 40×8 and restoration to 80×24. Search, drilling into tool 40, returning to the filtered list, closing the manager, declining a mock choice and answering a question restored the editor draft and focus. A separate startup prompt returned the selected second value. These checks exclude actual MCP connections, model calls, font rendering and physical display latency.
