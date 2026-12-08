# Prefilled dialog editing

A newly prefilled Input containing `son` inserted `net` at the start. Clearing a login field also left the prior undo, kill and incomplete paste state attached to the next field. Programmatic prefill now places the cursor at the end or at the caller's specified offset, and starts a fresh edit history. Menu paste sanitization remains part of its originating edit.

On Windows / Node 26.13, a 20,000-render comparison of the previous build and candidate at width 40 with an explicit matching cursor produced 20,000 rows and 1,280,000 UTF-16 code units on both. Sampled peak heap above baseline was 2,319,216 / 2,538,352 bytes, post-GC delta 336,840 / 180,304 bytes and CPU 61 / 78 ms in that run. Render code is unchanged. Resetting the input left zero undo snapshots and a weak reference to the old snapshot cleared after GC. The terminal input lifecycle benchmark processed 100,000 events with zero per-event promises or callback identity changes and zero retained listeners or timers.

Run `node --test tests/input-prefill.test.ts tests/tui-cursor-display.test.ts tests/allocation-cleanup-hot-paths.test.ts` and `npm run bench:tui-input-lifecycle` after the offline build.
