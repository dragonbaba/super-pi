import { sanitizeText } from "./security.js";

const LIST_BREAKS = /[\r\n\t]+/gu;

function serverDetails(server, runtime) {
  const state = runtime?.states.get(server.id);
  return `${server.id}: ${state?.status ?? (server.enabled ? "not started" : "disabled")}\n`
    + `Source: ${server.source}; transport: ${server.transport}; tools: ${state?.tools.size ?? 0}`
    + (state?.error ? `\n${sanitizeText(state.error, 240)}` : "");
}

const STATE_LABELS = {
  connected: "已连接", connecting: "连接中", cached: "已缓存", disconnected: "未连接",
  closed: "已关闭", error: "连接失败", disabled: "已禁用", "not started": "未启动",
};

function stateLabel(status) {
  return Object.hasOwn(STATE_LABELS, status) ? STATE_LABELS[status] : sanitizeText(status, 60);
}

async function browseTools(server, state, ctx, signal) {
  const names = [], rows = [], descriptions = [];
  if (state) {
    for (const [name, tool] of state.tools) {
      const label = sanitizeText(name, 160);
      names.push(label);
      if (ctx.mode === "tui") {
        const description = sanitizeText(tool.description, 1000);
        descriptions.push(description);
        rows.push({ label, meta: description.replace(LIST_BREAKS, " ") });
      }
    }
  }
  if (ctx.mode !== "tui") {
    await ctx.ui.select(`MCP tools: ${server.id}`, ["Back"], {
      signal, details: names.length ? names.join("\n") : "No tools are available. Refresh status after discovery finishes.",
    });
    return;
  }
  const title = `MCP  /  ${server.id}  /  工具`;
  if (!names.length) {
    await ctx.ui.select(title, ["返回"], { signal, kind: "question", menu: {}, details: "暂无可用工具。发现完成后可刷新状态。" });
    return;
  }
  const resume = {};
  while (!signal.aborted) {
    const choice = await ctx.ui.select(title, names, {
      signal, menu: { rows, searchable: true, resume, confirmLabel: "详情", cancelLabel: "返回" },
    });
    if (signal.aborted || choice === undefined) return;
    const index = resume.index ?? names.indexOf(choice);
    if (index < 0 || names[index] !== choice) return;
    await ctx.ui.select(`${title}  /  ${choice}`, ["返回"], {
      signal, kind: "question", menu: {}, details: descriptions[index] || "该工具未提供说明。",
    });
  }
}

// Explicit snapshots only. Neither navigation nor viewing a tool starts discovery or invokes it.
export async function chooseMcpAction(config, runtime, configError, ctx, signal, snapshot) {
  const tui = ctx.mode === "tui";
  let selectedId;
  const root = {};
  while (!signal.aborted) {
    if (snapshot) ({ config, runtime, configError } = snapshot());
    const servers = configError ? [] : config?.servers ?? [];
    const labels = [], rows = [];
    for (const server of servers) {
      const state = runtime?.states.get(server.id);
      const status = state?.status ?? (server.enabled ? "not started" : "disabled");
      const count = state?.tools.size ?? 0;
      if (server.id === selectedId) root.index = labels.length;
      labels.push(`${server.id} — ${status}; ${count} tools`);
      if (tui) rows.push({
        label: server.id, status: stateLabel(status), meta: `${count} 个工具`,
        tone: status === "connected" ? "success" : status === "error" ? "error" : status === "connecting" ? "warning" : "muted",
      });
    }
    let choice;
    if (tui && servers.length && !configError) {
      rows.push({ label: "刷新状态" }, { label: "管理操作" });
      choice = await ctx.ui.select("MCP  /  服务器", [...labels, "Refresh status", "Actions"], {
        signal, menu: { rows, resume: root, confirmLabel: "管理", footer: [
          { key: "r", index: labels.length, label: "刷新" },
          { key: "tab", index: labels.length + 1, label: "操作" },
        ] },
      });
      if (signal.aborted) return;
      selectedId = servers[root.index]?.id;
      if (choice === "Actions") {
        choice = await ctx.ui.select("MCP  /  操作", ["Refresh status", "Reload configuration"], {
          signal, menu: { rows: [{ label: "刷新状态" }, { label: "重新加载配置" }], cancelLabel: "返回" },
        });
        if (choice === undefined) continue;
      }
    } else if (tui) {
      const details = configError ? `配置错误：${configError}` : "尚未配置 MCP 服务器。";
      choice = await ctx.ui.select("MCP  /  服务器", [...labels, "刷新状态", "重新加载配置"], { signal, kind: "question", details });
      if (choice === "刷新状态") choice = "Refresh status";
      if (choice === "重新加载配置") choice = "Reload configuration";
    } else {
      const details = configError ? `Configuration error: ${configError}`
        : `${servers.length ? "Select a server to inspect tools or manage authorization." : "No MCP servers are configured."}\nRefresh status updates this snapshot. Escape closes the manager.`;
      choice = await ctx.ui.select("MCP servers", [...labels, "Refresh status", "Reload configuration"], { signal, details });
    }
    if (signal.aborted || choice === undefined) return;
    if (choice === "Refresh status") continue;
    if (choice === "Reload configuration") return { action: "reload" };
    const server = servers[labels.indexOf(choice)];
    if (!server) return;
    selectedId = server.id;
    const submenu = {};
    while (!signal.aborted) {
      if (snapshot) {
        const current = snapshot();
        if (current.config !== config || current.configError) break;
        runtime = current.runtime;
      }
      const state = runtime?.states.get(server.id);
      const actions = tui ? ["View tools", "Refresh status", "Information"] : ["Back", "View tools", "Refresh status"];
      if (server.oauth) actions.push("Sign in", "Sign out");
      const panel = [
        { label: "浏览工具", meta: `${state?.tools.size ?? 0} 个工具` },
        { label: "刷新状态" }, { label: "服务器信息", meta: server.transport },
        { label: "登录授权" }, { label: "退出授权" },
      ];
      const action = tui
        ? await ctx.ui.select(`MCP  /  ${server.id}  ·  ${stateLabel(state?.status ?? (server.enabled ? "not started" : "disabled"))}`,
          actions, { signal, menu: { rows: panel, resume: submenu, cancelLabel: "返回" } })
        : await ctx.ui.select(`MCP: ${server.id}`, actions, { signal, details: serverDetails(server, runtime) });
      if (signal.aborted || (!tui && action === undefined)) return;
      if (action === undefined || action === "Back") break;
      if (action === "Refresh status") continue;
      if (action === "Sign in" || action === "Sign out") return { action: action === "Sign in" ? "login" : "logout", id: server.id };
      if (action === "Information") {
        await ctx.ui.select(`MCP  /  ${server.id}`, ["返回"], { signal, kind: "question", menu: {}, details: serverDetails(server, runtime) });
      }
      if (action === "View tools") await browseTools(server, state, ctx, signal);
    }
  }
}

// The existing auth owner supplies cancellation and owns this entire promise,
// including selector disposal and auth cleanup. No detached UI/auth work.
export async function withMcpAuthProgress(ctx, title, signal, cancel, run) {
  let view;
  let settled = false;
  let failed = false;
  let failure;
  let details = "Working… Escape or Cancel stops this operation.";
  const showUrl = (url) => {
    if (signal.aborted || settled) return;
    details = `Open this URL to authorize:\n${sanitizeText(url, 16384)}\n\nWaiting for authorization. Escape or Cancel stops this operation.`;
    view?.abort();
  };
  // Attach the rejection observer before opening any dialog.
  const pending = Promise.resolve().then(() => { signal.throwIfAborted(); return run(showUrl); }).then(
    () => { settled = true; view?.abort(); },
    error => { failed = true; failure = error; settled = true; view?.abort(); },
  );
  try {
    while (!settled && !signal.aborted) {
      view = new AbortController();
      const options = { signal: AbortSignal.any([signal, view.signal]), details };
      if (ctx.mode === "tui") options.kind = "question";
      await ctx.ui.select(title, [ctx.mode === "tui" ? "取消" : "Cancel"], options);
      if (!settled && !view.signal.aborted && !signal.aborted) { cancel(); break; }
    }
  } finally {
    if (!settled) cancel();
    view?.abort();
    await pending;
  }
  signal.throwIfAborted();
  if (failed) throw failure;
}
