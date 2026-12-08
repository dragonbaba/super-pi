# Claude reasoning details across Chat Completions turns

A two-request SDK fixture returned two signed thinking blocks, including one with empty text. The second POST lost both signatures before this change. The adapter now collects ordered provider details during streaming and publishes them when the assistant message completes. A model, API or provider change clears the metadata. A journal containing only an encrypted tool signature still uses the original fallback.

The contract tests use captured HTTP bodies, mock SSE and a session journal. A paid endpoint was not exercised. Run `node --test tests/provider-contract/completions-reasoning-details.contract.test.ts` after the offline build. Run `node --expose-gc scripts/bench/provider-tool-args.ts --chat` for the streaming allocation counters. The 130, 258 and 514 delta cases each parsed arguments once and released their scratch buffers.

The stream indexes reasoning blocks by provider index and ID so interleaved text and signature fragments settle on the original block. Only the ordered blocks enter the session. All seven contract cases lost or split the signature on the previous adjacency-based implementation.

On a 20-request, 1,000-delta workload with equal visible output and no signed details, CPU time was 828 ms before and 1,110 ms after. Sampled peak heap above baseline was 5.19 MB and 1.49 MB respectively. The signed case used 907 ms CPU and 6.29 MB above baseline after the fix. Its previous output lost the signatures, so the timings cannot establish a speedup. All 20 tracked message owners were released after GC in each run.
