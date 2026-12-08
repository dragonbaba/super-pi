# MCP configuration editor validation

A global server needs either a stdio command or an HTTP/SSE URL. A project can inherit that endpoint and set just a timeout. One complete-server schema would flag that valid project override, while accepting partial definitions everywhere would miss incomplete global files.

The bridge ships two draft-07 editor schemas. Tests load both by file URL in strict Ajv, then read the same fixtures with the production loader. Three complete transports and one trusted override resolve correctly. Ten invalid global definitions fail both checks. Project trust, merged configuration, filesystem and environment checks remain in the loader. The tool and terminal runtime paths are unaffected.

Run `node --test tests/mcp-config-schema.test.ts` and `npm pack ./packages/mcp-bridge --dry-run --ignore-scripts`.
