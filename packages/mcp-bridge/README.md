# @super-pi/mcp-bridge

A guarded generic MCP client extension for Super Pi `1.x` and legacy `0.84.x` hosts that provide the internal typed-source adapter. It exposes configured MCP server tools as namespaced Pi tools and supports stdio, Streamable HTTP, and legacy HTTP+SSE. Older hosts in the same version line are detected before runtime loading and receive an upgrade warning instead of a missing-export crash.

Compatibility uses the loaded host's public `VERSION`, so explicitly loading this extension from a normal SDK application does not depend on the application script's location. A missing or unsupported version disables the extension; the typed-source adapter check still runs before bridge runtime loading. This does not add the extension to SDK applications that have not selected it.

The source `superpi` launcher selects the package manifest entry by default. Repeated selection of the same entry through explicit paths and package settings produces one extension and one MCP execution owner. `--no-extensions` suppresses automatic sources but preserves explicit entries; a package's `extensions: []` filter likewise cannot cancel an explicit entry supplied by the launcher or caller. Use `--no-mcp` to prevent MCP startup and remove MCP-required tools from the session catalog; the loaded extension can still own its idle lifecycle, and LSP remains available. Session reload via `session.reload()` drains the previous owner before registering its replacement.

Large text and typed resource/audio results require configured ToolResult presentation and a sufficient token budget. Recovery uses the existing session artifact owner (`session.readToolResultArtifact`); it is local recovery, not server pagination. Small inline text and supported inline images retain their existing path. If a configured budget cannot contain even failure text, the final error has zero model text and preserves its explicit configuration reason in canonical ToolResult details.

## Protocol selection

The bridge negotiates an MCP revision with `initialize` before listing tools. Choose a server endpoint that accepts this handshake. A server offering only the 2026-07-28 stateless protocol requires a client that implements `server/discover`. The transport name (stdio or HTTP) and the server package version do not identify the negotiated MCP revision. [MCP lifecycle](https://modelcontextprotocol.io/specification/2026-07-28/basic/lifecycle)

If `/mcp-status` reports that the server does not recognize the initialize method, check the endpoint and its protocol documentation. Rejection of the initialize arguments can also indicate a parameter mismatch. Authorization errors have their own status and login action.

## Commands

- `/mcp` — interactive server status, tool inspection, sign-in/sign-out and reload.
  In the TUI, select a server with Enter. R refreshes the local snapshot. Tab opens management actions including configuration reload. Type to filter tool names and their visible descriptions. Enter shows the selected catalog description and Esc goes back. Browsing does not call or activate tools. RPC keeps its text dialogs.
- `/mcp-status` — connection state, transport, server version, and tool count.
- `/mcp-tools` — Pi tool name → MCP server/tool mapping.
- `/mcp-reload` — reload Pi resources and reconnect from disk.
- `/mcp-login <server>` — explicitly authorize an HTTP/SSE server using its browser URL.
- `/mcp-logout <server>` — remove that server's stored OAuth credentials and reload.

The `/mcp` manager opens immediately while discovery continues. Select a server
to inspect its source, transport, connection state and available tool names;
**Refresh status** reads the latest snapshot. Viewing tools does not activate or
execute them. **Reload configuration** reloads resources from disk and reconnects
using the current trust and configuration rules.

OAuth servers offer **Sign in** and **Sign out**, sharing the same credential
identity and lifecycle as the standalone commands. Sign-in shows the authorization
URL in a scrollable status view. Escape or **Cancel** stops the operation and waits
for cleanup; shutdown/reload also cancels and waits. Only one manager or manager
authentication flow can open at a time. Successful auth closes the status view
before reloading resources. Noninteractive modes retain the standalone commands,
and `--no-mcp` prevents the manager from opening.

The manager uses explicit status refresh, without polling. Configuration editing
and persistent enable/disable remain in the configuration files; the manager
does not rewrite them. Connection credentials, environment values and command
arguments are omitted from its status/tool views.

Remote tools are registered as `mcp__<server>__<tool>` (bounded and collision-checked) and execute sequentially. They are deferred by default: call `tools.mcp_search_tools` with capability words to activate up to eight matching tools, then use `callTool(name, args)` in the same Codemode script. Changed schemas are refreshed on reconnect; tools removed from the server catalog are rejected before any remote execution. Remote `readOnlyHint` alone does not authorize concurrent execution. A tool that declares `destructiveHint: true` is marked `mcpDestructive`, including when restored from the schema cache; native host permissions ask before each such call unless an `executionPermissions` allow rule names the tool or its server (`mcp__<server>` / `mcp__<server>__*`). `<server>` may be the configured server ID or its normalized spelling in tool names. The rest of the pattern matches the normalized tool name.

## Startup and restoring activated tools

For a visible MCP server, a combined query such as `tool_search({query:"blender 渲染"})` selects the discovery tool. Pass the same query to `tools.mcp_search_tools`. Only the bridge selects remote capabilities for this route. For a cold on-demand server, discover the MCP entry with `tool_search({query:"mcp"})` first.

For the [Windows desktop setup](../../docs/windows-computer-use.md), `tool_search({query:"desktop uia"})` finds the MCP entry even with a cold catalog. In the same script use `await callTool("mcp_search_tools", {server:"desktop",query:"uia"})` to select the window, snapshot and batch tools together. The bridge checks the Windows MCP identity and catalog and applies the usual visibility, activation budget and host policy. Reuse observed control IDs on the verified window for [repeated form actions](../../docs/evidence/windows-uia-2026-12-26.md). Inspect partial effects before retrying.

Capability search recognizes joined Chinese phrases, punctuation and space-separated terms. It keeps literal matches, segments unfamiliar Chinese text and expands a limited bilingual vocabulary for English catalogs. For instance, `场景渲染` ranks tools covering both concepts first. `拉取请求` matches common spellings of pull request. Repeated terms count once. This is lexical search with a finite vocabulary. Try English terms or names mode for other concepts. Exact names take precedence and bypass expansion. A scoped capability miss in a ready catalog includes the first visible names page with status `no_matches` and activates nothing. Use names mode for further pages.

Discovery results distinguish `activated`, `alreadyActive` and `rejected` exact
registered names. An unambiguous search returns `matched`, `rejected` or `no_matches` for a configured
runtime. Mixed accepted/rejected results use `matched` and retain the rejected
names. Read accepted tools' current full instructions and schema through
`describeTools([name])`, then call `callTool(name, args)` in the same script.
Do not derive names from server labels or JavaScript aliases. Discovery never
executes the remote tool, and neither tool metadata nor remote content grants
authorization. CodeMode's fixed provider entry does not embed these schemas.

Use `tools.mcp_search_tools({mode:"servers"})` to list configured enabled server IDs immediately. `details.connecting` includes only visible servers currently discovering a catalog without usable tools. For a known catalog the host must expose at least one tool to list its server. Cold IDs let the model choose which service to discover. Use `{mode:"names",server:"desktop"}` to enumerate visible, fully qualified tool names. Each page contains up to 32 names without schemas or activation. Pass its `nextOffset` as `offset` and copy its `revision` to continue. After a `stale_page` response restart at offset zero.

A fully qualified query or a server paired with an exact remote name activates only the matched tool. Use `{server:"desktop",query:"ui_find",exact:true}` to require a name match. An ambiguous query returns candidate server IDs. Supply the original configured ID in `server` to disambiguate. If a remote name also spells another tool's qualified name, the response lists both visible choices. Set `nameKind:"qualified"` for the directory spelling or `nameKind:"raw"` for the remote spelling. Capability queries continue to use the ranked search and activation budgets.

Session startup performs local configuration/cache setup, then connects uncached
servers in the background by default. With `onDemand: true`, a cold server starts when selected explicitly, by a unique qualified prefix, or normally by a query containing its configured ID as a separate word. A cached catalog remains searchable by capability. For `windows-desktop.ps1` or a direct `Sbroenne.WindowsMcp.exe` command, on-demand capability search requires explicit selection via the server field, the ID alone or at the start of the query, or a qualified tool name. An incidental mention in an unrelated search leaves the desktop idle. `/mcp-status` shows connections in progress. A names query or server-scoped search waits only for the selected server.
An unscoped capability search waits for relevant discovery to avoid false
misses and ambiguous raw names. A cached tool call joins its own connection. Concurrent callers share the connection attempt. Cancelling a
search or a cached-tool waiter stops that wait without cancelling another
caller's connection. Shutdown/reload cancels and closes the old runtime.

On hosts with `registerPendingNamespace`, a connection without usable tools
publishes its pending `mcp__<server>` namespace until the attempt settles.
The original configured ID is the alias. If enabled IDs share a normalized
prefix, use the explicit server directory. An existing claim by a different
extension leaves the directory usable and is shown in `/mcp-status`.
Waiting grants no activation or execution rights.

An absent or empty server configuration is a valid empty catalog. In that state,
`mcp_search_tools` returns `details: { status: "unconfigured", matches: [] }`
without connecting, activating tools, writing activation history, or failing the
containing Codemode script. MCP search only discovers configured integrations;
it is not itself a web search engine. `/mcp-status` and `/mcp-tools` report the
same empty state. Invalid configuration, `--no-mcp`, cancelled requests, and a
runtime that has not started or has stopped remain explicit failures. Discovery
already in progress still waits instead of returning an empty result early.

Tool descriptions keep their full sanitized instructions within the existing
2 MiB complete-catalog and cache bounds. The host-only `fullDescription` follows
the tool through registry wrappers into Codemode's paged `describeTools`; catalog
summaries remain capped at 1,000 characters. Cache fingerprint
domain separation invalidates earlier abbreviated entries so they are discovered
again instead of pretending a truncated description is complete.
Cache admission includes the entry metadata and JSON envelope. If one server's
catalog cannot fit on its own, caching returns false without evicting its previous
entry or another server's cache; the live catalog remains available.

A transient connection or discovery failure keeps the last fully registered
catalog searchable and its activated tools available. `/mcp-status` retains the
connection error; the next explicit tool call reconnects without requiring
`/mcp-reload`. Once a replacement catalog arrives, it must register completely
before becoming eligible; rejected catalogs and tools removed by the server do
not inherit the old catalog's availability.

Successful `mcp_search_tools` activation records an intent in the current session
branch, only for tools the host actually activated: names ignored by a host tool
policy (such as an allowlist) are reported as not activated and never recorded. Reload and session reopen restore only tools whose exact server/tool
identity, workspace and configuration still match the available catalog.
Cached catalogs remain lazy and are checked against the server before a call;
uncached tools become active when background discovery confirms them. Removed,
disabled or renamed tools are not restored. Changing configuration requires a
new search to activate its tools. Navigating the session tree uses that branch's
latest activation state.

A remote tool activated by other means (not through search) stays active while
its server's catalog still contains it, including after later discovery or
reconnects. It is not recorded, so startup, reload, session reopen and tree
navigation apply only the recorded search intent.

Records contain tool names and identity hashes, not connection settings or
credentials. Because the configuration digest covers header, environment and
argument values, each identity is an HMAC under a random machine-local key
(`~/.sp/agent/mcp-activation.key`, created on first use), so a copied session
file cannot be used to test guesses of those secrets offline. A session opened
with a different key, or a missing/unreadable key, restores no activations;
without a usable key, intent is not recorded.

Repeating a search without changing intent does not append another record. A
changed search appends only the changed identities; a full snapshot replaces
them once the deltas since the previous snapshot would be at least as large, so
persisted data grows linearly with activation changes. At most 2,048 intents are
retained; recording a changed identity for an existing name makes it the most
recent, and the least recently recorded identity is displaced when that bound is
reached. Existing sessions without these records begin with
remote tools deferred and acquire records on subsequent searches. Tool failures
are never automatically replayed.

## Global configuration

Create `~/.sp/agent/config/mcp.json`. The optional `$schema` below enables editor completion and diagnostics for this bridge. For offline use, point it at a local copy of [mcp.schema.json](schemas/mcp.schema.json).

```json
{
  "version": 1,
  "$schema": "https://raw.githubusercontent.com/dragonbaba/super-pi/main/packages/mcp-bridge/schemas/mcp.schema.json",
  "allowProjectConfig": false,
  "servers": {
    "godot": {
      "enabled": true,
      "transport": "stdio",
      "command": "C:\\absolute\\path\\to\\node.exe",
      "args": ["C:\\absolute\\path\\to\\godot-mcp\\server.js", "--project", "${workspace}"],
      "cwd": "${workspace}",
      "envFrom": ["GODOT_PATH"],
      "startupTimeoutMs": 30000,
      "toolTimeoutMs": 120000,
      "maxTools": 64
    }
  }
}
```

Set `command` to the absolute path of one existing, non-symlink executable or launcher. Put each argument in a separate `args` entry, including arguments containing spaces. On Windows, the launcher runs `.cmd` and `.bat` files through `cmd.exe`. `${workspace}` may be used in `args` and `cwd`. The child environment is an allowlist consisting of basic OS process variables, explicit `envFrom` names, and explicit `env` values.

### Streamable HTTP

```json
{
  "version": 1,
  "allowProjectConfig": false,
  "servers": {
    "engine": {
      "transport": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "${ENV:MCP_ENGINE_TOKEN}"
      }
    }
  }
}
```

Use `"transport": "sse"` for a legacy SSE endpoint. Remote URLs require HTTPS; loopback HTTP is allowed for local engine integrations. Redirects and cross-origin transport endpoints are rejected so configured authorization headers cannot be silently forwarded elsewhere.

For OAuth, replace the `Authorization` header with `"oauth": true`, or `"oauth": {"scope": "tools.read", "clientId": "registered-client", "callbackPort": 49152}`. A fixed client ID requires a registered loopback callback port; otherwise configure CIMD below or use a server that supports dynamic registration. Run `/mcp-login engine`, open the displayed authorization URL, and complete the browser flow. Login uses PKCE and a state-checked `http://127.0.0.1:<port>/callback`, closes after completion/cancellation, and expires after three minutes. Ordinary connections do not open browsers or start registration automatically.

### Client ID Metadata Documents (CIMD)

For a server that advertises `client_id_metadata_document_supported: true`,
configure your own publicly reachable HTTPS client metadata document:

```json
"oauth": {
  "clientMetadataUrl": "https://your-domain.example/oauth/super-pi.json",
  "callbackPort": 49152
}
```

Publish the following JSON at that URL, replacing the example domain with a host
you control. Serve it as `application/json` without authentication or redirects.
The `client_id` must exactly match the configured URL, and `redirect_uris` must
include the exact loopback callback port. This bridge uses Super Pi's identity;
do not copy another application's client document, including upstream Pi's.

```json
{
  "client_id": "https://your-domain.example/oauth/super-pi.json",
  "client_name": "Super Pi MCP",
  "client_uri": "https://github.com/dragonbaba/super-pi",
  "application_type": "native",
  "redirect_uris": ["http://127.0.0.1:49152/callback"],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "token_endpoint_auth_method": "none"
}
```

There is no built-in hosted document or default CIMD URL. `clientMetadataUrl`
accepts a canonical HTTPS URL of at most 4096 characters with a non-root path,
no credentials, dot segments or fragment, and requires `callbackPort`. Unlike
authorization-server metadata URLs, loopback HTTP is not accepted. The bridge
preserves the URL exactly, without normalization; the authorization server fetches
and validates the document. Super Pi does not fetch it or host it on the callback
listener. Publishing and keeping that document consistent is the operator's responsibility.

Existing/pre-registered client information takes priority (including `clientId`
if both settings are present). Without existing information, the SDK uses CIMD
only when advertised, and otherwise attempts dynamic registration. A server that
supports neither requires a pre-registered client. Once CIMD is selected, a failed
authorization is reported without silently switching registration methods.
The URL client ID remains issuer-bound through code exchange, reopening and
refresh. Changing/removing the URL or changing the callback port isolates stored
credentials and requires login again. HTTP and SSE, trusted project overrides,
scope and `authServerMetadataUrl` use the same configuration and ownership rules.

### Issuer validation and authorization-server metadata

OAuth/OIDC discovery validates the metadata issuer before registration or token
requests, including when reusing stored discovery. Callback `iss` must match the
issuer bound to that login; it is required when the server advertises support.
Duplicate or mismatched issuers fail before code exchange. Legacy servers that
do not advertise support may omit `iss`. Discovery comparison removes at most one
trailing slash from each issuer, matching upstream Pi; all other characters must
match. The metadata issuer is preserved unchanged. Callback values and the issuer
bound to a login compare exactly, including case, encoding and trailing slashes.
Previously stored metadata is rediscovered on the first login or refresh to
recover issuer support flags omitted by older versions. Successful upgrades are
cached; failed discovery leaves existing credentials intact and requires a retry.

Stored tokens and client registrations must also carry the authorization server's
`issuer`. Caches from versions that did not save it cannot be used for requests or
refresh: run `/mcp-login <server>` to sign in again. That explicit login discards
unbound credentials and discovery only in its temporary draft, obtains fresh
credentials, and replaces the stored record after success. Failed or cancelled
migration preserves the old record, but does not make its credentials usable.
Old client secrets and refresh tokens are never assigned an issuer by inference.

Fixed `clientId` values are bound to the validated discovery issuer during the
explicit login, before code exchange. SDK retries cannot erase an operation's
issuer binding, fall back to an unbound fixed client, or silently register a new
client while refreshing. If an already-bound authorization server changes, first
verify the new server, then run `/mcp-logout <server>` and `/mcp-login <server>`.
Valid cached token lookups reuse the initial validation without repeated
discovery, JSON parsing or URL construction.

If the MCP server advertises the wrong authorization server, or none, configure
the correct **metadata document URL**:

```json
"oauth": {
  "authServerMetadataUrl": "https://identity.example.com/tenant/metadata.json"
}
```

This works with both HTTP and SSE transports and can be combined with `scope`,
`clientId` and `callbackPort`. The URL must use HTTPS (loopback HTTP is allowed)
and must not contain credentials or a fragment. OAuth and OIDC metadata documents
are supported; the path does not need to be a standard `.well-known` path.

The configured document supplies the initial issuer, which may differ from the
document's host/path and from the MCP server's advertised authorization server.
Protected resource and scope checks still apply. Callback `iss` and any SDK
rediscovery remain bound to that login's issuer. Metadata is validated and cached
with the credentials; reopening a valid cache or refreshing tokens reuses it.
Missing or outdated metadata is reloaded from the configured URL, preserving the
cached issuer so existing credentials cannot follow an issuer change. A failed
load stops authorization without falling back to another metadata document.
These requests retain the 1 MiB limit, cancellation and redirect restrictions,
and do not inherit MCP request headers. Changing or removing this setting changes
the credential identity: run `/mcp-login <server>` again.

This cache policy intentionally differs from upstream Pi v1.0.0, which reloads
configured metadata on each authorization flow. Repeating `/mcp-login <server>`
with the same configuration still reuses complete cached metadata. If the server
changes its endpoint addresses, run `/mcp-logout <server>` followed by
`/mcp-login <server>` to fetch fresh metadata. This trades automatic endpoint
updates for fewer requests and a stable cached issuer binding.

Credentials are isolated by server identity in `~/.sp/agent/mcp-auth.json`, using
the host's file locking and atomic persistence. Interactive login reserves a
bounded attempt, releases the lock during browser authorization, then re-reads
and merges the current file when committing. Another service's writes are
preserved; logout invalidates a pending login, and a second active login for the
same server is rejected. Cancellation removes its own reservation, with an expiry
for abandoned attempts. Sync and async access use the same lease parameters.
Metadata/token requests do not inherit MCP headers. OAuth and a static
`Authorization` header cannot be combined.

Successful authorization-code and refresh responses require a non-empty
`token_type`, matching upstream Pi v1.0.0. An empty string is rejected rather
than defaulted to `Bearer`; missing, null, or non-string `token_type` values
are still rejected by the SDK.
Invalid login or refresh responses do not replace saved credentials. An invalid
refresh response follows the SDK's existing explicit-reauthorization path.

If an OAuth server returns HTTP 401 or 403 with a Bearer
`error="insufficient_scope"` challenge, the bridge saves the requested scopes and
reports `authorization-required`. Run `/mcp-login <server-id>`, review the
authorization URL and consent screen, and then explicitly retry the denied tool.
The login combines configured scopes, previously granted scopes, and the new
request, removing duplicates while retaining case. A missing challenge scope
still requires explicit login using the known scopes. This flow never opens a
browser automatically, refreshes to try to gain permissions, or replays the
denied tool. An ordinary 401 without this challenge retains the existing single
refresh/retry; a plain 403 does not trigger authorization.

HTTP and SSE connections both report `authorization-required` with
`/mcp-login <server-id>` when token lookup or refresh requires explicit login.
This includes an ordinary 401 without a usable refresh token. A 401 alone is
not classified as a login requirement: a successful refresh can still connect,
and a second 401 is returned to the SDK after the single retry. Network errors,
cancellation and startup timeouts retain their existing classifications.

Scope requests are hints, not grants. They survive restart in the same credential
entry until consumed by a successful login or cleared by logout; changing the
OAuth configuration selects a different credential identity. Concurrent requests
are combined under the file lock, and requirements arriving during consent remain
for the next explicit login. Denial or cancellation preserves old credentials and
pending requirements. An explicit token-response scope is authoritative, even
when narrower than requested; an omitted scope retains the authorization request
scope (or the previous grant on refresh). A dynamically registered client whose
registered scope does not cover the step-up request (or whose registration did
not report one) is registered again for the combined scopes; a fixed `clientId`
is never replaced.

Challenge parsing is limited to 8,192 characters and accumulated scopes to
4,096 characters. Malformed, ambiguous or oversized challenge headers are not
accepted as scope requirements. They retain the ordinary response handling:
401 permits at most one refresh/retry, and 403 is returned to the SDK unchanged.
No scope hint is saved for an unrecognized challenge. Only Bearer scope
requirements are consumed: `resource_metadata` in a challenge does
not change discovery or the authorization server. Existing resource matching,
issuer validation, configured metadata URLs, PKCE and callback checks still apply.
Browser/provider interoperability needs testing against the chosen server; the
repository tests use offline OAuth responses, real loopback callbacks and MCP
HTTP/SSE transports, including a separate process writing during authorization.

## Project configuration

A trusted project may define `.sp/config/mcp.json` only when the global file sets
`"allowProjectConfig": true`. Both gates are checked before reading the project
file. Keep this disabled unless repositories containing MCP configuration are
fully trusted: a stdio MCP server is executable code with the user's permissions.

Project definitions may add servers or override individual fields of a global
server with the same ID. For example, a project can change only the timeout of a
global `docs` server. The [project schema](schemas/project-mcp.schema.json) accepts partial overrides. Keep it beside the global schema when using local copies.

```json
{
  "version": 1,
  "$schema": "https://raw.githubusercontent.com/dragonbaba/super-pi/main/packages/mcp-bridge/schemas/project-mcp.schema.json",
  "servers": {
    "docs": { "toolTimeoutMs": 60000 }
  }
}
```

The schemas describe supported fields and their authoring types. The bridge validates the merged configuration, paths, URL policy, environment references and size limits when it loads the files. It enforces string length in UTF-16 code units. JSON Schema counts Unicode code points.

Absent fields inherit the global value. Arrays and objects replace the entire
field: `headers: {}` clears configured headers, `args: []` clears arguments, and
`oauth: false` disables OAuth. `env: {}` clears explicit environment values;
`envFrom: []` clears additional inherited names. The basic OS environment
allowlist remains. Nested OAuth settings are not merged, and `null` is not a
deletion syntax for overrides. Use `enabled: false` to disable a server. New IDs
must provide a complete definition. The resulting configuration retains all
existing path, transport, OAuth and capacity validation, including 16 total
servers. Neither configuration file is rewritten.

If an override changes `transport`, `url`, `command`, `args` or `cwd`, it must
explicitly provide any needed `headers`, `oauth`, `env` and `envFrom`; these fields
are no longer inherited from the global target. Changing `transport` or `command`
also drops inherited arguments. Targets are compared as configured, before
expansion, so differently spelled equivalent paths/URLs can require explicit
settings too.

Each project definition, including an override, has its own project identity.
OAuth credentials and schema/activation identities include the canonical project
directory; global credentials and other projects' credentials are not reused.
Existing global OAuth keys stay compatible. Legacy unscoped project credentials
remain on disk but require a new explicit `/mcp-login`; they are not migrated or
automatically used. Global tool activation history cannot authorize a project
override. Search for its tools again to activate the project definition.

## Safety boundaries

- Super Pi runtime gate: `1.x` and legacy `0.84.x`.
- Validated schema metadata is cached under `~/.sp/agent/cache/mcp-schemas-v1.json` (2 MiB total, 16 entries, 30-day age bound). The filename is retained for upgrades. The current payload version is 3. Commands, URLs, environment values, and headers contribute to an in-memory configuration digest. Only an HMAC of that digest is persisted, using the existing `mcp-activation.key` with a schema-cache-specific domain. Cache metadata is unencrypted. The HMAC identifies the configuration and does not authenticate the whole file.
- Without a usable local key, schema caching is disabled and servers are discovered normally. A different key cannot reuse the previous cache. On load, the bridge replaces version-1 and version-2 caches with an empty current cache before rediscovery, even if the key is unavailable. If file permissions prevent replacement, the legacy file remains unused on disk. Previously copied legacy files are outside this upgrade's protection.
- Startup checks for a legacy cache before parsing global or trusted-project
  MCP configuration, so missing, empty, or invalid configuration cannot prevent
  migration. This preparation does not create a key, construct an MCP runtime,
  or load the MCP SDK. Valid version-3 caches stay unchanged. Missing caches
  are not created. Configured runtimes reuse the bounded read snapshot instead
  of reading and parsing the cache a second time; configuration errors still
  appear unchanged.
- Readable regular cache files within the size limit are also reset when their
  JSON is malformed or their top-level format lacks numeric version 3 or an
  `entries` array. A truncated legacy fingerprint is therefore scrubbed even
  when its version can no longer be parsed. The bridge also validates each entry
  and schema. Missing files, symlinks, directories, oversized files and read failures
  remain outside the replacement path. Failed replacements are never reused.
- A cache hit registers deferred tools without starting the MCP server; the first actual remote call connects and refreshes the cache. A cache miss follows the configured background or on-demand discovery mode.
- At most 16 configured servers and 128 tools per server. All pages of a server's tool catalog share a 2 MiB budget, including input and output schemas. Individual schemas can use the available space and remain subject to the depth and structure checks.
- Tool descriptions, errors, and text/resource output are stripped of ANSI/OSC/control sequences.
- Text is bounded to approximately 50 KiB; images are bounded to 5 MiB each and 10 MiB total. Response bodies are capped at 10 MiB, SSE events at 4 MiB, and content arrays at 256 items before conversion.
- With result recovery enabled, CodeMode can hold a valid MCP `audio` block (`audio/wav` or `audio/x-wav`, mono or stereo PCM16) on the host. Use `await show(result.ref)` to include it in a successful tool result on the official ChatGPT Astra route. The host rebuilds the WAV from samples. Audio can be saved in the session. The API route and other unsupported targets receive an omission notice.
- CodeMode excludes audio bytes, binary resource blobs and server `_meta` from its text and spill files. Structured output and ordinary server text remain visible, including any data a server explicitly embeds in those fields. Local source recovery has its own budget and lifetime.
- Calls support cancellation and hard total timeouts; pre-aborted calls do not create a new client, and oversized/aborted readers are explicitly cancelled.
- A disconnected server may reconnect before a new call. A failed or timed-out tool call is never automatically replayed because it may have performed a destructive action.
- Session shutdown closes every MCP client and stdio transport and clears stale remote-tool names.
- Tool results are data, not trusted instructions. Only configure MCP servers you trust.

## Activation

The package is loaded by the repository-owned `.sp/config/settings.json`. After changing the extension itself, fully restart Super Pi. After changing only `mcp.json`, use `/mcp-reload`; treat reload as terminal for that command.
