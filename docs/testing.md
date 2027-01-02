# Regression tests and optional measurements

Default Linux and Windows CI runs `npm ci`, `npm run build:offline`, then
`npm test -- --keep-going`, within the unchanged 30-minute job limit. The shared TypeScript
check runs once, on Linux shard 1. After the build, shard 1 on each OS runs
`npm run test:bench-gate` for deterministic stream, render and release counts. Both operating systems still compile and
exercise their actual runtime paths. Use `npm.cmd` on PowerShell 7 when
required by execution policy.

The [build runner](building.md) uses workspace dependency ordering and at most
two concurrent packages by default. Its `--jobs` option is separate from the
test runner's concurrency setting below; `npm run build:offline -- --jobs 1`
provides a serial build for diagnosis.

`node scripts/test.mjs --suite all --list` lists the deterministic
execution-unit order (of the selected shard, if any) without executing tests. Each file is discovered once and runs in a
bounded pool of `min(available CPUs, 8)` child processes; `--jobs N` or
`SP_TEST_JOBS=N` overrides the width, and `--jobs 1` restores serial execution.
Files with wall-clock pass conditions (`bash-running-responsiveness`,
`tool-lifecycle-postmerge`) run alone before the pool starts. In the pool,
known slow files start first so they do not extend the tail. `--shard i/n` or
`SP_TEST_SHARD=i/n` runs one part of a deterministic split: units are assigned
heaviest first to the least-loaded shard using approximate weights in the
runner, so the shards are disjoint and together cover every file once. CI runs Linux as 2 shards and Windows as 4 shards on separate
runners, each shard serially (`SP_TEST_JOBS=1`) because the two-core hosted
runners gain little from a pool. Type checking is not repeated on Windows. After
the first nonzero child exit or signal no new file starts, even if a slow output
consumer is still holding another file's log replay. Running files finish, and
the first failure's exit code is returned. Each child writes stdout and stderr
to a runner-owned log file, replayed to stdout with its END line. Parallel
output never interleaves, and the runner does not hold child output in memory.
`test:unit`, `test:hot` and `test:contract` partition that discovery for
focused work; they are not an additional validation chain before `npm test`.
Native MXC acceptance and longer allocation measurements remain opt-in.
The [portable performance gate](performance/README.md#portable-performance-gate)
checks real workloads without enforcing machine-dependent timings. The CI workflow uses
`--keep-going` to collect failures across the complete shard; local runs without
that option stop scheduling after the first failing file.

For a local change, use Node's existing exact-file test entry point, for example
`node --experimental-strip-types --test tests/file-mutation-v3.test.ts`.
Current rerun instructions must use tracked tests or scripts; `.task-tmp` holds
disposable per-run output and caches, not a prerequisite script installation.
Historical local provider probes remain explicitly separate from offline
regressions. The [Responses audit rerun entry](evidence/responses-claude-audit-2026-11-12.md#当前离线复跑入口)
maps the former one-off probes to maintained tests and creates a fresh task root.
Do not automatically run unit, hot,
contract and the full suite in succession, or repeat full suites just to wait
for remote CI/review. Start with the relevant small regression and expand only
for changed behavior or a diagnosed failure. Do not overlap local benchmarks
with normal development or unrelated work.

`npm run test:codemode-recovery` is an explicit R0 acceptance entry with retained
unresolved targets, not an additional green gate after `npm test`. Its three
`.regression.ts` files are outside default discovery; `controls.test.ts` remains
in the ordinary suite. See the [documentation fixes and frozen R0 targets](evidence/test-doc-cleanup-2026-11-14.md)
before changing assertions or promoting cases. Do not interpret a failure there
as evidence that the failing case is obsolete.

Every child gets private HOME, USERPROFILE, config, agent and session paths and
`SP_OFFLINE=1`. Its `TMPDIR`, `TMP` and `TEMP` point at one runner-owned
directory shared by the run's children, so jiti's tmpdir transpile cache stays
warm across files. Raw-result/interactive integration fixtures also retain their
empty temporary cwd. Other tests keep the repository cwd needed by source, build
and packaging checks. The runner removes only its own child directory after the
child closes, on success or failure, and the run directory when the run ends.
Retryable removal errors receive up to five retries with a 100ms linear backoff;
exhausted retries still fail. Output spills and abandoned fixture directories in
the run's temporary path leave with the run; no shared system-temp logs are
swept. Test fixtures must still register cleanup
before fallible initialization and release their directories in `finally` after
resource shutdown. Runner cleanup contains abrupt test exits; it does not
replace resource-lifecycle assertions. START/END lines identify the file,
elapsed milliseconds, exit code and signal.

## Consolidated coverage

- Retired v2 mutation executors no longer run through copied test producers:
  13 MXC cases and four native batch/owner cases were removed with both copied
  execution fixtures. Historical v1/v2 receipt parsing remains covered by the
  dedicated receipt/recovery fixtures. Current creation/publication faults,
  queue ownership, partial outcomes and no replay use the production v3 owners.
- The default native v3 effect test uses 70 targets to cross inline and page
  boundaries. The 2,000-row metadata protocol tests remain small and retain
  the 17/513/2,000 boundaries. The four-operation 2,000-target sampler,
  50,000-file tree probe and real MXC stress acceptance are outside `tests/`.
- The 36-session task-cost matrix and 15-session context-cost matrix moved to
  `scripts/bench/`; their measurements are no longer repeated in ordinary CI.
  The obsolete 17-item rejection and the duplicate legacy combined matrix were
  removed. Current whole-call preflight and actual SDK changes/reopen behavior
  remain in focused production-path regressions.

The following are manual measurements, not a required local test chain:

| Command | Workload |
| --- | --- |
| `npm run bench:file-mutations` | Four native operations × 2,000 targets, allocation profile and reference release |
| `npm run bench:file-tree` | 50,000-file native/MXC directory probe; also requires `SUPERPI_FILE_V3_TREE_STRESS=1` and an explicit environment selection |
| `npm run test:file-ops:live` | Real MXC stress/probes; also requires the corresponding `SUPERPI_FILE_V3_STRESS=1` or `SUPERPI_FILE_V3_PROBE=1` |
| `npm run bench:file-task-matrix` | 36-session serializer/task-cost comparison |
| `npm run bench:file-recovery-matrix` | 15-session context-cost comparison and measurement instrumentation checks |

Use an owned temporary directory and close processes before removing its exact
identity. These commands do not run as part of `npm test` or the CI workflow.
For a bounded allocation-contract check, set `SP_FILE_BENCH_TARGETS=32` for
`bench:file-mutations`; record that smaller workload explicitly and do not
compare its totals with the 2,000-target measurements as a speedup.

Request-image projection uses the actual OpenAI chat serializer with offline fetch in
`tests/request-image-budget-session.test.ts`, including 44 valid PNG history blocks,
presentation enabled/disabled, body-size recovery, blocked images and unchanged-body
rejection. Run `node --expose-gc --experimental-strip-types scripts/bench/request-image-budget.ts`
for same-machine allocation, CPU, byte counters and four-GC reference release.

MXC acceptance is opt-in on Windows x64 with native ProcessContainer support
and PowerShell 7. After `npm run build:offline`, set child `TMP`, `TEMP`, and
`TMPDIR` to an owned `.task-tmp/<task-id>-<unique-id>/` directory, set
`SUPERPI_MXC_LIVE=1` and `SUPERPI_SANDBOX_USE_DIST=1`, then run
`node --experimental-strip-types --test --test-concurrency=1 tests/mxc-workspace-live.test.ts`.
Both read-only and sandbox-write must execute with zero skips. The tests cover
PowerShell 7, direct workspace access, file protection and release of processes,
streams, runtime roots and Job handles. The same live opt-in enables
tests/sandbox-image-read-live.test.ts and the real MXC cases in
tests/subagent-parent-execution.test.ts. Ordinary CI skips these live cases.
The pre-MXC VM acceptance suite is archived in the [retirement record](documentation-status.md#windows-sandbox-vm-retirement).
Relevant allocation measurements remain separate from ordinary CI:
`node --expose-gc --experimental-strip-types scripts/bench/mxc-search.ts` and
`node --expose-gc --experimental-strip-types scripts/bench/mxc-output.ts`.
For read/search status and clipped ASCII excerpts, run
`node --expose-gc --experimental-strip-types --test scripts/bench/mxc-result-render.ts`.
Set child `MXC_RENDER_COMPARE_MARKERS=1` to add the equal-length former Unicode
marker comparison in expanded and collapsed result updates. Sampling includes
the real tool component and alt-screen renderer; tracked results/components
must be released after disposal and four controlled GC cycles. The search
benchmark also profiles the production directory consumer with a controlled
lazy producer, checks 20,001 reads at the 20,000-entry limit, and verifies that
every directory cursor closes and is released. Native Dirent allocations are
outside that controlled fixture; native workspace acceptance exercises real I/O.

- The parallel raw-result matrix contains 8 cases instead of 18: both renderers
  retain projection on/off with 8 concurrent calls, plus 129-call insufficient
  and sufficient budget boundaries with projection enabled. Each still checks
  actual concurrency, no replay, exact continuation recovery, responsiveness and
  GC. Single-result shapes already run in `alpha-raw-session`; intermediate
  count 4 and another unprojected count 129 introduced no additional branch.
- The real CLI matrix has 39 cases (38 after consolidation, plus the T02
  AGENTS-only saved-denial regression). Terminal lifecycle,
  cancellation, active-work shutdown and progress still run in both renderers.
  Missing/malformed settings and trusted/untrusted project parsing run once
  through the real CLI because they precede renderer selection.
- The caught-child-error control is consolidated into `codemode-r2-failure`:
  failed/successful child facts, catch/alternative output, preserved previously
  committed store and discarded new keys all remain asserted. The separate
  uncaught typed-tool error control is retained.
- Across the two CI operating systems this removes 30 redundant test invocations,
  one repeated type check and two builds of the now-retired memory package. Windows/POSIX coverage
  and correctness, allocation, cleanup and timeout limits are unchanged.
  Historical timing/result counts remain dated evidence; current matrices are
  authoritative.
- The retired `alpha:g2-probe` command repeated 23 files already discovered by
  `npm test`. Its independent environment/GC requirements now live in the one
  runner. No alpha family is excluded from discovery.
- `alpha-stream-stress.test.ts` duplicated repeated heap measurement available
  in `scripts/bench/alpha-stress-gc.ts`. Its behavior and WeakRef checks now run
  in `alpha-assistant-update.test.ts` for regular and fullscreen modes: 8,193
  updates cross two 4,096-update render batches plus a partial final batch.
  Final content, queue bounds, zero wrapper/promise counters, completion and
  owner collection remain asserted. Repeated 100,000-update heap statistics
  are no longer default regressions.
- Assistant/tool coalescing uses repeated overwrites of one/four pending
  slots (1,025 updates, or 257 per parallel tool), retaining final-delivery and
  end ordering. The session-delivery benchmark smoke uses 1,025 updates with
  32 warmup updates, retaining synchronous-lane counters and source invariants.
- Fixture cardinalities are checked on the existing deterministic manifest;
  a second test no longer builds the same large arrays and strings again.
- GC is required, not silently skipped, for assistant-update, Markdown owner,
  raw parallel-result and startup/quit ownership tests. The default runner
  supplies `--expose-gc` only to those files. Direct execution of those files
  must supply that flag too.

Native commit correctness remains in `native-file-metadata.test.ts` and the
native operations/integration regressions: actual readback, receipts, metadata,
identity/permission failure boundaries, zero native handles/descriptors and
worker disposal. The five-process cost sampler is no longer a default CI step.
Platform-specific and explicit opt-in skips elsewhere retain their existing
meaning; a skip is not an executed pass.

## On-demand performance work

CodeMode handled-failure, revision and publication checks use the real VM/session:

```sh
node --experimental-strip-types --test tests/codemode-partial-results.test.ts tests/codemode-session.test.ts tests/codemode-runtime.test.ts tests/codemode-hot-paths.test.ts tests/committed-file-revisions.test.ts tests/committed-file-revision-hot-paths.test.ts tests/mxc-file-worker.test.ts tests/mxc-file-facts-backend.test.ts
node --expose-gc --experimental-strip-types scripts/bench/codemode-session.ts --handled-failures
node --expose-gc --experimental-strip-types scripts/bench/codemode-tree.ts --handled-failures
```

Point child TMP/TEMP/TMPDIR at an owned native absolute `.task-tmp` directory.
The session benchmark includes 418 child calls and eight caught failures per
script; the tree benchmark covers retained rendering after handled completion.
Both report lifecycle release, and neither replaces provider or isolation acceptance.

Existing commands remain available when their measurements are relevant:

```sh
node scripts/alpha-bench.mjs stress --mode regular --cycles 5
node scripts/alpha-bench.mjs stress --mode fullscreen --cycles 5
node scripts/bench/native-file-commit-multiprocess.mjs
npm run bench:stream
npm run bench:tool-progress
npm run bench:tui-session-event-allocations
```

The stress wrapper isolates/sanitizes its environment; the native sampler owns
its private file fixture. These are measurements, not extra routine PR gates.
Startup capture is retained because real CLI tests and manual terminal checks
still use it. Historical probe results in evidence documents remain historical,
not instructions to run a removed command. Production hot-path changes still
require the relevant source invariants, allocation and lifecycle evidence from
the [allocation contract](performance/hot-path-allocation-contract.md).
