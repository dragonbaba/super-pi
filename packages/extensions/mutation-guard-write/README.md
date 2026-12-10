# Mutation Guard: File operations

Current Super Pi installs write/edit/copy/delete/move/file_batch and file_result
through the session's native `SessionFiles` owner. Hosts without that owner can
load this compatibility package explicitly with `-e <path-to-mutation-guard-write>/index.ts`.
The default extension manifest omits this entry. Native and MXC calls share the v3
preflight, authorization, result journal and paged query path; see
[current file operations](../../../docs/execution-environments.md#文件结果的完整性)
and [candidate validation](../../../docs/evidence/file-operations-v3-2026-11-13.md).
Current v3 `file_batch` checks every item before effects, continues independent
items after confirmed ordinary file failures, and reports success counts plus
failure excerpts. Codemode exposes completed item failures as `CODEMODE_PARTIAL`;
successful items are never automatically retried. Confirm actual source paths and
unique matches from current reads or clean own versions before submitting a batch;
use `dryRun` when uncertain. Cancellation, revoked authority, unknown effects and
journal/transport failures still stop execution.

The sections below preserve the legacy compatibility implementation and v1/v2
design/evidence history. Their 16-target and 512-entry windows, same-volume move
restriction and v2 result shape describe that history, not current v3 calls.
Retained extension exports support older embedding APIs; they are not an
alternative execution owner in the current CLI, Codemode or subagent runtime.

## Native delete, move and creation

`delete` accepts an ordinary file or empty directory. Deletion is irreversible;
there is no backup or recursive traversal. `move` accepts one ordinary file and
an absent destination with an existing parent on the same filesystem. It uses
exclusive `fs.link` followed by `unlink`, so destination replacement is never
implemented as an existence check followed by overwriting rename. A failed
unlink reports partial completion with both names retained. Unsupported filesystems
return an error; no Shell, copy/delete fallback, replay or rollback is attempted.
Symlinks, junctions and special files are refused by this first version.

Both tools require a live one-call permission contract even on ordinary workspace
paths. It binds the request, Session authority, canonical source/destination and
parent identities. Preparation precedes approval and acquires no mutation locks.
Execution uses the existing edit/write queue in a fixed source/destination order,
rechecks identities and permissions, and reserves the existing cumulative budget
(both move paths, no file-content byte charge). Existing full-read version evidence
must still match; binary data otherwise needs no model read. Queues are process
local, and last-check external races remain; this is not filesystem CAS or a sandbox.

`write` retains create-or-overwrite behavior. A missing target is captured as an
exclusive creation before approval; a target that appears afterward is a conflict,
never an overwrite. Up to 32 missing parent directories per turn are prepared
without creating them, displayed in authorization, and created one level at a time.
The nearest existing ancestor and created-directory identities are rechecked.
Portable mkdir does not return a creation identity, so post-mkdir observation
cannot prove cleanup ownership against external replacement. Failed creations
retain directories and report residues for verification; no automatic directory
removal is attempted.
Successful new files display `Added path (+lines -0)`, including `+0 -0` for empty
files. Non-line text uses bytes. Existing writes display `Modified`.

Native operations and prepared creations append bounded intent/result custom
entries on the authoritative Session branch. Version-2 outcomes distinguish
success, no-change failure, cancellation, partial and unknown states without fake
postimage hashes. A missing completion is an obligation to verify, never permission
to replay. `collectStructuredMutationReceipts` deduplicates item identities across
progress and final results, including top-level errors. Legacy version-1 edit/write
results remain readable. No separate database or reconciliation service is added.

Implementation and evidence are tracked in [the phase record](../../../docs/native-files-next-phase.md).

## Edit policy

- Every model receives one public `edit` tool whose provider-facing JSON Schema has a single `type: object` root and no union combinator. It advertises both preferred snapshot-line fields and guarded exact `oldText` fields as optional operation properties; execution immediately validates the complete payload against exactly one strict internal mode before permission handling or mutation, so mixed and incomplete calls fail closed. No second edit tool is exposed. Exact mode remains available whenever a read cannot issue a snapshot, including unsupported encodings, files above the compact ceiling, and other fail-closed cases.
- Successful stable text `read` calls rewrite each editable row as `LINE#ID|content`, append a session-only 128-bit opaque snapshot ID, and report the exact editable range. `ID` is a four-hex content check copied with the line number; it improves anchor accuracy but is not the security capability. A capability is minted only when one stable capture reproduces the displayed native read output exactly; images, invalid UTF-8, NUL, lone-CR, oversized, unstable, or mismatched reads do not qualify.
- Snapshot storage uses a schema-v2 `full | compact` receipt union and one LRU charged by resident bytes. Files up to 2 MiB use full immutable byte receipts. Larger ordinary text files up to 32 MiB, and JS/TS-family files up to 4 MiB, use a compact receipt produced by one 64 KiB streaming pass that hashes the whole file while retaining only the exact native 50 KiB/2000-line display window, adjacent boundaries, and absolute byte/EOL metadata under a 128 KiB resident cap. Compact execution rereads the current file, requires the original identity and whole-file SHA-256, edits only retained visible lines by stored byte offsets, preserves untouched bytes, and rechecks identity/hash immediately before atomic replacement.
- One call applies at most 20 non-overlapping `replace`, `delete`, `insert_before`, or `insert_after` operations to one existing file. Each operation copies exact `start` and optional `end` `LINE#ID` anchors from read output and supplies replacement content as `newLines: string[]`; every element is one physical line, so callers never manage boundary newlines. Anchor parsing accepts only the bare ID or known single-line display wrappers (`LINE#ID|content` and `>>> LINE#ID|content`, with outer whitespace); it never searches prose, normalizes lowercase IDs, or interprets body text. A mismatched ID may report one unique `Did you mean LINE#ID?` found strictly inside the visible window, but the call still fails and never remaps automatically. All anchors are interpreted against the immutable captured version and must remain within the verified native-read window. Callers must use only complete anchors and source lines delivered in the model view, and read omitted target ranges before editing them. Exact duplicate operations are deduplicated, fully copied line prefixes are stripped conservatively, and copied surviving boundary lines are rejected with corrective guidance.
- Insertion uses one surviving `start` anchor, omits `end`, and includes only intended inserted lines in `newLines`, not copied locating context. Invalid insertion ends report the content rule and an independently detected line-field problem together before assembly. Boundary equality is ambiguous: omit accidental context, or explicitly replace a covered range including the surviving line to express intentional repetition. Requests are never repaired or executed automatically. Pre-commit validation failures leave a current snapshot usable; stale or consumed snapshots require another read, and queue-time identity/content checks still apply.
- A LINE#ID request must supply `snapshot` at the top level, paired with its anchors. `SNAPSHOT_REQUIRED` means that parameter is missing, not that a prior read is absent or stale. Add the paired ID already received; read again only when it is unavailable, stale or does not cover the target. Exact and snapshot fields cannot be mixed.
- Pure edit shape errors use the synchronous `validateInput` hook after final authorization and before `execute`. These failures retain normal `tool_result` hooks, repeated-failure blocking, hidden steering and recovery hints. The same validator also runs at the start of `execute`, preserving rejection if an adapter loses the optional hook; that fallback is an execution failure and does not claim `not_executed`. Malformed public JSON still uses normal schema diagnostics; file identity, snapshot state and read evidence checks remain at their existing boundaries. Codemode records an agent-owned `not_executed` fact when execution was never entered. An all-unexecuted collapsed card omits the partial-effects warning; executed/unknown or mixed calls retain it. Tool-authored details and error wording cannot mint that fact, and the model still receives the original error and conservative mutation-retry warning.
- Syntax refusals report bounded candidate line/column and diagnostic code, plus up to three original requested edit ranges. When a diagnostic lies inside a prepared replacement, the error identifies `edits[i].newLines[j]` using zero-based indices. Mapping converts TypeScript UTF-16 offsets to the existing UTF-8 byte edits only on failure, including BOM/CRLF handling. Candidate coordinates are uncommitted and are not read anchors; downstream diagnostics can cascade from one malformed edit. No unseen source excerpt is returned. Parser unavailability is reported without inventing a source diagnostic; either rejection leaves a current snapshot usable.
- Budgeted model views preserve whole source lines and paired snapshot metadata from verified read output, including short tool annotations before or after that metadata. The reported receipt range remains the server's verified native-read range, not a claim that all those lines survived model projection. Omitted lines are explicit; use `read` with `offset`/`limit` for a missing target range. If metadata plus a complete source line cannot fit, the existing full-omission view supplies only a bounded recovery notice and historical cursor, with no snapshot ID or anchors. This lets later targeted reads proceed while preserving the successful canonical read in history. If even that notice cannot fit, request preparation reports the read cause to the user; adjust the configured budget and resume the saved session without replaying completed tools. Each read requires a source-line block followed by its paired metadata before the next read. A Codemode result may contain several such groups, including repeated displays of a read. When projecting multiple reads under a shared budget, keep or omit whole groups; single-read projection still supports whole-row clipping with complete metadata. Codemode's separate script-output cap also keeps read groups whole and uses its existing spill notice for omitted text. Intervening/trailing ordinary annotations are supported; missing pairs, duplicate markers within a group and reordered markers still report `invalid-read-layout`, not token exhaustion. Saved histories containing valid multiple groups can be resumed without rewriting or replaying their tool results. Historical continuation, artifacts and UI expansion never issue fresh read evidence. `readBoundary` is a canonical-content layout hint, not a capability or a second receipt; arbitrary snapshot-looking text does not mint one.
- Codemode confirms the complete native prefix through paired snapshot metadata in the final model view, including position changes caused by blocked-image placeholders. Recognized trailing guardrail notes may be clipped independently; the full original child result still goes through annotation, source and receipt validation, so arbitrary extra text remains rejected. The persisted evidence binding records the required prefix length, allowing that same verified read to be restored after reload without relying on a clipped note.
- Before any `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, or `.cts` snapshot mutation, the lazy syntax gate resolves the host repository's pinned TypeScript dependency (not a global Node-directory or target-project parser), compares parser diagnostics and rejects only newly introduced diagnostics. Existing diagnostics may remain; non-JavaScript/TypeScript text pays no parser-load cost.
- Combine known non-overlapping edits in one call only when one valid snapshot covers them, including a declaration rename and the known references confirmed to belong to that binding. This is existing atomic batch behavior, not a semantic rename engine or automatic request merger. Keep the operation/byte limits. A successful mutation makes pre-mutation snapshots unusable for that file; newly discovered changes require a completed new read and both its snapshot ID and anchors, never independent sibling requests. The used receipt is removed at commit; unused old receipts can remain bounded residents until stale rejection or eviction. Fresh or unrelated receipts are not proactively discarded.
- Successful snapshot edits return a real display diff, unified patch, and first changed line generated from the immutable before/after text, plus a short lifecycle reminder; full before/after buffers are not returned in public details. A UI preview is not a mutation receipt.
- Commit runs inside Pi's per-file mutation queue, reuses the central one-call protected-path approval and cumulative mutation budget, generates display diff and patch before mutation, verifies identity plus full SHA-256 before staging and again immediately before commit, writes one same-directory exclusive temporary file, syncs it, atomically replaces the target, and verifies readback. External writers that ignore Pi's queue can still race after the last verification on filesystems without shared locking; the staged replacement prevents Pi itself from leaving an in-place short write.
- The exact target file must have a successful text `read` from a prior tool turn, or a bounded prior mutation snapshot for that same file whose on-disk SHA-256 exactly matched the successful edit/write result. Evidence never crosses files or parallel sibling calls. Against the authoritative queued snapshot, a unique `oldText` may be accepted when it falls just outside the observed range; wholly unread files remain blocked.
- Successful targeted offset/limit reads are retained as bounded line-range evidence; truncated and image reads are rejected. A native read text block may be followed only by recognized bounded guardrail annotations (`Input repair`, `TLG`, or false-success markers), which are excluded from evidence; arbitrary extra content remains fail-closed. This preserves offset-repaired reads across `/reload` without trusting annotation text as file content. The in-memory LRU retains at most 32 file identities and 16 ranges per file; evicted evidence requires a new read.
- If `oldText` is repeated, it must appear in prior range evidence; a targeted read covering exactly one occurrence selects it automatically. Otherwise, optional `expectedLine` must identify exactly one occurrence by its 1-indexed start line. When `oldText` is unique, exact content identity is authoritative and a stale `expectedLine` left behind by earlier line-shifting edits is ignored.
- Selection and bounded unique-context expansion happen inside Pi's per-file mutation queue against the same snapshot used by the native edit implementation.
- Pi's native exact/fuzzy matching, uniqueness, overlap checks, line-ending preservation, diff, and patch behavior remain authoritative after disambiguation in the exact branch; snapshot mode performs no fuzzy matching.
- One call is limited to 20 replacements and 256 KiB total old/new text scope; occurrence scans, retained evidence, expanded context, and disambiguated snapshots are also bounded.
- Across one turn, successful/in-flight edit and write calls share a cumulative budget of 24 calls, 16 files, 100 replacements, and 1 MiB. Failed non-mutating reservations are released; partial mutations remain charged. The next structured `turn_start` resets the budget.
- Successful results report replacement count, estimated scope, and `stateChanged: true` without mutating the original tool-call arguments recorded in the transcript.
- The former `edit-recovery` behavior is integrated here: after a safe edit failure, bounded inspection scans only the implicated replacement and returns concise category, relevant locations, and Retry text instead of internal JSON plus every edit diagnostic. `already_applied` remains conservative: each old block is absent, each replacement is unique and ordered, and every replacement has exact-line or stable context evidence.
- A write failure is inspected against the pre-edit hash and reported as `EDIT_FAILED` or `PARTIAL_MUTATION`.

## Write policy

- New files use exclusive creation (`wx`) so a concurrently appearing target is not overwritten.
- Overwriting an existing text file requires a successful complete `read` from a prior tool turn. A read starting at line 1 with an explicit `limit` is promoted to complete only when the returned UTF-8 byte length and SHA-256 exactly match the current regular file; this recognizes a bounded read that actually reached EOF without trusting display annotations.
- Inside Pi's per-file mutation queue, current SHA-256 must equal the exact full text returned by that read.
- Genuine partial reads, truncated reads, images, same-turn evidence, stale evidence, and pre-tree-navigation full-read evidence are rejected.
- After a successful guarded edit/write result, the extension reads the file back from disk and stores its bounded SHA-256 evidence only when it exactly matches that result's expected hash. Snapshots up to 256 KiB also become full-file edit-range evidence for a later turn; larger files remain hash-only and still require a targeted read before edit. This permits later edit/overwrite chains without redundant reads while preserving stale-state detection; same-turn use, missing hashes, failed readback, or concurrent post-success changes invalidate evidence.
- On `session_start` (including `/reload`) and `session_tree`, the in-memory store is cleared and reconstructed from a 512-entry result window on the active branch, plus at most 128 preceding entries used only to pair a boundary result with its assistant tool call. Only paired successful `read`, `edit`, and `write` receipts qualify; mutation receipts are read back and SHA-256 verified against disk, and a newer malformed or stale successful mutation receipt invalidates older evidence for that exact path. Restored evidence is always older than the next tool turn.
- Edit and write use the same canonical prospective-path protection as high-risk Bash. `resource-lifecycle-guard` is the sole Session permission controller and attaches a non-enumerable, exact one-call approval after any required TUI/RPC decision. This guard never opens a second dialog: it consumes that approval, then independently revalidates the canonical target and violation set immediately before mutation. Missing, stale, mismatched, non-UI, or unverifiable approvals fail closed. A rejected or unconfirmed protected path cannot be reclassified as `already_applied` success.

## Structured-mutation-only ledger

Successful exact edits, snapshot edits, overwrite writes, and exclusive creates now emit a schema-v1 structured mutation receipt directly in their authoritative Session `toolResult.details`. A receipt contains only `mutationReceiptVersion`, operation, bounded target, `stateChanged`, preimage SHA-256 when a preimage exists, postimage SHA-256, and bounded replacement/create metadata. Exact edit exposes the preimage hash already computed by its stale-state gate; no additional hash, read, write, listener, closure, or custom Session entry is added.

`collectStructuredMutationReceipts()` derives a read-only ledger from at most the latest 512 Session entries. For legacy version-1 entries it accepts complete successful `edit`/`write` receipts, requires matching operation and valid hashes, rejects unsafe targets and malformed/create-with-preimage shapes, and never copies tool content, patch/diff bodies, purpose text, or original arguments. The Session branch remains the sole state source. Native version-2 progress entries are described above; there is no second ledger file or database.

Bash, scripts, Shell delete/move commands, LSP fixes, and subagents remain excluded; only the native tools emit native receipts. Their actual write set cannot be proven from the structured mutation receipt contract, so including them would create a falsely complete ledger. Existing permission audits and tool-error telemetry remain separate and must not be presented as file mutation receipts.

Reproduce the bounded scan benchmark with `npm run benchmark:ledger`. The committed 10,000-entry workload scans only the latest 512 entries and emits 32 receipts over 9脳1,000 iterations: median 0.00687 ms, p80 0.00711 ms, output hash `bdaa9c48487a5a5ae2828e3dfdeae202e99c50bd6f3ac803957e81cd0a1173dc`. The collector is on-demand and is not called by ordinary turns.

## Scope

This is the sole global `edit` override; it exposes a provider-independent union of preferred snapshot-line and guarded exact-replacement schemas. The former `edit-recovery` extension is retired outside auto-discovery. This guard covers built-in single-file `edit` and `write`; the three-mode Session permission state, additional workspaces, rejection feedback, dialogs, audits, and structured Bash protection remain centralized in `resource-lifecycle-guard`. Native delete/move and bounded creation are covered above. Shadow workspaces and multi-file atomic transactions remain outside scope; cross-file batch execution belongs to B.

## Cross-file batch

`file_batch` accepts an object with `operations` (1–16) and optional `dryRun` and
`purpose`. Every item declares `operation`: edit, write, delete or move. Write
requires `mode: "create"` or `mode: "overwrite"`; create never overwrites and needs
no read of a missing file, while overwrite retains full prior-read requirements.
Edit uses the same exact or snapshot fields as the unique single-file edit tool.

All parameters, current versions, paths, independent-target conflicts and real
operation budgets are checked before any mutation or parent mkdir. A needed batch
approval covers the ordered immutable list, then execution revalidates the whole
batch before its first item and each item at its turn. Approvals hold no file locks.
Same-path aliases, hard links, ancestors and move chains are rejected, never reordered.
Independent creates may share missing parents. Moves still require existing parents.

Execution is serial and stops on error. Results distinguish succeeded,
failed_no_change, partial, cancelled, not_started and state_unknown. Session
progress preserves completed items even when the aggregate result is an error.
Dry-run is not authorization, and reopen does not execute anything. A changed file
with a failed receipt must be verified, never blindly retried. This is not a
cross-file atomic transaction, and there is no automatic rollback or directory
cleanup when ownership cannot be proved.

Dry-run items have a distinct `preview` state and bounded prepared differences.
New text reports actual bytes/added lines (empty files add zero lines); native
operations show the target, move destination and irreversible/non-atomic risk.
Missing parent directories are deduplicated; existing parents are not counted.
Preview display is limited to 80 lines per file, 400 lines/64 KiB per batch, with a
256 KiB diff working set. Snapshot previews contain only validated edited spans.
Exact previews without complete matching read evidence omit source differences;
they do not read more or promote a preview into evidence. Oversized differences
explain the omission. Execution always prepares and authorizes a new request.

Tool expansion shows these per-file differences and real completion states,
including retained directories. Prepared differences on incomplete items are
explicitly marked unconfirmed. The model receives the compact result summary;
expanding a row makes no provider request. Formatting happens at completion and
the component releases its bounded derived text/cache at final unmount.

`/changes` opens the most recent 128 file items from the last 512 Session entries.
It can view a file's prepared difference/result, observe current filesystem state,
or place a new remaining-work draft in the input editor. Viewing and observation
make no model request. Original requests must pair with the actual item and durable
preparation; missing, ambiguous or trimmed history is explicitly unreconstructable.
The View details include the current **Session view**, the uniquely paired
**Request entry**, and the **Record entry** holding the receipt, preparation, or
preview. Nested Codemode calls point to their persisted custom request entry.
These are locations in the selected history: forks copy entry IDs, so the viewing
Session is not proof of which Session or subagent task originally executed a
change. Missing or ambiguous pairing shows an unavailable request entry. No task
ownership is inferred from filenames, tool-call IDs, or shell text. Source labels
are prepared once when opening View and share the existing bounded report budget.
Observation reuses current Session workspace/full-access scope, rechecks permissions
and object identity, and hashes at most 32 MiB through a bounded buffer. It records
only small versioned Session metadata, not file contents or new edit evidence.
Hash equality describes content, not executable correctness or an unchanged inode.

Drafts include only `failed_no_change` and `not_started` items. Successful items are
excluded; partial/unknown items first require observation and remain excluded from
automatic retry. Old snapshot IDs/anchors are removed. Submission goes through the
normal Agent and permission chain. Existing editor input needs an explicit append
or replace choice, and a concurrent edit cancels placement. There is no background
execution, retry, undo, second receipt database, or automatic clearing of unrelated
false-success obligations. Host-only calls with redacted arguments and legacy alias
paths lacking sufficient pairing must be inspected with a fresh request.
New single-file receipts store canonical targets. Older relative receipts without
an originating cwd remain view-only, so Session forks/cwd overrides cannot retarget
them. Pairing requires a unique preceding call and, for v2 results, an intervening
matching intent/preparation. Both paths of an observation are checked again before
acceptance; these bounded observations are not an atomic filesystem snapshot.
