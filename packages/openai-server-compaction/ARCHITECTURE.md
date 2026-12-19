# Architecture

This document is a compact map of how the extension works.

It is written for both human readers and code-reading agents that need to answer questions like:

- where is provider payload patching done?
- where is remote compaction called?
- where is state persisted vs cached?
- how do normal turns differ from post-compaction turns?

## Design goal

The package adds **OpenAI-native continuity** to Pi for supported OpenAI-compatible Responses models while still preserving Pi's normal local session semantics.

In practice, that means keeping two representations of context alive at once:

1. **Portable Pi representation**
   - normal Pi session JSONL entries
   - a readable text compaction summary
   - used for Pi features like resume, branch/tree operations, model switching, and non-OpenAI replay

2. **OpenAI-native representation**
   - for direct `openai/*`: `previous_response_id` for live continuation when safe
   - for supported backends: opaque replacement history returned by Responses compaction v2
   - used only for compatible future OpenAI/OpenAI Codex turns

## High-level flow

### Normal supported turn

1. The host checks automatic-compaction readiness and submitted media. With a candidate private checkpoint it resolves the route and final headers before context hooks. Ordinary requests without a candidate keep the existing hook order.
2. The runtime owner selects a committed checkpoint only for the same session, model and request scope. The host verifies the materialized prefix and submitted image projection before exposing only the suffix to context hooks. This suffix can be empty immediately after a tool turn. On a scope miss, hooks receive the full portable view. Both requests and authenticated previews run context hooks once and reject duplicate summaries or a stale selected checkpoint.
3. The host budgets the selected messages and projects media before the native Responses builder assigns deferred tools, emits the checkpoint and converts the suffix. A preview hands the same frozen headers to its compaction dispatch.
4. Payload hooks see full logical input. The generic extension patch can set store and context management. Azure always sends complete input without a previous ID.
5. Direct OpenAI WS and HTTP generate a previous ID and its suffix together only for a proven successful prefix. Private checkpoint replay and audio use full input.
6. The native Codex owner selects the final transport and validates the committed replacement after hooks. Socket reuse and previous-ID reuse are independent.
7. Successful ordinary replies establish the next continuation. Failed and cancelled replies do not advance it.
8. Both `response.completed` and `response.incomplete` are terminal WS events. Only `max_output_tokens` maps to `length`; content-filter and other incomplete reasons are safety/error stops and cannot trigger automatic continuation.

### Compaction turn

1. Pi decides to compact or receives an explicit compact command.
2. The host first handles legacy compaction overrides, then selects at most one matching native strategy. `src/index.ts` contributes its strategy through `registerCompactionStrategy`; older hosts retain the legacy hook path. Conflicting native strategies stop before candidate execution.
3. It requests Responses compaction v2 and, when configured, a **portable structured continuation checkpoint** whose required first field is the current user goal. GPT models finish the required summary first; other supported models may run both in parallel. Modern hosts own optional summary requests through `withSupplementalSummary`, including selected authentication, Fast/payload hooks, ordinary-state isolation and cancellation cleanup.
4. `src/remote-compaction.ts` takes the canonical host preview, appends a `compaction_trigger`, and streams the compaction response from the normal Responses endpoint. Only an explicit pre-output 400/404 unsupported-protocol response can retry through unary `/responses/compact`; ambiguous or post-output failures do not retry.
5. If remote compaction succeeds, the returned opaque replacement history is stored in:
   - `CompactionEntry.details.remoteCompaction`
6. Pi still keeps a text summary so the session remains understandable and portable. Empty portable output is treated as failure: the extension tries Pi's built-in compactor, then (for automatic compaction without arbitrary custom instructions) writes a bounded deterministic checkpoint containing the latest user request, recent assistant state, and previous checkpoint. It never substitutes a metadata-only compaction notice for task state.

### Post-compaction continuation

Codex immediately retires the old socket continuation on successful compaction, even if saving the checkpoint later fails. A committed replacement requires exactly one matching v2 item on both WS and SSE. The first ordinary request sends the replacement and new messages on the same healthy socket without a previous ID. It accepts current tools, instructions and reasoning settings. A later delta can name only a successful ordinary response. Reconnection or missing IDs require full input. A pre-output WS size rejection can fall back once when the actual HTTP upload is smaller.

Missing or ambiguous boundaries fail before sending. A rejected preview cannot arm a replacement. Direct Responses requests use native message and event conversion and check the final prefix after hooks. Changing the prefix disables incremental delivery. A caller-supplied previous ID is rejected.

`/provider-refresh` waits for the current agent to settle before touching transport state. It then clears the current session's live continuation/transport baseline and closes that session's WebSocket manager. It intentionally preserves Pi's session tree, persisted and reconstructed remote-compaction replay, observed request shape, and per-session configuration. Other sessions are keyed separately and remain untouched.

The command lives in `src/index.ts`, beside the lifecycle handlers that own the same state boundary; a standalone extension would not have safe access to the private WebSocket registry.

## Persisted state vs runtime state

### Persisted in Pi session history

Persisted state lives in the session JSONL file and survives reloads:

- normal Pi `message` entries
- Pi `compaction` entries
- `compaction.details.remoteCompaction`

The persisted `remoteCompaction` payload is the important bridge to Codex-style behavior. Version 2 contains retained user messages plus the opaque `compaction` item returned by Responses compaction v2. Version 1 represents unary `/responses/compact` output and is both readable for session compatibility and writable by the narrow unsupported-v2 fallback.

### Runtime-only state

Runtime-only state lives in memory and is rebuilt when needed:

- latest safe `responseId` for incremental continuation
- reconstructed remote compaction replay state for the active session
- active WebSocket session manager(s)
- trusted per-session configuration snapshot and duplicate-processing guards

This state is managed by:

- `src/state.ts`
- `src/openai-ws-stream.ts`
- `src/index.ts`

## Key modules

### `src/index.ts`

The orchestration layer.

Responsibilities:
- publish/revoke the runtime's direct Responses dispatch without re-registering the OpenAI Provider
- register `/provider-refresh` at the provider-state ownership boundary
- patch outgoing provider payloads
- hook into Pi compaction lifecycle
- merge local and remote compaction results
- reconstruct remote state on session start/tree/compaction
- clear ephemeral state on switch/fork/tree/model/shutdown

If you want to understand the extension as a whole, start here.

### `src/remote-compaction.ts`

The Codex-style compaction layer.

Responsibilities:
- consume host-built Responses input for the selected route
- call `POST /v1/responses` with a trailing `compaction_trigger`
- preserve the final canonical preview's `service_tier`, after the same payload hooks as ordinary requests; do not recompute it from Fast intent, cached observations, or response pricing
- retry once through unary `/v1/responses/compact` only for explicit pre-output unsupported-v2 errors
- parse the Responses SSE stream and validate the returned `compaction` item
- retain recent user messages using Pi's intentionally smaller 20K-token replay budget (Codex 0.149 uses a 64K retained budget)
- build portable text summaries
- rebuild replayable remote state from persisted compaction entries
- retain only committed replacement items and their budget estimate

This file is the core of the actual compaction-boundary behavior.

### `src/openai-ws-stream.ts`

The custom stream implementation.

Responsibilities:
- decide between WS path and HTTP fallback
- reuse a live WebSocket session when safe
- prove a matching replay prefix before sending a direct OpenAI delta over WebSocket or HTTP
- use the converter's final message index for unsigned text and exclude synthesized tool results from the reply proof
- preserve the current effort and its history through the native builder and record the effective effort after hooks
- report previous response ID use to the UI only after a successful delta
- replay remote compaction history when available
- translate OpenAI WS events into Pi assistant stream events/messages
- compute usage/cost information for the WS path

### `src/openai-ws-connection.ts`

A thin OpenAI Responses WebSocket client.

Responsibilities:
- connect/authenticate
- emit parsed events
- remember the latest completed or incomplete `response.id`
- reconnect defensively

### `src/openai.ts`

Shared provider-specific helpers.

Responsibilities:
- identify direct OpenAI vs Azure OpenAI vs OpenAI Codex models
- build stable model keys
- patch Responses payloads
- extract assistant `responseId`

### `src/config.ts`

Loads and normalizes configuration from:

- `~/.sp/agent/config/openai-server-compaction.json`
- trusted `${ctx.cwd}/.sp/config/openai-server-compaction.json`
- environment variables

### `src/state.ts`

`CompactionState` holds seven ephemeral maps per runtime owner, indexed by session ID. Reads return existing references. Final disposal clears all maps and rejects subsequent writes; revocation/drain clears only live continuation and transport state. Remote history and configuration survive a live refresh.

It does **not** persist remote compaction artifacts itself. Those live in Pi session entries.

### `src/custom-stream.ts`

Creates an explicit owner containing `CompactionState`, direct Responses connections, session queue tails and a bounded set of pending requests. The host captures a runtime dispatch token; disabled sessions publish no dispatch and retain their selected Provider. The stream uses the configuration snapshot captured at `session_start`; untrusted project configuration is not loaded.

Admission captures the cancellation epoch and registers pending work synchronously before queue execution. Revoke closes admission, aborts requests and closes sockets; drain joins connection creation, warmup, payload hooks, WS responses and HTTP fallback before clearing live state. A validated dispatch may resume only after drain; final disposal is terminal and publishes its shared operation before abort observers can reenter. Request-level abort subscriptions are explicitly released on settlement. No owner bookkeeping is added per delta.

The runtime binds this owner once to its execution boundary. Normal shutdown, replacement and reload join the same terminal cleanup with a bounded deadline; synchronous invalidation starts that cleanup as a fallback. These guarantees cover this package and direct Responses transport. The separate AI Codex transport cache and successful commitments still use session IDs and are not covered by the identical-ID isolation proof.

Model changes may originate inside a payload hook. That event revokes synchronously and starts owner-held cleanup without awaiting its containing request; request-shape caches are cleared after pending work settles. Cleanup failures remain sticky and are reported by later admission or final disposal. Other lifecycle callers still await drain.

### `src/stream-message-shared.ts`

Shared message constructors used by the stream path so generated assistant messages match what Pi expects.

## Safety model

The extension intentionally avoids reusing provider-native continuity blindly.

Important safety rules:

- remote replacement history is only reused for compatible OpenAI/OpenAI Codex Responses models
- post-checkpoint turns come from the current host view, with private item signatures scoped to their originating route
- live `previous_response_id` and observed request-shape state are cleared on key session/model lifecycle boundaries
- project-local config is read only through trusted `ctx.cwd`, never `process.cwd()`
- threshold continuation accepts only reliable `length`, is claimed once per compaction, and cannot recursively chain from its own hidden prompt
- HTTP fallback remains available if the WS path is unavailable or unsafe

## Why both local summary and remote compaction exist

A common question is: why not use only the OpenAI-native opaque artifact?

Because Pi still needs local, explicit state for:

- session tree and branch semantics
- readable/exportable session history
- reload/resume behavior that still makes sense outside one provider
- switching away from OpenAI-compatible models

So the package is intentionally hybrid:

- **Pi summary for portability and Pi semantics**
- **OpenAI opaque history for better continuity on compatible later turns**

## Testing strategy

### Runtime smoke

Current offline commands are maintained in [the package testing section](README.md#testing)
and run from the monorepo root. They exercise the actual adapter and lifecycle with
synthetic transport; this package has no standalone smoke npm script.

### Live end-to-end test

The former standalone RPC live test is not shipped in this checkout. Its intended
same-session, model-switch, fork and resume checks remain real-provider acceptance
requirements, not results proved by the offline contracts. No `test:live` npm
script is available here; real calls require separate authorization.

### Controlled native-vs-text benchmark

The reproducible benchmark, retained evidence, and standalone report live in the
source repository's [pinned benchmark directory](https://github.com/algal/pi-openai-server-compaction/tree/8a3de2f3b0c178fdd6f73f2f94172dfc3943e466/benchmarks/native-vs-text),
which is not shipped in the installed package.

## Suggested reading order

If you are new to the repo, read in this order:

1. `README.md`
2. `ARCHITECTURE.md`
3. `src/index.ts`
4. `src/remote-compaction.ts`
5. `src/openai-ws-stream.ts`
6. [Current offline contracts](README.md#testing)
