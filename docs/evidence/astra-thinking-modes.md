# GPT-6.3 Astra agent modes

## Reading the measurements

All four signed-in captures used the built-in `openai-codex/gpt-6.3-astra` route. Their timestamps are local file write times in UTC. A separate attempt to inspect the upstream CLI request failed with HTTP 502. The [mode comparison](../model-capabilities.md#gpt-63-astra-agent-modes) uses upstream source and Super Pi observations. It cannot establish identical CLI requests.

Each successful `--live` run writes a new, redacted JSON line under `.task-tmp/astra-live-<UTC>-<unique>/` and prints its relative path and SHA-256 on stderr. Only the validated summary goes to stdout. Missing cache usage is null and reported zero is 0. Keep the candidate, checks, table and digest here before retiring the corresponding task directory. Never retain login data, message contents or response IDs.

Run `node --test tests/astra-evidence.test.ts` offline. It rebuilds the compact UTF-8 JSON lines with one trailing LF from the tables and checks their SHA-256 values. This catches transcription drift. A digest cannot authenticate the service or establish that later builds produced these counts.

The session picker, CLI and settings resolve Persistent separately from standard provider levels. Each Persistent step uses disabled effort, a clock and a renewable deadline. The journal records the deadline and whether the step inherited an existing policy. Replaying a suffix restores the policy if its original step was compacted away.

The previous fixed 12-hour grid gave a worker returning at hour 23 only 13 hours of guidance. A simulated clock now verifies deadlines at hours 24, 47, 47 and 59 for requests at hours 0, 23, 24 and 35. A tool result at hour 24 gets a clock reminder alone. A three-step reconnect fixture replays one task policy and two clock updates. Run `node --test tests/astra-mode-lifecycle.test.ts tests/codex-request-body.test.ts`.

## Persistent with a shared task budget

On 2026-12-13 at 08:48:08 UTC the built candidate `c27f1d184599bb5890bc738ed405376393c14a7d` ran `node scripts/bench/astra-continuation.ts --live`. Previously, a trailing developer note hid the current step from metadata collection and remote history replacement. The probe now shares a task anchor across three synthetic user inputs, checks the same deadline on every reply, and verifies the serialized WebSocket sends. The Persistent column counts the current mode item. Turn one sent the policy and clock, turn two only the clock. After native delta compaction, turn three restored the full policy before the appended note. All three replies echoed a fresh code. This short run did not cross the 12-hour boundary.

| Turn | WebSocket request | User | Persistent | Exact echo | Uncached input | Cache read | Output |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: |
| 1 | Full | 1 | 1 | Yes | 4,324 | 0 | 9 |
| 2 | Delta | 1 | 1 | Yes | 179 | 4,224 | 9 |
| 3 | Delta after native compaction | 1 | 1 | Yes | 385 | 4,352 | 8 |

SHA-256 `49bfa311479c9815d814ca5777fdc3fdc2d738f82eb3ed21d337022c56fa6f8f`

## Ultra with allowed tools

On 2026-12-13 at 08:48:27 UTC the same built candidate `c27f1d184599bb5890bc738ed405376393c14a7d` ran `node scripts/bench/astra-ultra.ts --live`. Both parent requests restricted the tool choice to the available subagent function with `allowed_tools` in auto mode. The result step appended a developer note. The parent explicitly requested one read-only scout and returned the separate tool-free inference's code. This covers directed delegation. The scripted child did not launch a local process. Forced function selection, required mode, exclusion, deferred tools, removal and multiple appended notes have offline coverage.

Scout calls 1, exact echo Yes.

| Request | Effort | Ultra guidance | Uncached input | Cache read | Output |
| --- | --- | --- | ---: | ---: | ---: |
| Parent call | xhigh | Yes | 1,318 | 0 | 96 |
| Isolated child | xhigh | No | 106 | 0 | 46 |
| Parent answer | xhigh | Yes | 354 | 1,152 | 9 |

SHA-256 `5376dc4692acd352bdaf6872f29d0a7b1a08b3d13a81b07b79a0c046e5f0f221`

The two current runs wrote their summaries during the probes. The earlier measurements below predate automatic recording. Their digests were calculated later from retained summaries. Rerunning today's probes exercises the updated workloads above.

## Persistent continuation

Correction to #445. The original probe took the last input item as the new user message. Persistent had already appended a developer instruction. The history patch appended it again. The third delta contained two mode instructions and no user. The fixed reply READY could still pass. Discard the third 4,352-token observation as evidence of correct continuation. The earlier 0 and 4,224 values are historical reports without retained response logs.

The replacement probe converts the actual user through the production journal helper. It checks serialized WebSocket frames, requires a native delta compaction and verifies an unpredictable user-only code in each reply. The offline fixture also returns READY in the third turn and requires rejection. Run `node --test tests/astra-continuation.test.ts` after the offline build. The optional `node scripts/bench/astra-continuation.ts --live` uses the built-in ChatGPT login and consumes subscription quota. It prints only a summary. Missing cache data is reported as null.

Signed-in synthetic rerun on the local #448 candidate based on `92ea47da1` at 2026-12-13 06:14:42 UTC, before the policy and clock split. The glossary contained 320 lines. Native WebSocket delta compaction ran between turns two and three.

| Turn | WebSocket request | User | Persistent | Exact echo | Uncached input | Cache read | Output |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: |
| 1 | Full | 1 | 1 | Yes | 4,286 | 0 | 22 |
| 2 | Delta | 1 | 1 | Yes | 185 | 4,224 | 20 |
| 3 | Delta after native compaction | 1 | 1 | Yes | 409 | 4,352 | 9 |

SHA-256 `2f994dcaadb7aa0cdde81ebf32396625922fe6aab0341598810dcef2a1c4ed63`

This measures a short transport exchange. It does not establish long-term retention or a guaranteed hit count. Offline tests also exercise a forced reconnect, artifact replay, session selection and the 12-hour renewal boundary with a simulated clock.

## Ultra and session behavior

The #446 no-tool probe measured xhigh only. Its reported 0 and 4,096 cache reads lack retained response logs and did not exercise the Ultra prompt. A payload hook could also remove the tool while leaving the prompt enabled. The final tool check now drops the current guidance if delegation is unavailable. Offline tests cover removal, deferred loading, forced tool choice, preserved hook notes, subsequent reactivation, tool result pairing and rejection of writable probe work.

The signed-in synthetic probe on the local #450 candidate based on `e86089249` at 2026-12-13 06:41:55 UTC exposed the Super Pi schema and explicitly requested one read-only scout call. An isolated tool-free xhigh inference received a random code after the call. The parent returned that code after consuming the matching tool result. This tests directed delegation and result recovery. It does not measure spontaneous delegation quality, the local child launcher or Codex CLI teams. Later forced-choice and appended-note handling was tested offline.

Scout calls 1, exact echo Yes.

| Request | Effort | Ultra guidance | Uncached input | Cache read | Output |
| --- | --- | --- | ---: | ---: | ---: |
| Parent call | xhigh | Yes | 1,318 | 0 | 81 |
| Isolated child | xhigh | No | 90 | 0 | 40 |
| Parent answer | xhigh | Yes | 328 | 1,152 | 20 |

SHA-256 `374918aa6dbe7c6a5ec1b9bd2f3727ca6a0c13585af13f8f20cb0eb00354499e`

Run `node --test tests/astra-ultra.test.ts tests/codex-request-body.test.ts tests/cache-overlap.test.ts tests/subagent-management.test.ts` offline after building. Local process fixtures check read-only child assignments and effort inheritance separately. The optional `node scripts/bench/astra-ultra.ts --live` uses subscription quota for three synthetic inferences and prints a redacted summary.

A steer used to restart the deadline. A deterministic clock now verifies identical anchors through steering and an in-run background notice, then a fresh anchor on a new task. Goal tests cover pending work, a single continuation, abort, resume and budget exhaustion. The statusline identifies both modes. The on-demand branch report separates parent response duration and consumption from child work.

Reproduce offline with `npm run build:offline`, `node --test tests/astra-mode-lifecycle.test.ts tests/statusline-host-compatibility.test.ts tests/cache-overlap.test.ts tests/codex-request-body.test.ts tests/model-resolution-compat.test.ts tests/subagent-management.test.ts tests/provider-contract/mid-conversation-effort.contract.test.ts` and `node --expose-gc scripts/bench/codex-request-body.ts`. The ordinary WebSocket fixture in #447 sent a 343-byte continuation, released all 36 tracked objects and retained zero listeners. One run recorded a p95 of 21.3 ms per pair, with repeats at 4.77–6.01 ms. These measurements support no timing improvement claim.
