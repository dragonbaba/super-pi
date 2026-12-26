# Model profiles and capability manifests

Every model published by `ModelRuntime` carries metadata describing where its profile came from and which optional provider features may be sent on the wire.

## Profile sources

| Source | Meaning |
| --- | --- |
| `built-in` | Versioned model data shipped with Super Pi. |
| `provider-catalog` | Model data returned by a provider or restored from its catalog cache. |
| `explicit-custom` | A model declared through `models.json` or an extension provider registration. |
| `conservative-fallback` | An unknown model ID using only the provider's unambiguous API adapter identity. |

`costKnown=false` distinguishes unknown pricing from a genuinely free model. Numeric cost fields remain zero for compatibility with existing accounting code, but consumers should display the price as unknown.

DeepSeek, OpenCode Go and OpenCode Zen use the bundled provider snapshot offline. A newer complete remote catalog supersedes that snapshot, including removals. An older cached catalog cannot restore retired entries. Explicit `models.json` definitions are still available for custom endpoints. The OpenCode generator gets model IDs, API routes, modalities and limits from the corresponding provider model list. It uses models.dev for pricing and thinking metadata. Zen free-tier chat models are only available from the OpenCode client. [OpenCode Go catalog](https://opencode.ai/docs/console/go/#models) · [OpenCode Console catalog](https://opencode.ai/docs/console/models/#model-list)

The shared `openai-codex` picker excludes retired ChatGPT-sign-in models and legacy models marked hidden by the current Codex catalog. Account-level access can vary by plan and workspace. The `openai` provider uses the separate API model lifecycle. [Codex models](https://learn.chatgpt.com/docs/models?surface=cli) · [OpenAI API deprecations](https://developers.openai.com/api/docs/deprecations)

For GPT-6.3 Astra, use a provider-qualified ID when both providers are authenticated.

| Selection | Context tokens | Reasoning in Super Pi |
| --- | --- | --- |
| `--model openai-codex/gpt-6.3-astra` with [ChatGPT sign-in](https://learn.chatgpt.com/docs/models?surface=cli) | 272,000 by default, configurable up to 872,000 | Fixed levels through max, Ultra and Persistent |
| `--model openai/gpt-6.3-astra` with an [OpenAI API key](https://developers.openai.com/api/docs/models/gpt-6.3-astra) | 1,050,000 | Low, medium, high, xhigh and max |

The default sign-in model remains GPT-6.2 Sol. To opt in to a larger Astra window in Super Pi, set `providers.openai-codex.modelOverrides["gpt-6.3-astra"].contextWindow` in `models.json`. The model list shows the active window and a larger published maximum when available. Check your account's limits before increasing the window. Both profiles use published API rates for cost estimates, including the long-context tier above 272,000 input tokens.

The catalog's `publishedLimits` records provider specifications. For [audio input](https://developers.openai.com/api/docs/guides/audio-understanding), check `acceptsAudio(model, "user")` or `acceptsAudio(model, "toolResult")` against the resolved endpoint. Both built-in Astra profiles accept typed user WAV blocks. Only ChatGPT sign-in accepts audio in function and CodeMode results. The legacy RPC protocol still advertises text and images. Pasting a path keeps it as text.

Use a mono or stereo 16-bit PCM WAV with an accurate `durationSeconds`. The final request check verifies route, projected audio and size after payload hooks. Each clip can span up to 20 minutes with a data URL of at most 50 MiB. The local 64 MiB reservation counts each WAV or its 24 kHz mono PCM equivalent, whichever is larger. Actual service decoding can differ. Shorten the clip or compact the conversation if it exceeds the budget. A rejected request leaves the original history intact. On the next request, explicit audio refusals on the same provider, API and model turn earlier clips into notices. New clips remain eligible.

Compaction checkpoints retain source labels and time ranges. The subscription transport can send deltas after verifying the complete projected prefix. The API extension uses full input for histories containing audio because its continuation stores only a message count. See [request verification](evidence/astra-audio-requests.md).

For local media, see the current `read_media` examples for [audio](codemode.md#音频引用) and [video clips](codemode.md#视频片段). The [original design](astra-media-design.md) records the pre-implementation assumptions.

### GPT-6.3 Astra agent modes

For the built-in ChatGPT route, choose `/thinking ultra` or `/thinking persistent` (∞). CLI equivalents are `--thinking ultra` and `--thinking persistent`. Super Pi remembers the selection in the session. The per-model settings picker can save it for future sessions. Other models keep their normal choices. Agent modes sit above the standard provider effort levels.

Ultra uses `xhigh` with Super Pi's own proactive delegation prompt and subagent scheduler. It draws on [Codex's delegation policy](https://github.com/openai/codex/blob/48056df0e4609ead93c7224c0a0d15f8aa107ecb/codex-rs/core/src/session/multi_agents.rs). Codex CLI team roles, forked turns and messaging channels are separate runtime features. When the top-level `subagent` tool is available, the model can delegate independent work. It may do a simple task itself. A payload hook that removes, defers or disables this tool also suppresses the current delegation prompt. Existing authorizations, task limits, cancellation and explicit child assignments apply. Children inherit ordinary `xhigh` by default. Each delegated task can consume additional quota.

Persistent uses a Super Pi task instruction and a UTC reminder on the ChatGPT route. A new task starts a 24-hour budget. At the first step at least 12 hours after the last start, a fresh 24 hours runs from that step, including after a long pause. Steering keeps the task budget. Tool steps send the clock and deadline alone while the same policy remains in history. A new budget or a history that lost the policy gets the full instruction. The ordinary tool loop stops on completion, interruption or a blocker. The budget is guidance. Long tasks can use more quota. Permissions and cancellation still apply. Summaries and children use ordinary high effort unless explicitly overridden.

Payload hooks may append developer notes after either mode. Remote history replacement preserves those notes in order. The journal records the effective mode, including whether compaction restored a full Persistent policy. For [allowed tools](https://developers.openai.com/api/docs/guides/function-calling), Ultra requires the subagent function in both the allowed list and the immediately callable tools.

Steering the current task keeps its original budget. A queued user follow-up starts a new budget. Background completion notices within the current run keep the existing clock. With `/goal`, the goal controller still owns continuation, pause, explicit resume and token limits. A renewable deadline cannot replenish an exhausted goal budget.

The thinking segment shows **Ultra** or **∞ Persistent**. Open `/session-status` for current-branch parent steps, cumulative model response time, input, cached input and output tokens. Tool execution, idle time and separate child requests are excluded from that time. Ultra shows steps offering delegation and the number of `subagent` calls requested on those steps. A batch counts as one call. A request can be rejected before launch. Ordinary xhigh replies, cancelled steps, errors and old records without mode metadata are excluded.

The [Codex effort resolver](https://github.com/openai/codex/blob/48056df0e4609ead93c7224c0a0d15f8aa107ecb/codex-rs/protocol/src/openai_models/reasoning_effort.rs) maps Persistent to `disabled`. Super Pi follows the [renewal timing](https://github.com/openai/codex/blob/48056df0e4609ead93c7224c0a0d15f8aa107ecb/codex-rs/core/src/session/time_reminder.rs#L265-L275) with its own instructions, per-step time reminders and tools. It does not install the Codex CLI world-state engine, clock tool or asynchronous user messaging channel. See [mode verification](evidence/astra-thinking-modes.md). Cache reads depend on the service.

Online startup and the model picker check configured providers when their last successful check is at least an hour old. A failed request keeps the last usable snapshot and remains eligible for retry. `superpi update --models` forces a check, including public catalogs for providers without inference credentials. A partial failure returns an error and keeps the last usable catalog for each failing provider.

The [catalog freshness workflow](../.github/workflows/model-catalog-freshness.yml) compares bundled IDs with live generator inputs every six hours on the default branch. Its job summary lists added and missing IDs and its artifact contains the candidate catalogs for review. The published Pi feed, plan and regional APIs, and offline builds can have different update times. Use the provider's account-specific directory when checking access for a particular project or plan.

## Capability Manifest V1

`ModelCapabilitiesV1` records input modalities, serial/parallel tool behavior, strict schemas, streamed arguments, reasoning style, signature round-trip, prompt-cache mode, previous-response continuation, WebSocket continuation, deferred tools, remote compaction, and token limits.

Every manifest crosses `normalizeModelCapabilitiesV1()`: the complete V1 shape and cross-field invariants are validated, cloned, and deeply frozen. Input modalities, reasoning availability, context limits, and output limits must agree with the final legacy model fields. Invalid explicit custom manifests are rejected. Invalid provider-catalog cache manifests are discarded, safely rederived from catalog fields, and diagnosed.

The manifest is the gate for optional provider fields. Legacy model fields and `compat` settings are used to derive manifests for existing catalogs. Provider adapters may enrich built-in or catalog models with provider-owned facts such as Gemini/Mistral strict-schema support or the provider's reasoning mechanism; adapter request assembly does not infer those facts again from model IDs. An explicit custom model may provide the complete `capabilities` object in `models.json` or extension registration. Capability-affecting overlays without an explicit manifest rederive one from the final overlaid model, and provider/config/extension overlays carry `explicit-custom` provenance.

Provider-owned enrichment runs at every model ingress: shipped models, provider fetch callbacks, remote catalog fetches, offline catalog restoration, and the final OAuth/extension result. Catalog storage is revisioned raw provider data. Provider-supplied `capabilities`, `costKnown`, and thinking maps remain raw catalog facts across restart, while host-owned provenance, diagnostics, and enrichment markers are removed. `Models` is the sole normalization owner. Providers explicitly flag pre-revision runtime-profile caches for migration; only that migration path strips locally derived manifests before the current provider profiler rebuilds them.

OpenAI-compatible request assembly applies defaults, merges only non-structural generation keys from `samplingParams`, runs independent capability gates, then invokes `onPayload`. Messages/input/instructions/system fields, snake-case and camel-case tool controls, web-search controls, reasoning/thinking, previous-response continuation, strict-schema controls, and cache protocol aliases are never accepted from `samplingParams`. Chat and Responses share one capability-controlled reserved set and add only their protocol-specific fields. `onPayload` is the only explicit final wire override and may deliberately replace gated fields; effective dispatch observation records that final override without retaining original payload text.

The authority fields are independent: `parallelTools`, `strictToolSchema`, `previousResponseId`, prompt-cache retention, signature round-trip, and remote compaction are each enforced even when their parent feature is otherwise enabled. `reasoning.mode` selects the provider wire mechanism (`levels`, `budget`, or `adaptive`); model IDs participate only when provider profiles are constructed. `thoughtSignatureRoundTrip=false` strips same-model thinking, text, and tool signatures, and `remoteCompaction=false` prevents provider-native compaction calls.

Claude Chat Completions on OpenRouter and Bifrost preserve ordered `reasoning_details` for the next request to the same provider, API and model. The session journal retains the details across reloads. Older journals can still replay encrypted details attached to tool calls.

`streamedToolArguments` is observational metadata describing how tool-call arguments arrive in response streams. It is not a request gate and does not cause a protocol field to be sent.

## Conversation-local thinking effort

Supported GPT-6 Responses models on the official OpenAI, Codex and Copilot endpoints keep the first selected wire effort in the request and add a `configuration_update` when the level changes. Supported Claude models on Anthropic and Copilot use adaptive thinking and per-message effort markers. The assistant reply records the wire effort for history replay, including after a session reload. Older replies without that metadata keep their existing representation.

Set `compat.supportsMidConvoEffort` in the model definition to override endpoint detection for a compatible gateway. Copilot Claude models that support inline tool updates also retain the original tool declarations during discovery. Reported cache-read tokens still come from the provider response.

The direct Anthropic catalog includes Claude Opus 5.6 and Sonnet 5.6. Both support adaptive thinking at `low`, `medium`, `high`, `xhigh` and `max`. The simple API defaults to `medium` when the caller omits the effort. New catalog entries do not create third-party deployments.

For these models, a tool that prefers strict sampling can still run with its original schema when it contains [incompatible annotations](https://platform.claude.com/docs/en/build-with-claude/structured-outputs/schema-rules) such as `nullable` and `x-order`. The adapter discards the contents of a [failed schema response](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons#schema_enforcement_failed) and preserves usage. If the failed request used an active preferred strict tool, AgentSession can retry within its configured budget with preferred strict sampling disabled. Required strict tools retain their contract. A successful reply or the end of the retry sequence restores normal sampling. Completed tool results stay in the conversation.

The separate OpenAI public WebSocket transport in the server-compaction extension selects effort in each `response.create`. Its HTTP fallback and the Codex adapter preserve configuration updates when substituting remote history.

## Unknown models

Unknown IDs no longer copy an arbitrary sibling model. A fallback is created only when the provider has an explicit API or exactly one catalog API. It uses:

- text input and ordinary streaming only;
- 32,768 context tokens and 4,096 output tokens;
- unknown pricing;
- no tool calling, reasoning, image/audio input, parallel tools, strict schemas, prompt cache, previous-response continuation, WebSocket continuation, deferred tools, or remote compaction.

If a provider has multiple possible APIs, declare the model explicitly instead of relying on fallback inference. Requested thinking levels are warned and clamped when the selected profile does not support them.

When `toolCalling=false`, the coding-agent keeps the user's active-tool selection in session state but builds a tool-neutral default prompt and sends no effective tool definitions. Prior tool calls/results are converted to ordinary text messages without tool roles, call IDs, signatures, or synthetic tool-result protocol. Switching back to a tool-capable model reuses the preserved active-tool selection.

## Reasoning levels

The user-facing levels remain `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` for compatibility. The manifest classifies the adapter mechanism as `none`, `levels`, `budget`, or `adaptive`, and its `reasoning.levels` array is the single source of truth for CLI, AgentSession, and adapter clamping. `thinkingLevelMap` only maps an already-supported level to a provider wire value.

## Sampling by thinking level

Custom models, extension model definitions, and `models.json` `modelOverrides`
can set generation defaults for each effective Pi thinking level:

```json
{
  "samplingParams": { "temperature": 1, "top_p": 0.95 },
  "samplingParamsByThinkingLevel": {
    "off": { "temperature": 0.7, "top_p": 0.8 },
    "high": { "temperature": 0.6, "top_k": 20 }
  }
}
```

Keys are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`.
Unsupported levels are clamped using the capability manifest before lookup;
`thinkingLevelMap` provider aliases are not configuration keys. Missing levels
inherit the defaults. A non-reasoning model selects `off`.

For `openai-completions`, `openai-responses`, and `azure-openai-responses`, the
precedence per key is model `samplingParams`, the selected level, then request
`samplingParams`. Explicit zero and null values are preserved. Sampling keys
override named fields such as request `temperature`, as before. The structural
filter and capability gates still apply, with `onPayload` last. Other APIs
ignore these sampling records. Both `streamSimple` and direct `stream` support
the defaults; direct Responses requests with only `reasoningSummary` select
`medium` (subject to clamping).

`modelOverrides` remains the final configuration layer after model declarations,
extension replacement, and OAuth projection. It merges each level per key,
preserving other keys and levels. It does not change the existing model-source
replacement rules.

## Conformance backlog

Two non-blocking cases remain explicitly tracked:

1. Heterogeneous custom cache markers need boundary-policy binding. A future `cacheBindingHash`, or ordered `{ anchor, retentionHash, policyHash }` entries, should detect policy swaps between unchanged anchors. Multiple system blocks may need `system:<ordinal>` identities. This does not affect built-in cache policies, whose markers share one policy.
2. Cache-marker binding must preserve marker multiplicity and stable forward identities when history is appended; it must not regress to absolute message indexes or `Set`-based deduplication.

Kimi deferred-tool carriers are covered by the Phase 3 adapter conformance suite: tool definitions embedded in tool-only system messages contribute to effective tool identity without contaminating the instruction fingerprint.
