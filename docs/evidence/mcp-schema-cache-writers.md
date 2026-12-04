# Concurrent MCP schema cache writers

Two instances opened on an empty cache could each save a complete snapshot. The second write discarded the first catalog. Discovery now takes a file lock, rereads and validates the current envelope, merges the discovered server and atomically replaces the file. The instance publishes its merged map after the rename succeeds. Legacy cleanup checks the envelope again under the same lock. Busy discovery writers wait asynchronously within the configured startup timeout and can be cancelled on shutdown.

An offline regression verifies both entries from stale instances, deletion without resurrection, cancellation under contention, failed replacement and successful retry. Injected file-operation failures verify recovery from a competing valid key publication and a transient Windows rename denial while preserving the prior map. A six-process fixture reopens six independently admitted catalogs and checks for a released lock. This is connection/discovery work. Model deltas, terminal rendering and tool progress are unaffected.

Run `node --experimental-strip-types --test tests/mcp-schema-cache.test.ts tests/mcp-pagination.test.ts tests/mcp-project-overrides.test.ts tests/mcp-background-activation.test.ts`.
