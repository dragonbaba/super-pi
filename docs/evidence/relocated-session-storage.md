# Relocated session storage

Opening a default-stored journal with a replacement cwd classified the original project's directory as custom. New sessions used that directory and a clone reopened the journal with its stored, missing cwd.

The open manager retains the original journal path and header. Derived sessions use the effective cwd and its default storage. An explicit directory or a journal from a custom folder preserves its destination. The exit hint uses the source path if the current journal lives outside the destination.

The runtime regression exercises resume, clone and new, verifies the source bytes across clone and new, and checks the hint before cloning. The manager regression covers creating a branch before the destination exists. These operations occur at session transitions and exit, outside rendering and provider hot paths.

On Windows the three targeted suites passed 124 tests with one platform skip. Rerun with `node --expose-gc --test tests/session-cwd-identity.test.ts tests/alpha-session-replacement.test.ts tests/file-change-recovery.test.ts` after an offline build.
