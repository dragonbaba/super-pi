# Cache-read reporting in Chat Completions

A compatible provider may omit both cache-read fields in a usage event. Session totals previously counted the associated prompt tokens as measured misses. The adapter now carries cache-read provenance from standard or legacy usage fields, including an explicit zero. A later partial event can keep a measured read for the same prompt total when the read still fits.

The offline provider stream regression combines three 1,000-token prompts, one reporting 900 hits, one omitting metering and one reporting zero. The measured denominator is 2,000 and the unreported input is 1,000. Both chunk and choice usage, compatible cumulative frames and a changed prompt total are covered.

Run `node --experimental-strip-types --test tests/moonshot-long-cache-usage.test.ts tests/cache-overlap.test.ts`. The AST regression checks the two existing usage/cost allocation sites and excludes new callbacks and wrappers. On the same Windows machine, an offline 60-request, 7,680-delta fixture sampled 63/47 ms CPU, 8,560,992/8,995,064 bytes peak heap above baseline and 10,664/7,976 bytes after GC before/after. Neither run retained a result. These single-run samples establish workload coverage, not a speedup.
