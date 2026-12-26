> Historical note. Persistent memory has been retired. See [native skills and session search](../../packages/extensions/skills/README.md).

# Project memory follows the session directory

An SDK host launched in a different repository could list its own project memory in the session. A nested repository initialized after first lookup also inherited its parent's cached identity.

The extension binds its project store, search, management commands and digest at session start. Repository discovery walks the current path at lifecycle boundaries. Ordinary assistant turns use the bound store.

The regression starts the extension outside the fixture project, creates a project skill before session_start, writes a parent note, initializes a nested repository and starts the next session there. It checks the nested Markdown and search result and compares the original parent's bytes. Existing tests cover linked worktrees and unrelated same-name repositories.

On Windows all 36 memory tests passed. The four-tool lifecycle fixture measured 0.63 ms registration, 4.34 ms startup and 1.12 ms shutdown with no remaining lock files. The local RPC smoke and offline build passed.

Rerun with `npm -w @super-pi/memory test`, `npm -w @super-pi/memory run benchmark:lifecycle` and `npm -w @super-pi/memory run smoke:rpc`.
