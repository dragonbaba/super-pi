# Provider disconnect recovery

On base `70c482c34`, a Codex 1012 after streaming enabled SSE for the session. The session retry also lost its in-memory turn routing scope. The failed response remained visible after successful recovery. In separate SDK fixtures, all 11 HTTP routes missed a stream reset and retried a 401 whose body mentioned timeout.

## Behavior and coverage

- A temporary Codex close before output may use SSE immediately. After output starts, the existing session backoff owns retries. The official route keeps the turn scope and budget clock, sends a full request on a fresh socket and resumes incremental requests on success. Repeated disconnects use SSE for the rest of the turn. The next prompt clears turn routing. The journal retains the original error and links an adjacent dispatched retry. Rebuilding the chat preserves partial text and the last unrecovered failure.
- HTTP coverage includes DeepSeek, OpenCode Go, OpenRouter, OpenAI Responses, Codex, Azure, Anthropic, Mistral, Google, Vertex and Pi Messages. Each distinguishes typed and text-only resets from 400, 401, 413 and exhausted quota. Bedrock uses a mocked SDK send with a wrapped socket failure, 403 and named throttling. Direct Responses releases sockets for 1012, 1008 and 1009. The final suite used synthetic credentials and local fixtures. During fixture setup an undici global override caused failed external WebSocket handshakes with synthetic credentials. The fixture now overrides fetch and asserts the local socket at dispatch.
- `npm run check` and `npm run build:offline` passed. The final 31-file Node run passed 572 tests, including cancellation, disabled/exhausted retries, compaction, worker settlement, dispatch, session append and TUI source invariants. The Windows AOT binary was busy at build time, so the run used Node. Worker retry budgets are unchanged.

Reproduce the focused cases after the offline build with `node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/codex-disconnect.test.ts tests/provider-disconnect.test.ts tests/provider-retry-policy.test.ts tests/swarm-worker.test.ts`.

Countdown cancellation must show the original failure once, both live and after reload. The UI now folds it only when the next assistant message starts during retry. The added live assertion reproduced the missing error before the change. All 119 affected session, UI and source-invariant tests passed with a fresh offline build and Bun AOT.

## Transport comparison

A separate 13-run synthetic session check covered uninterrupted, pre-output and mid-stream disconnects across four workloads plus repeated failure with one retry. Eight paired runs on the candidate compared automatic recovery with forced SSE after the third request dropped. Each pair had identical retry input, tool definitions and completed effects. Seven tool calls ran once each in the long cases and two in the short case. The long cases sent five deltas after reconnect. Counts sum the same-turn retry and remaining requests at send time, using UTF-8 WebSocket payload bytes or compressed HTTP body bytes. They exclude headers, framing, TLS and the next user prompt.

| Synthetic history | Requests | Forced SSE bytes | Automatic bytes |
| --- | ---: | ---: | ---: |
| 8,000 space-separated digests | 6 | 1,707,958 | 628,279 |
| Same data as a synthetic compaction item | 6 | 2,392,011 | 801,662 |
| Repeated text | 6 | 59,846 | 628,267 |
| Digest history, final response only | 1 | 284,620 | 542,734 |

Compression can outweigh continuation savings. These measurements establish neither server cache reuse nor a token or latency reduction.

## Hot paths

Same Windows x64 host, Node 26.13.0, base and candidate, one run each. The prompt owns one retry holder. Routing is weakly keyed. Error presentation work occurs on failures and journal rebuild. Settlement drops the candidate reference and transport disposal returned all counters to zero. No new callback, Promise, controller or wrapper per normal delta, update or frame.

| Workload | CPU p50 / p95 µs, base → candidate | Sampled bytes per item | GC heap delta bytes |
| --- | --- | --- | --- |
| Message × 10,000 | 0.019 / 0.054 → 0.018 / 0.026 | 2 → 2 | −58,280 → −58,224 |
| Tool × 10,000 | 0.134 / 0.245 → 0.138 / 0.161 | 0 → 0 | 8,968 → 8,536 |
| Coalesced × 10,000 | 0.563 / 1.023 → 0.571 / 1.011 | 518 → 532 | 321,096 → 462,712 |
| Write queue × 4,000 | 0.600 / 1.200 → 0.600 / 1.200 | 203 → 208 | 129,256 → 129,808 |
| Frame × 3,000 | 30.0 / 45.0 → 28.5 / 39.9 | 11,069 → 11,054 | 1,735,112 → 1,700,408 after disposal |

Frame peak RSS went from 108,900,352 to 110,796,800 bytes. The main sampled sites remained layoutComponent and renderComponentsViewport for frames, next and scheduleFlush for coalescing. The latter retained more heap in this sample. Both runs delivered one coalesced snapshot and the correct final updates with zero built-in listener Promises or rejection observers per update. All frames were written, pending and active bytes cleared, and all tracked frame references reached zero after disposal.

Six real component cases each rendered 3,000 updates with zero new spacer, text, Markdown and slot objects in the measured counters. Spacers returned to zero. Candidate p95 ranged from 10.87 to 18.57 µs. Mixed text/tools rose from 10.48 to 11.85 µs and JSON from 14.30 to 15.76 µs. The maximum sampled bytes per update across cases went from 9,045 to 8,860. Timing and sampled allocations vary by workload.

Repeating the four workloads with cancellation handling kept the deterministic counters above. Message and tool p95 were 0.028 and 0.147 µs. Queue p95 rose to 1.4 µs with 219 sampled bytes per frame. Frame p95 was 40.1 µs with 11,125 sampled bytes per frame, 105,091,072 bytes peak RSS and 1,715,808 bytes post-disposal heap delta. Coalesced heap delta was 452,856 bytes. The main frame and coalescing sites remained the same. Component p95 ranged from 10.27 to 17.89 µs.

Run each benchmark with `node --expose-gc --experimental-strip-types` followed by the corresponding entry.

- `scripts/bench/tui-session-event-allocations.ts --updates 10000`
- `scripts/bench/tui-frame-queue-allocations.ts --frames 4000`
- `scripts/bench/tui-frame-allocations.ts --frames 3000`
- `scripts/bench/tui-real-leaf-allocations.ts --updates 3000`
