# Foreground color in Markdown quotations

The dark theme reset the foreground after a list bullet and applied the message text color inside quoted HTML and display math. The regression reads the effective ANSI foreground at the affected text in the actual renderer, including a nested list and a narrow viewport. The bullet keeps its own color and the following paragraph returns to the message foreground.

Quoted block children now receive their parent's text style. Lists restore its prefix after the marker and display math walks newlines without building an intermediate array. The stable-frame cache and ownership of styles are unchanged.

On the same Windows machine, 1,000 invalidated renders in each implementation produced 7,000 visible rows. All 20,000 stable reads returned the original row array. The quote component was collectible after invalidation and release in both runs. Dirty-render p95 was 0.0633 and 0.0627 ms. The alternate-screen allocation probe measured 9,363 and 9,356 sampled bytes per frame, with peak RSS of 145.5 and 145.2 MB. Both runs retained zero counted rendering references after disposal. The measurements are regression checks.

Run `node --test tests/markdown-quoted-colors.test.ts tests/tui-complex-markdown.test.ts tests/tui-hot-paths.test.ts` and `node --expose-gc scripts/bench/tui-frame-allocations.ts --lifecycle-cycles 3`.
