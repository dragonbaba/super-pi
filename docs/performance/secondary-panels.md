# Secondary panels

## Surface inventory and acceptance checks

The inventory covers the panel migration and its follow-up fixes. Third-party custom components keep their own layout. Editors, trees and long reviews keep specialized content areas.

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

The old centered picker is preserved at `71ad1159d`. It could block navigation at 40×8. The migration changed layout, available choices per screen and bytes written. Historical PR #476–#483 timings used different scripts, layout sizes and revisions. The final local group was based on a modified `90660b7a0` checkout before #483 merged. Those data cannot establish a speedup on `0225e123b`. A 1,000-step loop moving between the first two options did not exercise scrolling, even with 10,000 entries. The 515 passing tests in that report covered a targeted subset.

The previous queue-only driver submitted a prebuilt string. The frame control painted a static overlay. Neither mounted these panels. Several reported zeros were literals or fields with no increment site. The old claims of measured zero copies, closures, promises, abort controllers and wrappers are withdrawn. The limits in the [allocation contract](hot-path-allocation-contract.md) still apply. Inspect the AST gates, actual queue occupancy and byte counts, lifecycle tests and separate heap samples. Sampling cannot prove absence of an allocation.

Successful final checks can coexist with earlier failures. The [main push after #476](https://github.com/dragonbaba/super-pi/actions/runs/49509165395) had Windows help subprocess timeouts. [The first #478 attempt](https://github.com/dragonbaba/super-pi/actions/runs/49513140544/attempts/1) failed in Windows runner preparation. #482 needed an RPC shutdown rerun and #483 a follow-up commit. PR #488 removed the five-second post-readiness watchdog and kept a single 20-second process timeout. The follow-up restores the five-second limit measured from RPC_READY while retaining the whole-process cap. Both are test safeguards. Assertions still check shutdown events and resource cleanup.

## Shared list host

The popup owns one snapshot. Original options supply return values, while `menu.rows` supplies labels, status, metadata and semantic tones. The filtered index buffer is bounded by the source count. Only its live prefix can be selected. Consecutive frames can reuse overlapping rows after a viewport shift. Filtering, resize, invalidation and disposal clear stale render state. Plain panel labels are clipped before styling. Selection colors resume after SGR background resets. Explicit inner backgrounds and RGB or palette parameters retain their meaning. General ANSI truncation keeps its resets.

## MCP migration

The [manager](../../packages/mcp-bridge/README.md) reads the current published snapshot on refresh. R refreshes status and Tab opens actions. Browsing never invokes tools. The list has a preview of up to 32 columns that shrinks to keep tool names visible and searches up to 1,000 sanitized UTF-16 units per description. Menu and detail content share a 96-column limit. The manager fixture uses 2 and 16 servers. The [configuration cap](../../packages/mcp-bridge/src/security.js) is 16. Larger lists below are separate controls.

## Ordinary extension dialogs

Focused overlays and their registered child components receive selection paging keys. Focused inline components can opt in to the same behavior. The viewport still owns mouse scrolling and selection. Completed terminal pastes pass through input listeners and stay bound to their original focus. The buffer limit is 4,194,304 UTF-16 units. Ctrl+C cancels a paste. After overflow or cancellation, a separate Ctrl+C can recover if the end marker never arrives. A coalesced key press and release count as one action. Guarded panels take a plain text batch as one edit and suppress mixed decision sequences, including a split key release followed by a decision. Pure navigation can repeat. Only active editing fields opt in to repeated Backspace and Delete. Non-search menus and memory selectors can treat a run of j/k as movement. A bracketed paste never takes either shortcut. A delayed marker after Escape has one sequence timeout of grace with up to 64 UTF-16 units of lookahead. Only printable candidates replay on expiry. A complete late marker followed by control bytes or a longer recognized payload enters the paste parser immediately. Its discard state survives a slow read until the end marker or a separate Ctrl+C. Input outside this bounded ambiguity window starts a new event. Unbracketed text and input arriving independently after a literal end marker can be indistinguishable from typing. Raw terminal input cannot authenticate intent.

## Built-in selectors

Search cursor movement preserves the selected result. Nested settings propagate IME focus and respect available rows. Leaving a preview restores the saved theme. Page windows preserve grapheme boundaries within a bounded neighborhood. Long regional-indicator runs can require a backward parity scan. Pathological combining sequences longer than the window remain a limitation.

## Goal, Plan and resource screens

The declarative host also bounds plain themes. Details use the first available pair among Alt+arrows, Alt+PageUp/PageDown and Ctrl+PageUp/PageDown. Configured actions take priority if all pairs conflict. Skills build unified rows once on interactive entry, share an unfiltered list and reuse only unchanged visible rows. Skill deletion requires a rendered confirmation and Y. Goal, Plan and DevTools use component tests. The ConPTY driver does not exercise their full workflows.

## Session navigation

Resume shows the target path before accepting Y for deletion. Enter and Escape cancel. Flat search results reuse display nodes, and tree reconstruction remains separate. Session timestamps use one clock read for the viewport. The fork fixture measures a populated list. The CLI smoke test checks the empty-session fork message.

## Permissions, trust and questions

Unspecified tool-call selections default to permission presentation. Initial trust, network permission and host access changes use safe defaults. A visible Allow once remains immediately actionable. Clipped protected choices and stale dimensions cannot confirm. This concerns a rendered component frame and cannot establish physical display timing. A scrolled custom answer pins the first readable question line above the choices. Multi-page questions advertise cancellation. Escape goes back on later pages and remains a fallback on the first page when a separate cancel key is unavailable.

## Reproduction

Build with `npm run build:offline` first. Use the same Node version, terminal size, arguments and script on both builds. Never rebuild while benchmark or test processes read dist. The panel driver uses the compiled TUI and coding agent, a synthetic host, Alt compositor and synchronous fake terminal. It calls component handlers directly. It does not measure startup or OS terminal latency. `modifiedInputs` flags changes under packages, tests and benchmark scripts, not stale build products. Record the build revision separately.

```sh
node --expose-gc scripts/bench/tui-secondary-panels.ts --timing-only
node --expose-gc scripts/bench/tui-secondary-panels.ts
node --expose-gc scripts/bench/tui-secondary-panels.ts --menu --scroll --timing-only
node --expose-gc scripts/bench/tui-secondary-panels.ts --menu --scroll
node --expose-gc scripts/bench/tui-secondary-panels.ts --menu --filter --timing-only
node --expose-gc scripts/bench/tui-secondary-panels.ts --menu --filter
node --expose-gc scripts/bench/permission-interaction.ts
node --expose-gc scripts/bench/permission-interaction.ts --include-collected
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 500 --warmup 50 --lifecycle-cycles 5
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts --frames 500 --warmup 50 --frame-kib 8
node --expose-gc --test tests/tui-hot-paths.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-frame-queue.test.ts
node scripts/bench/tui-secondary-conpty.cjs dark
node scripts/bench/tui-secondary-conpty.cjs light
```

Replace `--menu` on both scroll commands with `--skills`, `--plain`, `--fork` or `--auth`. Omit both fixture and motion flags for the MCP first-two-row control. The Windows-only ConPTY driver launches the compiled CLI in an isolated offline home. It checks actual selected RGB, page changes, two changed text lines, 40×8 resize, custom answers and backtracking on two-page questions, settings, trust navigation, search and cancellation in empty model/session/tree fixtures, empty fork, skills and MCP details and public exit code. MCP and skills use real UI owners with fixture data. No live provider, OAuth or MCP service is required.

## Candidate measurements

Windows x64, Node 26.13.0. Baseline runtime `197a37456` and the subsequent panel-cache candidate built in the same workspace. Both used the corrected driver with 200 warmup actions and 1,000 measured actions at 80×24. Timing and allocation sampling ran separately. The skills fixture stopped constructing redundant setup rows for the candidate. Opening cost was outside timing. Column pairs show baseline → candidate. Peak heap is the largest periodic timing-run observation. Post-GC heap is process-wide after close. These are single runs and include noise.

| Scenario | p95 µs | Max ms | CPU ms | Sampled B/action | Peak MB | Post-GC MB | Total bytes per run |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| MCP 2 toggle | 100.0 → 99.8 | 1.18 → 1.32 | 62 → 77 | 47,307 → 46,345 | 80.6 → 80.5 | 47.2 → 47.1 | 342,000 |
| MCP 16 toggle | 219.5 → 221.6 | 11.10 → 10.43 | 156 → 204 | 99,260 → 98,573 | 80.7 → 80.6 | 47.3 → 47.2 | 342,000 |
| Menu scroll | 260.6 → 247.7 | 8.11 → 8.85 | 219 → 204 | 143,644 → 135,152 | 84.8 → 85.1 | 47.3 → 47.4 | 2,437,000 |
| Menu filter | 385.2 → 386.4 | 4.84 → 8.61 | 344 → 312 | 228,790 → 129,600 | 84.2 → 83.6 | 47.4 → 47.4 | 2,572,000 |
| Skills scroll | 243.2 → 240.0 | 3.80 → 4.33 | 265 → 250 | 145,920 → 141,954 | 88.6 → 89.8 | 47.4 → 47.4 | 2,170,000 |
| Plain scroll | 153.7 → 141.4 | 3.15 → 2.75 | 156 → 157 | 78,529 → 79,043 | 83.9 → 83.8 | 47.3 → 47.4 | 1,783,000 |
| Fork scroll | 140.7 → 132.0 | 2.21 → 2.19 | 110 → 141 | 57,444 → 57,175 | 82.4 → 82.4 | 47.1 → 47.1 | 1,677,000 |
| Login scroll | 114.9 → 115.6 | 1.25 → 1.10 | 110 → 94 | 58,164 → 58,955 | 82.5 → 82.5 | 47.1 → 47.1 | 1,686,000 |

The 10,000-entry scroll controls each shifted the viewport 1,000 times. Filtering alternated inserting and deleting 9 for 1,000 changes. Each measured action produced a write. Totals were equal within each pair and all observed panel references cleared after disposal and GC. `sliceColumns` remained a major allocation site. Filtering had fewer sampled bytes while its worst observed delay increased. MCP and fork CPU increased. The 16-server spike and higher skill peak remain visible. No general latency improvement is established.

The separate permission fixture exercises a 1 MiB synthetic request through the hook and overlay without executing writes. With 10 warmups and 100 approvals, 2,310 renders and 220 cache builds including warmup, unsampled elapsed time was 670 → 688 ms, CPU 703 → 687 ms and peak RSS 258,536 → 260,804 KiB. Separate collected samples gave 6.47 → 6.52 MB per approval, led by authorization, character scanning and column slicing. Post-GC sampled heap delta was +1.09 → +1.17 MB. No pending timers or live weak references remained. Earlier profiler-on timing comparisons are retired.

### Guarded input follow-up

The same Windows machine and Node version ran the commands above on `48d626c26` and `cf6761558`. Both used compiled packages with clean benchmark inputs. Each row covers 1,000 writes per revision. The menu, skill and fork scroll cases each changed the viewport 1,000 times. Filtering made 1,000 edits. Timings and collected heap samples came from separate processes.

| Workload | p95 µs | Maximum ms | CPU ms | Sampled B/action | Peak heap MB | After GC MB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MCP 2, first two rows | 94.7 → 100.1 | 1.13 → 1.29 | 78 → 78 | 47,758 → 45,875 | 80.61 → 80.56 | 47.16 → 47.11 |
| MCP 16, first two rows | 213.4 → 205.4 | 10.00 → 9.08 | 172 → 187 | 99,739 → 99,470 | 80.74 → 80.62 | 47.31 → 47.26 |
| Menu 10k scroll | 238.3 → 239.2 | 8.89 → 8.82 | 250 → 188 | 136,674 → 137,411 | 85.10 → 85.10 | 47.37 → 47.38 |
| Menu 10k filter | 386.6 → 398.6 | 9.57 → 9.29 | 328 → 328 | 129,155 → 130,448 | 83.62 → 83.63 | 47.33 → 47.34 |
| Skills 10k scroll | 245.5 → 244.8 | 4.40 → 4.00 | 234 → 235 | 142,674 → 143,191 | 89.81 → 89.78 | 47.46 → 47.42 |
| Fork 10k scroll | 132.7 → 134.3 | 2.45 → 2.18 | 109 → 110 | 57,261 → 58,103 | 82.43 → 82.35 | 47.12 → 47.04 |

All observed panel references cleared. Column slicing led the samples except in fork, where truncation led. The 100-approval run took 688 → 694 ms with 781 → 797 ms CPU, 259,072 → 259,468 KiB peak RSS and 6.50 → 6.50 MB sampled per approval. No tracked timers or live references remained. The higher menu filter p95 and MCP 16 CPU illustrate why a single pair of runs cannot establish a general speedup.

The input tests use a real ProcessTerminal with in-memory streams so read boundaries are deterministic. The ConPTY runs exercise the compiled CLI. Windows can combine or split writes, so the ConPTY driver alone cannot prove a particular split reached the parser.
