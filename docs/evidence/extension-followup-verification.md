> Historical note. Persistent memory has been retired. See [native skills and session search](../../packages/extensions/skills/README.md).

# Extension follow-up verification

## Memory replacement

Through the registered memory tool, add two different user entries and replace the first with the second. Before the change the operation returned success and produced duplicate canonical bodies. The store now checks collisions under the existing serialized mutation, within the target and affected failure scopes. An unchanged body succeeds without publication.

The regression checks both original Markdown bytes and the derived SQLite search rows, a multi-scope collision and a valid same-body entry in a different project. Run `node --test --test-name-pattern="replacement rejects" packages/memory/tests/memory-management.test.mjs` after the offline build. This explicit mutation is outside the frame and provider hot paths.

## Chinese memory search

On a reopened database the registered search tool returned zero embedded matches for 渲染卡顿. A single unquoted Han keyword now uses a parameterized substring predicate on the existing memories table, sharing the same scope, category, target, ordering and limit as full-text searches. Reopening an existing database and executing with SQLite query_only enabled exercises the change without rebuilding an index or introducing an interrupted-migration state. English and operator queries still use the existing FTS index.

A synthetic 20,000-row store with ten global/project partitions and one matching Chinese sentence in every eleven rows took 1.01 ms/query for 卡顿 and 0.69 ms/query for 渲染卡顿 in global-plus-one-project search (100 warm measured calls each). Across all projects they took 0.85 and 0.97 ms/query. Substring work scales with the number and length of candidate rows. Run `node --test --test-name-pattern="embedded Han" packages/memory/tests/memory-management.test.mjs` for the result and scope regressions. This explicit search is outside the event and frame hot paths.

## Plan Mode shutdown

Two concurrent idle shutdown notifications previously appended two state entries. The registered handlers now share shutdown work, skip unchanged state and compare the active branch's latest Plan record before saving pending thinking changes. A completion recovered on startup remains recoverable, while a superseded completion result still receives its clearing checkpoint. Runtime thinking changes no longer modify an object already handed to the session manager.

Regression coverage opens the same journal with two independent session managers. After the newer instance saves its plan, closing the older idle instance preserves the exact journal bytes and reopened leaf. Run `node --test tests/plan-idle-shutdown.test.ts` after the offline build. This changes lifecycle and explicit state publication outside frame and provider hot paths.

## Statusline history restore

Start an RPC session containing 10,001 entries and dispatch a session-tree change. The old handlers fetched both full arrays (20,002 entry references). The compiled extension now fetches zero arrays and makes zero context-usage queries across those two events. A time-only TUI footer also skips the full usage summary. The append cursor still advances at restore.

The same fixture reloads with token, cache and cost segments visible. The rendered values reflect the original usage, one new subagent usage record and a duplicate wakeup. Rebuilding on a tree change renders identical totals. Run `node --test tests/statusline-host-compatibility.test.ts` after the offline build. The change is limited to session start and tree navigation. Existing frame rendering and usage event delivery are untouched.
