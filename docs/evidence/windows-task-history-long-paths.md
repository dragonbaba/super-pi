# Task-history transactions in deep Windows workspaces

A full Windows test run under a deep temporary root failed to start a background subagent. The 253-character database path opened, but SQLite failed to create the adjacent rollback journal. Separate offline probes reproduced failed transactions for 253- and 310-character paths and successfully committed to the same files with Windows namespaced paths.

The native SQLite open now uses Node's platform-specific path spelling. The session association, file identity checks, persisted filenames and journal mode are preserved. A Windows regression creates, completes and reopens both shell and subagent tasks in a directory longer than 260 characters. It reproduced the failure before the change.

Run `npm run build:offline` followed by `node --experimental-strip-types --test tests/task-history.test.ts tests/task-history-hot-paths.test.ts tests/background-shell-tasks.test.ts`. Only opening a history database changes. Task events and terminal rendering keep their existing allocation paths.
