// Protocol/status fixture only. This process does not analyze HTML or JavaScript.
import { spawn } from "node:child_process";
import { TYPESCRIPT_PROJECT_PROGRESS_TITLE } from "../../packages/lsp/src/project-progress.ts";
const mode = process.argv[2];
const ownedChild = mode === "owned-descendant" ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true }) : undefined;
let buffer = Buffer.alloc(0);
let navigationReady = false, progressCreated = false;
let resolveFixes = false;
function send(message) {
  const body = JSON.stringify({ jsonrpc: "2.0", ...message });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
}
function handle(message) {
  if (message.id === "project-load" && !message.method) {
    send({ method: "$/progress", params: { token: "project-load", value: { kind: "begin", title: TYPESCRIPT_PROJECT_PROGRESS_TITLE } } });
    if (mode === "navigation-ready") setTimeout(() => {
      navigationReady = true;
      send({ method: "$/progress", params: { token: "project-load", value: { kind: "end" } } });
    }, 60);
  } else if (message.method === "textDocument/didOpen" && mode.startsWith("navigation-")) {
    if (mode === "navigation-unsupported" && !progressCreated) {
      progressCreated = true;
      send({ method: "$/progress", params: { token: "unrelated", value: { kind: "begin", title: "Formatting one document" } } });
      send({ method: "$/progress", params: { token: "unrelated", value: { kind: "end" } } });
    }
    if (mode !== "navigation-unsupported" && !progressCreated) {
      progressCreated = true;
      send({ id: "project-load", method: "window/workDoneProgress/create", params: { token: "project-load" } });
    }
  } else if (message.method === "textDocument/references" || message.method === "textDocument/definition") {
    const uri = message.params.textDocument.uri;
    const location = { uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };
    send({ id: message.id, result: navigationReady ? [location, { uri: uri.replace(/example\.ts$/, "definition.ts"), range: location.range }] : [location] });
  } else if (message.method === "initialize") {
    const capabilities = mode.startsWith("push") ? {} : { diagnosticProvider: {} };
    const actions = message.params.capabilities.textDocument.codeAction;
    resolveFixes = mode === "push-silent" && actions.codeActionLiteralSupport?.codeActionKind.valueSet.includes("source.fixAll") && actions.resolveSupport?.properties.includes("edit");
    if (resolveFixes) capabilities.codeActionProvider = { resolveProvider: true };
    send({ id: message.id, result: { capabilities } });
  } else if (message.method === "textDocument/diagnostic") {
    if (mode === "error") send({ id: message.id, error: { code: -32603, message: "synthetic diagnostic failure" } });
    else send({ id: message.id, result: mode === "missing-report" ? {} : { kind: "full", items: [] } });
  } else if (message.method === "textDocument/didOpen" && (mode === "push-missing-report" || mode === "push-null-report")) {
    send({ method: "textDocument/publishDiagnostics", params: {
      uri: message.params.textDocument.uri, ...(mode === "push-null-report" ? { diagnostics: null } : {}),
    } });
  } else if (message.method === "textDocument/didOpen" && (mode === "push-empty" || mode === "push-provisional")) {
    send({ method: "textDocument/publishDiagnostics", params: { uri: message.params.textDocument.uri, diagnostics: [] } });
    if (mode === "push-provisional") setTimeout(() => send({ method: "textDocument/publishDiagnostics", params: {
      uri: message.params.textDocument.uri,
      diagnostics: [{ message: "synthetic late analysis error", severity: 1, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }],
    } }), 40);
  } else if (message.method === "textDocument/codeAction") {
    const uri = message.params.textDocument.uri;
    const action = { title: "synthetic fix", kind: "source.fixAll" };
    if (mode === "push-silent") send({ id: message.id, result: resolveFixes ? [{ ...action, data: { uri } }] : [] });
    else send({ id: message.id, result: [{ ...action, edit: fixEdit(uri) }] });
  } else if (message.method === "codeAction/resolve" && resolveFixes) {
    send({ id: message.id, result: { ...message.params, edit: fixEdit(message.params.data.uri) } });
  } else if (message.method === "workspace/symbol") send({ id: message.id, result: ownedChild ? [{ name: String(ownedChild.pid) }] : [] });
  else if (message.method === "shutdown") send({ id: message.id, result: null });
  else if (message.method === "exit") process.exit(0);
}
function fixEdit(uri) {
  return { changes: { [uri]: [{ range: { start: { line: 0, character: 10 }, end: { line: 0, character: 11 } }, newText: "2" }] } };
}
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const size = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + size) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + size).toString());
    buffer = buffer.subarray(end + 4 + size); handle(message);
  }
});
