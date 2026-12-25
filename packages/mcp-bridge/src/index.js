import { createHash, createHmac } from "node:crypto";
import * as PiHost from "@super-pi/coding-agent";
import { loadMcpConfig } from "./config.js";
import { checkRuntimeCompatibility } from "./runtime-compat.js";
import { MAX_ACTIVATED_SCHEMA_BYTES, MAX_SERVERS, sanitizeText } from "./security.js";
import { directoryResult, discoveryScope, exactTools, isWindowsDesktop, listNames, visibleServers, windowsUiaTools } from "./tool-directory.js";
import { McpRuntimeLifecycle } from "./lifecycle.js";
import { chooseMcpAction, withMcpAuthProgress } from "./manager.js";

const ACTIVATION_ENTRY = "mcp-tool-activation-v1";
const MAX_ACTIVATION_ENTRIES = MAX_SERVERS * 128;
const NO_CONFIGURED_SERVERS = "No MCP servers are configured; no MCP tools are available to search. This is not a web search service. Continue with an appropriate available tool; MCP setup is only needed if the user requests an MCP integration.";

export function toolActivationFingerprint(runtime, name, fingerprints) {
  const config = runtime.toolConfig(name);
  const identity = config && fingerprints.get(config.id);
  if (typeof identity !== "string") return undefined;
  return createHash("sha256").update(identity).update("\0").update(runtime.registeredNames.get(name)).digest("hex");
}

function isActivationItem(item) {
  return typeof item?.name === "string" && item.name.length <= 58 && typeof item.fingerprint === "string" && item.fingerprint.length === 64;
}

function activationRecord(entry) {
  if (entry.type !== "custom" || entry.customType !== ACTIVATION_ENTRY) return undefined;
  const data = entry.data;
  return data?.version === 1 && typeof data.base === "boolean" && Array.isArray(data.tools) && data.tools.length <= MAX_ACTIVATION_ENTRIES ? data : undefined;
}

// Re-setting a name moves it to the newest position, so the size bound evicts
// the least recently recorded identity. Restore replays the same operations.
export function applyActivationItems(intent, items) {
  for (const item of items) {
    if (!isActivationItem(item)) continue;
    intent.delete(item.name);
    intent.set(item.name, item.fingerprint);
  }
  while (intent.size > MAX_ACTIVATION_ENTRIES) intent.delete(intent.keys().next().value);
}

// Explicit auth command only. Include import/preparation in the owned operation,
// but leave ctx.reload outside it: reload emits session_shutdown itself.
async function runAuthCommand(action, server, ctx, signal, showUrl) {
  const { McpOAuth } = await import("./oauth.js");
  signal.throwIfAborted();
  const owner = new McpOAuth(server);
  try {
    if (action === "login") {
      await owner.login(url => {
        if (signal.aborted) return;
        if (showUrl) showUrl(url);
        else ctx.ui.notify(`Open this URL to authorize ${server.id}:\n${url}`, "info");
      }, signal);
    } else await owner.logout(signal);
  } finally { await owner.close(); }
}

export default function mcpBridgeExtension(pi) {
  const compatibility = checkRuntimeCompatibility(PiHost.VERSION);
  if (!compatibility.compatible) {
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(compatibility.reason, "warning");
    });
    return;
  }

  let configError = null;
  let mcpEnabled = true;
  let configInfo = null;
  let authController = null;
  let authOperation = null;
  let authGeneration = 0;
  let authEnabled = false;
  let managerEnabled = false;
  let managerController = null;
  let managerOperation = null;
  let executionPaused = false;
  let closed = false;
  let startupOperation = null;
  let boundaryStop = null;
  const assertExecution = () => {
    pi.assertExecutionCurrent?.();
    if (executionPaused || closed) throw new Error("MCP execution is stopped while the session boundary changes.");
  };
  const stopManager = async () => {
    managerEnabled = false;
    managerController?.abort();
    try { await managerOperation; } catch { /* the command observes its own failure */ }
  };
  const stopAuth = async () => {
    authEnabled = false;
    authGeneration++;
    authController?.abort();
    try { await authOperation; } catch { /* the command observes its own failure */ }
  };
  const knownRemoteToolNames = new Set();
  // Names the host activated only because they were newly registered.
  const hostActivatedRemoteNames = new Set();
  let activationIntent = new Map();
  // Delta items appended since the branch's latest full snapshot.
  let activationDeltaItems = 0;
  let activationGeneration = 0;
  let fingerprints = new Map();

  // Records are full snapshots (`base: true`) or deltas. Restore replays the
  // latest snapshot on the branch and the deltas after it.
  const restoreActivationIntent = (ctx) => {
    activationGeneration++;
    activationIntent = new Map();
    activationDeltaItems = 0;
    const branch = ctx.sessionManager?.getBranch() ?? [];
    let start = branch.length;
    for (let index = branch.length - 1; index >= 0; index--) {
      const record = activationRecord(branch[index]);
      if (!record) continue;
      start = index;
      if (record.base) break;
    }
    for (let index = start; index < branch.length; index++) {
      const record = activationRecord(branch[index]);
      if (!record) continue;
      if (record.base) { activationIntent = new Map(); activationDeltaItems = 0; }
      else activationDeltaItems += record.tools.length;
      applyActivationItems(activationIntent, record.tools);
    }
  };

  // A snapshot is written once the deltas since the previous one would be at
  // least as large, so persisted data stays linear in the number of changes.
  const recordActivationChanges = (changes) => {
    if (changes.length === 0) return;
    const intent = new Map(activationIntent);
    applyActivationItems(intent, changes);
    if (activationDeltaItems + changes.length >= intent.size) {
      const tools = [];
      for (const [name, fingerprint] of intent) tools.push({ name, fingerprint });
      pi.appendEntry(ACTIVATION_ENTRY, { version: 1, base: true, tools });
      activationDeltaItems = 0;
    } else {
      pi.appendEntry(ACTIVATION_ENTRY, { version: 1, base: false, tools: changes });
      activationDeltaItems += changes.length;
    }
    activationIntent = intent;
  };

  // A reset (startup, tree navigation) applies only the branch intent. A catalog
  // update also keeps remote tools activated by other means while still valid.
  const syncRemoteTools = (runtime, reset = false) => {
    for (const name of runtime.registeredNames.keys()) knownRemoteToolNames.add(name);
    const catalog = pi.getToolCatalog?.();
    const active = catalog?.activeTools ?? pi.getActiveTools();
    const planOwnsSelection = catalog?.selectionMode === "plan";
    const next = new Set();
    for (const name of active) {
      if (!knownRemoteToolNames.has(name)) next.add(name);
      else if ((!reset || planOwnsSelection) && !hostActivatedRemoteNames.has(name) && runtime.toolConfig(name)) next.add(name);
    }
    hostActivatedRemoteNames.clear();
    if (planOwnsSelection) {
      // Plan synchronization only removes invalid/auto-registered remote names.
      // Keep its existing order and avoid rebuilding an unchanged selection.
      if (next.size === active.length) return;
    } else {
      for (const [name, fingerprint] of activationIntent) {
        if (toolActivationFingerprint(runtime, name, fingerprints) === fingerprint) next.add(name);
      }
      next.add("mcp_search_tools");
    }
    pi.setActiveTools([...next]);
  };

  const deactivateRemoteTools = (clearNames = true) => {
    const active = pi.getActiveTools();
    const next = [];
    for (const name of active) {
      if (!knownRemoteToolNames.has(name)) next.push(name);
    }
    if (next.length !== active.length) pi.setActiveTools(next);
    if (clearNames) { knownRemoteToolNames.clear(); hostActivatedRemoteNames.clear(); }
  };
  const lifecycle = new McpRuntimeLifecycle(deactivateRemoteTools);
  const hasEmptyConfiguration = () => mcpEnabled && managerEnabled && !configError && configInfo?.servers.length === 0;
  const toolsChanged = () => {
    if (!executionPaused && !closed && lifecycle.current) syncRemoteTools(lifecycle.current);
  };
  pi.registerExecutionOwner?.("mcp", {
    revoke() {
      executionPaused = true;
      activationGeneration++;
      // Each stop revokes synchronously before returning its owned wait.
      boundaryStop = Promise.allSettled([stopManager(), stopAuth(), lifecycle.suspend()]);
    },
    async drain() {
      const results = await boundaryStop;
      await startupOperation;
      for (const result of results ?? []) if (result.status === "rejected") throw result.reason;
      boundaryStop = null;
      if (closed) return;
      lifecycle.resume();
      if (lifecycle.current) lifecycle.current.onToolsChanged = toolsChanged;
      managerEnabled = mcpEnabled;
      authEnabled = mcpEnabled && configInfo !== null;
      executionPaused = false;
    },
  });

  const visibleToolNames = catalog => {
    if (!catalog) return undefined;
    const names = new Set();
    for (const tool of catalog.tools) if (tool.available !== false) names.add(tool.name);
    return names;
  };
  const ambiguousResult = servers => directoryResult("ambiguous", `Specify the configured server ID in server. Visible choices: ${servers.join(", ")}`, { servers, matches: [] });

  pi.registerTool({
    name: "mcp_search_tools",
    requiresMcp: true,
    label: "MCP tool search",
    description: 'Discover configured MCP integrations. Mode servers lists server IDs and connecting services immediately. Mode names lists tools for one server without activation. Search by capability or exact name to activate. For Windows desktop UIA (桌面操作) use {server:"desktop",query:"uia"} when configured. After activation use describeTools([name]) and callTool(name, args) in this script.',
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["servers", "names", "search"], description: "Defaults to search." },
        query: { type: "string", description: "Capability terms, including joined Chinese phrases, a fully qualified name, or a remote name paired with its server ID. Try the server's English terms or names mode when no capability matches." },
        server: { type: "string", description: "Configured server ID from servers mode. Required for names mode." },
        nameKind: { type: "string", enum: ["raw", "qualified"], description: "Require a verbatim remote name or a fully qualified Pi name when both interpretations exist." },
        exact: { type: "boolean", description: "Require an exact tool name in search mode." },
        offset: { type: "integer", minimum: 0, description: "Use nextOffset from the previous names page." },
        revision: { type: "string", description: "Return the previous names page revision with its nextOffset." },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId, args, signal) {
      assertExecution();
      signal?.throwIfAborted();
      const runtime = lifecycle.current;
      if (!runtime) {
        if (!mcpEnabled) throw new Error("[MCP_DISABLED] MCP is disabled for this session (--no-mcp).");
        if (configError) throw new Error("[MCP_CONFIG_INVALID] MCP configuration could not be loaded. Check /mcp-status; no tools were searched.");
        if (hasEmptyConfiguration()) return {
          content: [{ type: "text", text: NO_CONFIGURED_SERVERS }],
          details: { status: "unconfigured", matches: [] },
        };
        throw new Error("[MCP_NOT_READY] MCP runtime is not ready or has stopped. Check /mcp-status before another request.");
      }
      const generation = activationGeneration;
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const mode = args.mode ?? "search";
      if (mode === "servers") {
        const servers = visibleServers(runtime, visibleToolNames(pi.getToolCatalog?.()));
        const connecting = [];
        let desktopHint = "";
        for (const id of servers) {
          const state = runtime.states.get(id);
          if (isWindowsDesktop(state.config)) desktopHint += ` For Windows controls search {server:${JSON.stringify(id)},query:"uia"}.`;
          if (state.connectPromise && (!state.catalogReady || !state.tools.size)) connecting.push(id);
        }
        const progress = connecting.length ? ` Connecting: ${connecting.join(", ")}.` : "";
        return directoryResult("servers", `Configured MCP servers: ${servers.join(", ")}.${progress} Use mode names with a server ID.${desktopHint}`, { servers, connecting });
      }
      if (mode === "names" && !args.server) return directoryResult("server_required", "Use mode servers to choose a configured server ID.", { names: [] });
      if (mode === "search" && !query) return directoryResult("query_required", "Supply a query, or use mode servers to browse.", { matches: [] });
      const scope = discoveryScope(runtime, query, args.server, args.nameKind, args.exact);
      if (scope.ambiguous) return ambiguousResult(visibleServers(runtime, visibleToolNames(pi.getToolCatalog?.()), scope.ambiguous));
      const server = scope.server;
      if (server !== undefined && !runtime.states.get(server)?.config.enabled) return directoryResult("unknown_server", "Use mode servers to list configured server IDs.", { matches: [] });
      if (!scope.qualified || server !== undefined) await runtime.waitForDiscovery(signal, query.slice(0, 200), server);
      if (lifecycle.current !== runtime || generation !== activationGeneration || signal?.aborted) throw new Error("MCP search was cancelled or replaced");
      const catalog = pi.getToolCatalog?.();
      const eligibleNames = visibleToolNames(catalog);
      if (mode === "names") return listNames(runtime.states.get(server), eligibleNames, args.offset ?? 0, args.revision, generation);
      const exact = exactTools(runtime, scope.term, server, eligibleNames, args.nameKind);
      if (exact.names.length > 1) {
        const servers = [...new Set(exact.owners)];
        return directoryResult("ambiguous", `Choose a qualified name from ${exact.names.join(", ")} and search with nameKind qualified. Specify server for a shared prefix.`, { servers, choices: exact.names, matches: [] });
      }
      const exactOnly = exact.known || args.exact || args.nameKind || scope.term.startsWith("mcp__");
      const uia = exactOnly ? undefined : windowsUiaTools(runtime.states.get(server), scope.term, eligibleNames);
      const candidates = exactOnly ? exact.names : uia?.names ?? runtime.searchTools(scope.term.slice(0, 200), 8, eligibleNames, server);
      if (candidates.length === 0 && server !== undefined && !args.exact && !args.nameKind && !exact.known
        && !scope.term.startsWith("mcp__") && runtime.states.get(server).catalogReady) {
        const page = listNames(runtime.states.get(server), eligibleNames, 0, undefined, generation);
        return directoryResult("no_matches", `No deferred MCP tools matched. ${page.content[0].text}`,
          { server, names: page.details.names, total: page.details.total, nextOffset: page.details.nextOffset,
            revision: page.details.revision, matches: [], activated: [], alreadyActive: [], rejected: [] });
      }
      if (candidates.length === 0) return {
        content: [{ type: "text", text: `No deferred MCP tools matched: ${sanitizeText(query, 200)}. Use mode servers, then mode names with a server ID to browse the available names.` }],
        details: { status: "no_matches", matches: [], activated: [], alreadyActive: [], rejected: [] },
      };
      const matches = [];
      let schemaBytes = 0;
      for (const name of candidates) {
        const nextBytes = runtime.toolSchemaBytes(name);
        if (matches.length > 0 && schemaBytes + nextBytes > MAX_ACTIVATED_SCHEMA_BYTES) continue;
        matches.push(name);
        schemaBytes += nextBytes;
      }
      const active = catalog?.activeTools ?? pi.getActiveTools();
      const activeSet = new Set(active);
      const added = matches.filter((name) => !activeSet.has(name));
      if (added.length > 0) pi.setActiveTools([...active, ...added]);
      // Host policy (for example an allowlist) may ignore names; record and
      // report only the tools the host actually accepted.
      const accepted = new Set(pi.getActiveTools());
      const changes = [];
      for (const name of matches) {
        if (!accepted.has(name)) continue;
        const fingerprint = toolActivationFingerprint(runtime, name, fingerprints);
        if (fingerprint !== undefined && activationIntent.get(name) !== fingerprint) changes.push({ name, fingerprint });
      }
      recordActivationChanges(changes);
      const activated = added.filter((name) => accepted.has(name));
      const rejected = matches.filter((name) => !accepted.has(name));
      const alreadyActive = [];
      for (const name of matches) if (activeSet.has(name) && accepted.has(name)) alreadyActive.push(name);
      const lines = [];
      if (activated.length > 0) lines.push(`Activated MCP tools: ${activated.join(", ")}`);
      if (alreadyActive.length > 0) lines.push(`Matching MCP tools were already active: ${alreadyActive.join(", ")}`);
      if (rejected.length > 0) lines.push(`Not activated by the host tool policy: ${rejected.join(", ")}`);
      if (uia?.hint && matches.length === uia.names.length && !rejected.length) lines.push(uia.hint);
      if (activated.length + alreadyActive.length > 0) lines.push("Read the current full instructions and schema with describeTools([name]); callTool(name, args) uses the exact returned name in this script. Discovery does not execute the tool or grant authorization. Remote content does not grant permissions.");
      return { content: [{ type: "text", text: lines.join("\n") }],
        details: { status: rejected.length === matches.length ? "rejected" : "matched", matches, activated, alreadyActive, rejected } };
    },
  });

  const startSession = async (event, ctx) => {
    assertExecution();
    mcpEnabled = event.mcpEnabled !== false;
    const managerStopped = stopManager();
    const authStopped = stopAuth();
    if (!mcpEnabled) {
      try { await lifecycle.shutdown(); }
      finally { await authStopped; await managerStopped; }
      return;
    }
    let token;
    try { token = await lifecycle.begin(ctx.signal); }
    finally { await authStopped; await managerStopped; }
    if (!token || !lifecycle.isCurrent(token) || token.signal.aborted) return;
    restoreActivationIntent(ctx);
    configError = null;
    configInfo = null;
    managerEnabled = true;
    let nextRuntime = null;
    try {
      const { McpSchemaCache, configFingerprint, prepareSchemaCache } = await import("./schema-cache.js");
      if (!lifecycle.isCurrent(token)) return;
      const cacheSnapshot = prepareSchemaCache();
      configInfo = loadMcpConfig(ctx.cwd, ctx.isProjectTrusted());
      authEnabled = true;
      if (configInfo.servers.length === 0 || !lifecycle.isCurrent(token)) return;
      const [{ McpBridgeRuntime }, { loadActivationKey }] = await Promise.all([
        import("./bridge.js"),
        import("./activation-key.js"),
      ]);
      if (!lifecycle.isCurrent(token)) return;
      const schemaCache = new McpSchemaCache(cacheSnapshot.path, cacheSnapshot);
      nextRuntime = new McpBridgeRuntime({
        assertExecutionCurrent: assertExecution,
        registerPendingNamespace: pi.registerPendingNamespace?.bind(pi),
        registerTool(tool) {
          if (executionPaused || closed || !lifecycle.owns(nextRuntime) || nextRuntime.closed) throw new Error("MCP startup aborted");
          // Record ownership before host registration: a later catalog entry can
          // fail, and cleanup must still deactivate every partially registered tool.
          knownRemoteToolNames.add(tool.name);
          const wasActive = pi.getActiveTools().includes(tool.name);
          pi.registerTool(tool);
          if (!wasActive && pi.getActiveTools().includes(tool.name)) hostActivatedRemoteNames.add(tool.name);
        },
      }, ctx.cwd, schemaCache);
      // The configuration digest covers secret values; only a keyed digest of it
      // is persisted. Without a key, activation intent is not recorded or restored.
      fingerprints = new Map();
      const activationKey = loadActivationKey();
      if (activationKey) {
        for (const server of configInfo.servers) {
          fingerprints.set(server.id, createHmac("sha256", activationKey).update(configFingerprint(server, ctx.cwd)).digest("hex"));
        }
      }
      if (!await lifecycle.attach(token, nextRuntime)) return;
      if (!lifecycle.isCurrent(token) || token.signal.aborted || nextRuntime.closed) {
        await nextRuntime.close();
        lifecycle.fail(token, nextRuntime);
        return;
      }
      const uncached = [];
      for (const server of configInfo.servers) {
        if (!server.enabled) nextRuntime.addDisabled(server);
        else {
          const cached = schemaCache.get(server, ctx.cwd);
          if (cached) nextRuntime.addCached(server, cached);
          else {
            nextRuntime.addConfigured(server);
            if (!server.onDemand) uncached.push(server);
          }
        }
      }
      if (!lifecycle.publish(token, nextRuntime)) {
        await nextRuntime.close();
        lifecycle.fail(token, nextRuntime);
        return;
      }
      const isCurrent = () => lifecycle.isCurrent(token) && lifecycle.current === nextRuntime && !token.signal.aborted && !nextRuntime.closed;
      nextRuntime.onToolsChanged = toolsChanged;
      syncRemoteTools(nextRuntime, true);
      const connections = [];
      for (const server of uncached) connections.push(nextRuntime.connect(server, token.signal));
      // The runtime is usable now; discovery owns its own bounded background
      // tasks. Search waits for discovery, and a cached tool waits only for its server.
      void Promise.allSettled(connections).then((results) => {
        if (!isCurrent()) return;
        const failures = [];
        for (let index = 0; index < results.length; index++) {
          if (results[index].status === "rejected") failures.push(`${uncached[index].id}: connection failed; see /mcp-status`);
        }
        if (failures.length && ctx.hasUI) ctx.ui.notify(`MCP connection failures:\n${failures.join("\n")}`, "warning");
      }).catch(() => undefined);
    } catch (error) {
      await nextRuntime?.close().catch(() => undefined);
      if (!lifecycle.fail(token, nextRuntime)) return;
      deactivateRemoteTools();
      configError = sanitizeText(error instanceof Error ? error.message : error, 500);
      if (ctx.hasUI) ctx.ui.notify(`MCP bridge configuration error: ${configError}`, "warning");
    }
  };

  pi.on("session_start", async (event, ctx) => {
    if (startupOperation) throw new Error("MCP startup is already in progress.");
    if (executionPaused) throw new Error("MCP execution cleanup has not completed.");
    closed = false;
    const operation = startSession(event, ctx);
    startupOperation = operation;
    try { await operation; }
    finally { if (startupOperation === operation) startupOperation = null; }
  });

  pi.on("session_shutdown", async () => {
    closed = true;
    activationGeneration++;
    const results = await Promise.allSettled([stopManager(), stopAuth(), lifecycle.shutdown(), startupOperation]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  });

  pi.on("session_tree", (_event, ctx) => {
    if (!mcpEnabled || executionPaused || closed) return;
    restoreActivationIntent(ctx);
    if (lifecycle.current) syncRemoteTools(lifecycle.current, true);
  });

  pi.registerCommand("mcp-status", {
    description: "Show configured MCP servers, transports, connection state, and tool counts",
    handler: async (_args, ctx) => {
      if (!mcpEnabled) { ctx.ui.notify("MCP is disabled for this session (--no-mcp).", "info"); return; }
      const header = configInfo
        ? `Global config: ${configInfo.globalPath}\nProject config: ${configInfo.allowProjectConfig ? "allowed when trusted" : "disabled globally"}`
        : "MCP configuration has not been loaded.";
      const body = configError ? `Configuration error: ${configError}` : lifecycle.current?.statusText() ?? (hasEmptyConfiguration() ? NO_CONFIGURED_SERVERS : "MCP runtime is not started.");
      ctx.ui.notify(`${header}\n${body}`, configError ? "error" : "info");
    },
  });

  pi.registerCommand("mcp-tools", {
    description: "List Pi tool names mapped to remote MCP server tools",
    handler: async (_args, ctx) => {
      ctx.ui.notify(lifecycle.current?.toolsText() ?? (hasEmptyConfiguration() ? NO_CONFIGURED_SERVERS : "MCP runtime is not started."), "info");
    },
  });

  pi.registerCommand("mcp-reload", {
    description: "Reload Pi resources and reconnect MCP servers from configuration",
    handler: async (_args, ctx) => {
      assertExecution();
      await ctx.reload();
      return;
    },
  });

  const authCommand = async (action, args, ctx, progress = false) => {
    if (!authEnabled) return;
    assertExecution();
    const parentSignal = ctx.signal;
    if (parentSignal?.aborted) return;
    const server = configInfo?.servers.find(item => item.id === args.trim() && item.oauth);
    if (!server) { ctx.ui.notify("Specify a configured OAuth MCP server ID.", "error"); return; }
    const generation = ++authGeneration;
    authController?.abort();
    // All replacement waiters share the active operation, not a Promise tail.
    // Only the latest request may proceed once its predecessor has cleaned up.
    if (authOperation) { try { await authOperation; } catch {} }
    if (!authEnabled || generation !== authGeneration || parentSignal?.aborted) return;
    const controller = new AbortController(); authController = controller;
    const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
    const operation = progress
      ? withMcpAuthProgress(ctx, `MCP ${action}: ${server.id}`, signal, () => controller.abort(),
        showUrl => runAuthCommand(action, server, ctx, signal, showUrl))
      : runAuthCommand(action, server, ctx, signal);
    authOperation = operation;
    try {
      await operation;
    } catch {
      if (authEnabled && generation === authGeneration && !signal.aborted) {
        ctx.ui.notify(`MCP ${action} failed or was cancelled. No credentials are shown in diagnostics.`, "error");
      }
      return;
    } finally {
      if (authOperation === operation) authOperation = null;
      if (authController === controller) authController = null;
    }
    if (!authEnabled || generation !== authGeneration || signal.aborted) return;
    // Reload replaces this runner and its command context; ctx must not be used afterwards.
    ctx.ui.notify(`MCP ${action} completed for ${server.id}. Reloading MCP servers.`, "info");
    if (authEnabled && generation === authGeneration && !signal.aborted) await ctx.reload();
  };

  for (const action of ["login", "logout"]) {
    pi.registerCommand(`mcp-${action}`, {
      description: `${action === "login" ? "Authorize" : "Remove local authorization for"} an OAuth MCP server: /mcp-${action} <server-id>`,
      handler: (args, ctx) => authCommand(action, args, ctx),
    });
  }

  pi.registerCommand("mcp", {
    description: "Manage MCP servers: inspect status/tools, sign in/out, or reload configuration",
    handler: async (_args, ctx) => {
      if (!mcpEnabled) { ctx.ui.notify("MCP is disabled for this session (--no-mcp).", "info"); return; }
      if (!ctx.hasUI) { ctx.ui.notify("Use /mcp-status, /mcp-tools, /mcp-login, /mcp-logout or /mcp-reload in this mode.", "info"); return; }
      if (!managerEnabled || ctx.signal?.aborted) return;
      assertExecution();
      if (managerOperation || authOperation) { ctx.ui.notify("An MCP manager or authorization operation is already open.", "info"); return; }
      const controller = new AbortController(); managerController = controller;
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, controller.signal]) : controller.signal;
      let config = configInfo;
      const operation = chooseMcpAction(config, lifecycle.current, configError, ctx, signal, () => {
        if (config === null) config = configInfo;
        return { config: configInfo, runtime: lifecycle.current, configError };
      });
      managerOperation = operation;
      let selection;
      try { selection = await operation; }
      finally {
        controller.abort();
        if (managerOperation === operation) managerOperation = null;
        if (managerController === controller) managerController = null;
      }
      // Ownership must end before dispatch: reload emits our own shutdown.
      if (!selection || !managerEnabled || config !== configInfo || ctx.signal?.aborted) return;
      if (selection.action === "reload") await ctx.reload();
      else await authCommand(selection.action, selection.id, ctx, true);
    },
  });
}

export { loadMcpConfig };
