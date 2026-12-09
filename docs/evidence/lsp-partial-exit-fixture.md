# Partial LSP diagnostics before server exit

The Linux CI fixture could exit after receiving its eighteenth request while the client had acknowledged only two results. Parallel requests can refill an available slot before other completed responses have reached the caller. The test expected at least sixteen confirmed files.

The fixture replies to seventeen diagnostic requests, then waits for all seventeen document closes and a further pending request before exiting. The session test now verifies the exact seventeen-file partial result, the unconfirmed remainder, the rejected queued request and recovery with a fresh server.

A scripted client observed early exit with two acknowledgements before the change and exit after seventeen afterwards. Twelve consecutive runs of the six-case suite passed on Windows. Run `node --test tests/lsp-diagnostic-batches.test.ts`. Only test code changed.
