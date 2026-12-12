# GPT-6.3 Astra agent modes

The native ChatGPT profile stopped at max. The session picker, CLI and settings now resolve Persistent separately from standard provider levels. Each persistent step uses disabled effort, a clock and a renewable deadline. A serialized assistant retains only the numeric deadline in addition to its existing timestamp and effort.

Three synthetic single-word responses on the signed-in subscription reported 0, 4,224 and 4,352 cache-read tokens. The third followed a WebSocket delta compaction. No long-running subscription test was performed. Offline tests exercise a forced reconnect, artifact replay, session selection and the 12-hour renewal boundary with a simulated clock.

Reproduce offline with `npm run build:offline`, `node --test tests/codex-request-body.test.ts tests/model-resolution-compat.test.ts tests/provider-contract/mid-conversation-effort.contract.test.ts` and `node --expose-gc scripts/bench/codex-request-body.ts`. The unchanged ordinary WebSocket fixture sent a 343-byte continuation, released all 36 tracked objects and retained zero listeners. No per-delta work was added.
