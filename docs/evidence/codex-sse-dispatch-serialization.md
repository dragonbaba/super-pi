# Codex SSE dispatch serialization

The SSE transport previously serialized the full request again after a response and hashed the input even for a stateless request with no observer. It now hashes the serialized outbound JSON when a consumer exists, captures the request fields after compression headers are set, and retains only the digests needed after dispatch. Session continuation still hashes the input and successful response items. Observers receive a successful dispatch only. Tool order and sorted identity hashes share one request-local identifier array.

Each Windows fixture sent 24 successful offline SSE requests with 1 MiB of synthetic text through the transport owner. The table gives before/after pairs. Heap figures are bytes above each run's baseline. CPU and heap are single-run samples.

| Mode | Compressed bytes sent | Full body serializations | Full input serializations | CPU ms | Sampled peak heap | Post-GC heap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Stateless | 6384 / 6384 | 48 / 24 | 24 / 0 | 155 / 109 | 28151392 / 3086656 | 426304 / 434816 |
| Observer only | 6384 / 6384 | 48 / 24 | 24 / 0 | 156 / 109 | 32212456 / 2397032 | 49480 / 65088 |
| Session | 6864 / 6864 | 48 / 24 | 24 / 24 | 187 / 156 | 32242520 / 25802072 | 29976 / 57480 |

Both observer runs delivered 24 observations. Each mode released all 24 request bodies. The standard transport allocation benchmark released 36/36 tracked objects with zero remaining listeners. Request preparation and successful settlement own the digest work. There are no new per-delta allocations.

Run `node --experimental-strip-types --test tests/codex-request-body.test.ts tests/effective-dispatch.test.ts tests/codex-transport-owner.test.ts tests/request-image-budget-hot-paths.test.ts` and `node --expose-gc --experimental-strip-types scripts/bench/codex-request-body.ts`.
