# @super-pi/provider-aware-compaction

Opt-in summary policies for Super Pi. Summary requests require a host that provides scoped dispatch through `session_before_compact.summarize`.

On current Super Pi hosts, this package registers a native compaction strategy. The host captures each matching strategy's model/configuration before execution: zero matches use the native summary, one match executes once, and overlapping matches cancel before either candidate performs authentication, request preview or summary dispatch. The host may already have resolved the active model's authentication snapshot. Explicit policy selection never grants cross-provider consent.

Legacy `session_before_compact` hooks have compatibility priority: their cancellation or custom result ends the operation before native strategy selection. Otherwise, selected strategy errors propagate; only an explicit `undefined` result requests native fallback. A legacy hook can still select a policy. When scoped dispatch is unavailable, the selected policy cancels before sending history.

## Opt-in policy presets

No presets are enabled by default. Installing this package, setting `SP_PORTABLE_COMPACTION_FALLBACK=1`, or granting cross-provider permission alone no longer activates model-specific rules. Existing users must explicitly choose the presets they want; configuration is not migrated automatically.

| Preset ID | Active model | Summary model | Policy |
|---|---|---|---|
| `claude-deepseek-fallback-v1` | `superapi-claude/*` | `deepseek/deepseek-flash` | Standalone summary with a preservation prompt and explicit project consent |
| `deepseek-self-preserve-v1` | `deepseek/deepseek-flash` | self | Original system/tools/message prefix replay plus one trailing compaction instruction; current mapped thinking level |
| `kimi-self-preserve-32k-v1` | `kimi-coding/k3-256k` | self | Standalone summary with a 32K reserve (up to 26,214 generated tokens) |

All other models—including xAI Grok and DeepSeek V4 Pro—are untouched.

A policy requires an authenticated target and a normally completed, nonempty text response. Cancellation, a failed hook, a branch change during dispatch, a truncated response or a tool call discards the attempt. File lists are appended only after validating the summary text. These presets do not match OpenAI/Codex remote compaction; a custom target that overlaps another native strategy causes an explicit conflict.

Only the superapi Claude policy routes the summarized history prefix to another provider. DeepSeek and Kimi remain same-provider.

## DeepSeek original-prefix replay

The host reconstructs the active branch using the most recent checkpoint. When a cut lands inside its retained messages, a checkpoint ID and an offset identify exactly which messages precede the cut. Reloading a session uses the same materialized history. A missing or stale boundary cancels the attempt.

For DeepSeek Flash self-compaction, the host reuses the session ID, current system prompt, model-visible tools and mapped thinking level. It appends one user instruction after the projected prefix and applies the normal cache retention setting, including `SP_CACHE_RETENTION=long`. Actual cache reuse depends on the target and deterministic context transformations.

Kimi and approved fallbacks receive standalone summary requests with `cacheRetention: "none"`. The request omits the active tool table, original system prompt, assistant thinking blocks and previous response ID. A null header value deletes the target header and never selects a different summary mode. Cross-provider authorization covers the visible conversation and any earlier summary needed to update the checkpoint.

Both paths use the target authentication snapshot and the host's tool-result budget, image settings, request hooks, retry settings and configured stream. Context hooks see the target model and `dryRun: true`. Context, header and payload hooks receive `purpose: "supplemental-summary"` and the attempt’s cancellation signal through `ctx.signal`. Summary requests have isolated image state and leave ordinary usage, continuation and tool budget tracking intact.

## Project data boundary

Cross-provider summarization is denied by default. A trusted project must explicitly opt in with `.sp/config/provider-aware-compaction.json`:

```json
{
  "policies": ["claude-deepseek-fallback-v1"],
  "allowCrossProviderSummary": true
}
```

When the Claude preset is enabled, missing, invalid, false, or untrusted project permission cancels its compaction fail-closed; it does not silently fall back to the known empty-summary path. This permission does not enable or disable the same-provider presets. A global `allowCrossProviderSummary` field grants no project permission. For an explicitly approved one-process run, set `SP_PORTABLE_COMPACTION_ALLOW_CROSS_PROVIDER=1`; set it to `0` for a process-wide denial.

## DeepSeek effort metadata

`~/.sp/agent/config/models.json` supplies the official V4 effort mapping via `modelOverrides`:

- Flash: `low→low`, `high→high`, `xhigh→high`, `max→max`
- Pro: `low/high→high`, `xhigh/max→max`
- `minimal` and `medium` are unsupported; Pi clamps a global `medium` selection upward to `high`

This package currently intercepts only V4 Flash because V4 Pro has not been benchmarked.

## Configuration

Set `policies` in `~/.sp/agent/config/provider-aware-compaction.json`, or in a trusted project's `.sp/config/provider-aware-compaction.json`. For example, to opt into Kimi self-compaction without granting any cross-provider permission:

```json
{ "policies": ["kimi-self-preserve-32k-v1"] }
```

The project `policies` field replaces the global field; omission inherits, while `[]` explicitly disables presets. Untrusted project policy files are not read. Missing files mean no configuration. Invalid JSON, unreadable files, non-array values, unknown IDs and duplicates are explicit configuration errors; they never restore the old automatic rules. Older hosts receive cancellation with a diagnostic rather than an exception that their hook runner might swallow.

Embedding callers can pass `options.policies` to `createProviderAwareCompactionExtension`; its validated primitive snapshot overrides files and is unaffected by later mutations of the caller's array. The full precedence is: master disable, explicit custom target, embedding presets, trusted project presets, global presets, then none. Files are read once per preparation and the chosen policy is fixed for that execution. Target/fallback environment values are captured when the extension factory is created; the data-sharing boundary is checked independently at execution.

- `SP_PORTABLE_COMPACTION_FALLBACK=0`: disable all extension policies (stock Pi compaction resumes).
- `SP_PORTABLE_COMPACTION_ALLOW_CROSS_PROVIDER=1`: explicitly approve cross-provider summarization for this process.
- `SP_PORTABLE_COMPACTION_ALLOW_CROSS_PROVIDER=0`: deny cross-provider summarization for this process.
- `SP_PORTABLE_COMPACTION_TARGET_PROVIDER`: replace preset selection with one explicit custom target provider.
- `SP_PORTABLE_COMPACTION_FALLBACK_MODEL`: custom fallback `provider/model`; default `deepseek/deepseek-flash`.

## Historical evidence

Retained 50K-token product-defaults pilots, 15 held-out questions:

- Opus 5 Pi default: empty summary; retained tail only, 5/15.
- Opus 5 → DeepSeek preservation fallback: 15/15.
- DeepSeek Flash High self-preservation, independent seed 302: 15/15.
- Kimi K3 256K default: 6/15.
- Kimi self-preservation at the default 13,107-token cap: 10/15.
- Kimi self-preservation with 32K reserve, independent seed 302: 15/15.
- Grok 4.5 native Pi compaction: 14/15; intentionally untouched.

These pilots establish feasibility and guardrails; they are not broad statistical claims. Reproducible artifacts are under `~/.sp/agent/experiments/cross-provider-compaction-baseline/`.

## Bounded fallback telemetry

On cancellation only, the extension best-effort appends `compaction-telemetry-v1` with the active model, policy enum, `cancelled` outcome, bounded reason enum, and producer version. These structured events remain in the Session; this package owns no telemetry database. Successful compactions remain recorded in Pi's persisted compaction entries. Telemetry append failures are swallowed and cannot weaken fail-closed behavior. Prompt/summary text, provider errors, URLs, headers, credentials, cache keys, and raw responses are never included.

## Verification

Run the following checks from the monorepo root.

```bash
node --test tests/provider-aware-policy-config.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
node --expose-gc scripts/bench/provider-request-preview.ts --provider-aware
```

The offline tests cover policy selection, repeated compaction across reload, target routing, cancellation and rejection. The benchmark measures ownership and release during policy selection with a synthetic summary callback. Live provider cache hits require separate measurement.

The version gate recognizes Super Pi 1.x and legacy 0.84.x. Scoped summary support is checked separately.
