# Session tree branch columns

A session with 256 successive forks used 256 indentation levels for a 513-row tree. The picker now displays each side subtree before the preferred continuation and resumes in the parent's column. Active-first branch jumps, selected entry IDs, folding and filtering use the visible parent/child relationships. This intentionally changes vertical row order at forks.

In three fresh paired Windows processes, each measured seven sweeps rendering all 513 selected IDs at width 80 with a one-row viewport. Each selected message was verified in the rendered frame. Median maximum indentation fell from 256 to 1 (two occupied columns). Median sweep wall time was 68.2 → 12.1 ms and CPU was 63 → 16 ms. Per-row prefix scratch arrays and copied ancestor gutter arrays were eliminated. WeakRefs to the list cleared after disposal and forced GC in all six runs. Median post-GC heap delta was 821 → 386 kB. Peak RSS growth from before construction was higher, 10.9 → 33.7 MiB, with considerable process variation; these runs establish no peak RSS saving.

Extended the existing tree regression with row order, width, active-child navigation, fold and hidden-parent assertions. The five filter goldens cover rendered text at 8, 40 and 100 columns. Removed assertions against retired internal gutter storage. Typecheck, the offline build (12/12), 19 targeted tests including the AST allocation invariant, and the frame allocation benchmark passed.

The tree-specific allocation probe uses V8 sampling at 4096 bytes, including collected objects. One paired run sampled 4.88 → 1.13 MB during construction and 55.90 → 5.25 MB during a separate 513-frame sweep. The JSON includes allocation sites, sweep CPU/wall medians, peak and post-GC memory, and asserts release. From the repository root run `node --expose-gc scripts/bench/session-tree-layout.mjs 0bde0744a` then `node --expose-gc scripts/bench/session-tree-layout.mjs` on the same machine.

Rerun `node --import tsx --expose-gc --test tests/allocation-cleanup-hot-paths.test.ts tests/tree-navigation-editable.test.ts tests/tui-dialog-key-decoding.test.ts` and `npm run bench:tui-frame-allocations`.
