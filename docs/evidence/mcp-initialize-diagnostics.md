# MCP initialization diagnostics

A JSON-RPC server rejecting `initialize` previously appeared in `/mcp-status` as a generic protocol failure. The bridge now distinguishes method-not-found from invalid parameters during connection setup. It emits fixed local hints. The public failure code and authorization handling stay consistent for callers.

The production HTTP bridge fixture sends both rejection codes at initialization and sends method-not-found again at tool listing. It checks that the remote diagnostic is excluded, no tool is invoked, and a subsequent successful connection publishes the tool and clears the failure. The added phase flag is local to connection setup. No changes to tool execution, result validation or rendering.

The public Blender server package currently requires Python MCP below 2. An isolated release probe negotiated 2025-11-25 and rejected a pinned 2026-07-28 discovery request. The bridge's existing bounded catalog and output-schema validation remain relevant for these servers. [Published package metadata](https://pypi.org/pypi/mcp-for-blender/2.5.2/json) · [MCP lifecycle](https://modelcontextprotocol.io/specification/2026-07-28/basic/lifecycle)

Run `node --test tests/mcp-pagination.test.ts tests/mcp-client-boundary.test.ts tests/mcp-auth-lifecycle.test.ts`. Server discovery and protocol checks do not need a scene tool call.
