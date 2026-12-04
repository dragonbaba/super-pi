# Terminal width cache retention

The 512-entry process-wide width cache admitted arbitrarily large string keys. Its new maximum key length of 1,024 UTF-16 units gives at most 1 MiB of key characters across all slots, excluding engine overhead. The width calculation still consumes the entire line. Eligible cache misses copy code units with the existing bounded-block fragment helper so a short slice or Unicode core cannot hold a large parent string. Hits reuse the stored width. AST gates cover the helper and its width and frame callers.

A Windows controlled-GC run measured 128 distinct ANSI-styled 128 Ki-unit lines. Before and after, the sum of widths was 16,776,064 columns. Retained heap above baseline went from 16,810,736 to 28,656 bytes, sampled peak from 18,036,696 to 1,007,280 bytes, and CPU was 47/64 ms. An 80,000-lookup short-row fixture produced 387,500 columns both times, with 31/16 ms CPU. The short-slice fixture retained 98,656/115,264 bytes on this Node version.

The production alternate-screen benchmark measured 20,000 complete frames at 120 × 40 with 5,000 items. Sampled allocation was 9,341/9,391 bytes per frame, p95 frame time 0.033/0.035 ms and process peak RSS 147,886,080/148,099,072 bytes. Disposal released all counted rows, components and screen references. These samples support a long-key retention fix, with comparable frame work.

Run `node --experimental-strip-types --test tests/tui-visible-width.test.ts tests/tui-alt-overlay-selection-allocation.test.ts`, `npm run bench:tui-frame-allocations` and `npm run test:hot`.
