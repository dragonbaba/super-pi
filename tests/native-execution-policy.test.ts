import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { getEventListeners } from "node:events";
import { SessionExecutionPolicy } from "../packages/coding-agent/src/core/execution-policy.ts";
import { createExtensionRuntime } from "../packages/coding-agent/src/core/extensions/loader.ts";
import { ExtensionRunner } from "../packages/coding-agent/src/core/extensions/runner.ts";
import { SessionManager } from "../packages/coding-agent/src/core/session-manager.ts";
import type { SessionPermissionMode } from "../packages/coding-agent/src/core/permission-mode.ts";
import { consumePermissionPathApproval } from "../packages/coding-agent/src/core/files/file-invocation.ts";
import { createReadToolDefinition } from "../packages/coding-agent/src/core/tools/read.ts";
import { createLsToolDefinition } from "../packages/coding-agent/src/core/tools/ls.ts";
import { attachSearchExclusions, bindSearchExclusions, consumeSearchExclusions, consumeToolPath, consumeToolPathBinding, releaseSearchExclusions } from "../packages/coding-agent/src/core/files/tool-path-authorization.ts";
import { MAX_SEARCH_EXCLUSIONS_PER_CALL } from "../packages/coding-agent/src/core/sandbox/mxc-file-limits.mjs";
import { matchesExcluded, sameOrInsideRelativePath } from "../packages/coding-agent/src/core/tools/grep.ts";
import { consumeBrowserExecAuthorization } from "../packages/coding-agent/src/core/files/extension-permissions.ts";
import { consumeDelegatedTaskPolicies } from "../packages/extensions/subagent/delegation.ts";
import { parentExecutionTool } from "../packages/coding-agent/src/core/files/subagent-execution.ts";
import { windowsLexerCounters } from "../packages/coding-agent/src/core/shell-policy/syntax/windows.ts";

async function fixture(t: TestContext, config = {}, environment: "sandbox" | "trusted-host" = "sandbox", mode?: SessionPermissionMode, directories: readonly string[] = []) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sp-native-policy-")));
    const runtime = createExtensionRuntime(), manager = SessionManager.inMemory(root);
    runtime.appendEntry = (customType, data) => { manager.appendCustomEntry(customType, data); };
    const ctx: any = { cwd: root, hasUI: false, signal: new AbortController().signal,
        sessionManager: manager, ui: {} };
    const owner = new SessionExecutionPolicy(runtime, environment, config, mode, directories);
    t.after(async () => { owner.dispose(); await runtime.executionBoundary.dispose(); await fs.rm(root, { recursive: true }); });
    function event(toolName: string, input: object) { return { type: "tool_call", toolName, input, toolCallId: "test-call" } as any; }
    function definition(name: string) { const d: any = { name }; owner.registerDefinition(d); return d; }
    return { root, runtime, manager, get branch() { return manager.getEntries(); }, ctx, owner, event, definition };
}

test("native search authority carries primary and additional executable exclusions", async t => {
    const extra = await fixture(t, {}, "trusted-host", "host-write");
    const f = await fixture(t, {}, "trusted-host", "host-write", [extra.root]);
    const input = { pattern: "needle", path: "." };
    const invocation = await f.owner.authorize(f.event("grep", input), f.ctx);
    const binding = consumeToolPathBinding(input, "grep", "test-call");
    assert.equal(binding?.scope?.workspace, f.root); assert.deepEqual(binding?.scope?.directories, [extra.root]);
    invocation.release(); await f.runtime.executionBoundary.transition(() => undefined);
    assert.throws(() => binding!.assertCurrent(), /expired|changed/);
});

test("native sandbox denies unsupported aliases and respects exact deny before broad allow", async t => {
    const f = await fixture(t, { rules: [{ tool: "*", decision: "allow" }, { tool: "powershell", command: "blocked", decision: "deny" }] });
    await assert.rejects(f.owner.authorize(f.event("powershell", { command: "blocked" }), f.ctx, f.definition("powershell")), /Explicitly denied/);
    await assert.rejects(f.owner.authorize(f.event("bash", { command: "echo x" }), f.ctx, f.definition("bash")), /SANDBOX_UNSUPPORTED/);
    await assert.rejects(f.owner.authorize(f.event("powershell", { command: "ok" }), f.ctx, { name: "powershell" } as any), /SANDBOX_UNSUPPORTED/);
});

test("sandbox delegation requires built-in parent routing and keeps cwd within granted workspaces", async t => {
    for (const mode of ["read-only", "sandbox-write"] as const) {
        const f = await fixture(t, {}, "sandbox", mode);
        const definition = parentExecutionTool({ name: "subagent" } as any);
        assert.equal(f.owner.supports(definition), false);
        f.runtime.openSubagentExecution = () => { throw new Error("not launched"); };
        assert.equal(f.owner.supports({ name: "subagent" } as any), false);
        assert.equal(f.owner.supports(definition), true);
        const input = { agent: "reader", task: "read", cwd: f.root };
        (await f.owner.authorize(f.event("subagent", input), f.ctx, definition)).release();
        await assert.rejects(f.owner.authorize(f.event("subagent", { ...input, cwd: path.dirname(f.root) }), f.ctx, definition), /outside the workspace/);
    }
});

test("host lookup authorizes the selected spelling and holds it when the literal appears", async t => {
    const actual = "a b", typed = "a\u3000b";
    for (const blocked of [actual, typed]) {
        const f = await fixture(t, { rules: [{ tool: "*", path: blocked, decision: "deny" }] }, "trusted-host", "host-write");
        await fs.mkdir(path.join(f.root, actual));
        await fs.writeFile(path.join(f.root, actual, "file"), "authorized");
        const tools = ["read", "grep", "find", "ls", "ast_search"];
        for (const tool of tools) {
            const input = { path: typed + (tool === "read" || tool === "ast_search" ? "/file" : "") };
            if (blocked === actual) await assert.rejects(f.owner.authorize(f.event(tool, input), f.ctx), /Explicitly denied/);
            else {
                const grant = await f.owner.authorize(f.event(tool, input), f.ctx);
                assert.equal(consumeToolPath(input, tool, "test-call"), path.join(f.root, input.path.replace(typed, actual)));
                grant.release();
            }
        }
        const input = { path: typed + "/file" };
        const pending = blocked === typed ? await f.owner.authorize(f.event("read", input), f.ctx) : undefined;
        await fs.mkdir(path.join(f.root, typed));
        await fs.writeFile(path.join(f.root, typed, "file"), "literal");
        if (pending) {
            const result = await createReadToolDefinition(f.root).execute("test-call", input, undefined, undefined, f.ctx);
            assert.equal((result.content[0] as any).text, "authorized");
            assert.match((result.content[1] as any).text, /\[Read path\].*path="a b\/file"$/);
            pending.release();
            await assert.rejects(f.owner.authorize(f.event("read", input), f.ctx), /Explicitly denied/);
        } else {
            const grant = await f.owner.authorize(f.event("read", input), f.ctx);
            assert.equal(consumeToolPath(input, "read", "test-call"), path.join(f.root, typed, "file"));
            grant.release();
        }
    }
});

test("sandbox observation authorizes guest-only paths while preserving workspace and explicit deny", async t => {
    const f = await fixture(t, { rules: [{ tool: "*", path: "blocked", decision: "deny" }] }, "sandbox", "sandbox-write");
    for (const [tool, target] of [["read", ".artifacts/guest.txt"], ["ls", "guest-only-directory"]]) {
        (await f.owner.authorize(f.event(tool!, { path: target }), f.ctx, f.definition(tool!))).release();
    }
    await assert.rejects(f.owner.authorize(f.event("read", { path: "blocked/guest.txt" }), f.ctx, f.definition("read")), /Explicitly denied/);
    await assert.rejects(f.owner.authorize(f.event("read", { path: "../outside.txt" }), f.ctx, f.definition("read")), /outside the workspace/);
    const host = await fixture(t, {}, "trusted-host", "host-write");
    await assert.rejects(host.owner.authorize(host.event("read", { path: "missing.txt" }), host.ctx), { code: "ENOENT" });
});

test("search scopes enforce nested deny/ask on explicit and default roots without widening scoped allow", async t => {
    for (const mode of ["read-only", "sandbox-write", "host-write"] as const) {
        for (const decision of ["deny", "ask"] as const) {
            const f = await fixture(t, { rules: [{ tool: "*", decision: "allow" }, { tool: "*", path: "private", decision }] },
                mode === "host-write" ? "trusted-host" : "sandbox", mode);
            await fs.mkdir(path.join(f.root, "private")); await fs.mkdir(path.join(f.root, "public"));
            await fs.writeFile(path.join(f.root, "private/secret.txt"), "secret");
            await fs.symlink(path.join(f.root, "private"), path.join(f.root, "alias"), process.platform === "win32" ? "junction" : "dir");
            for (const tool of ["grep", "find", "ls"]) {
                const definition = f.definition(tool);
                for (const target of [undefined, ".", "private", "alias", "private/secret.txt"]) {
                    await assert.rejects(f.owner.authorize(f.event(tool, { path: target, pattern: "secret" }), f.ctx, definition),
                        decision === "deny" ? /Explicitly denied/ : /APPROVAL_REQUIRED/);
                }
                (await f.owner.authorize(f.event(tool, { path: "public" }), f.ctx, definition)).release();
            }
        }
    }
    const f = await fixture(t, { rules: [{ tool: "find", path: "public", decision: "allow" }] });
    await fs.mkdir(path.join(f.root, "public"));
    const definition = f.definition("find");
    (await f.owner.authorize(f.event("find", { path: "public" }), f.ctx, definition)).release();
    await assert.rejects(f.owner.authorize(f.event("find", {}), f.ctx, definition), /APPROVAL_REQUIRED/);
    await assert.rejects(f.owner.authorize(f.event("find", { path: ".." }), f.ctx, definition), /outside the workspace/);
});

test("native LSP write grants bind root, exact input and lifetime; preview remains read-only", async t => {
    const f = await fixture(t, {}, "trusted-host", "host-write");
    await fs.mkdir(path.join(f.root, "src")); await fs.mkdir(path.join(f.root, ".sp"));
    await fs.writeFile(path.join(f.root, "src/example.ts"), "const n = 1;");
    f.ctx.signal = undefined; // SDK contexts borrow the boundary signal when no caller signal exists.
    const input = { root: "src", path: "example.ts", write: true };
    const invocation = await f.owner.authorize(f.event("lsp_fix", input), f.ctx);
    const grant = consumePermissionPathApproval(input, "test-call", "lsp_fix")!;
    assert.equal(grant.canonicalTarget, await fs.realpath(path.join(f.root, "src/example.ts")));
    assert.equal(grant.revocationSignal, f.runtime.executionBoundary.signal);
    assert.equal(consumePermissionPathApproval(input, "test-call", "lsp_fix"), undefined);
    input.root = ".";
    assert.throws(() => invocation.consume(input, "test-call", "lsp_fix"), /changed after authorization/);
    invocation.release();
    const metadataEdit = { root: ".sp", path: "config.ts", write: true };
    const metadataInvocation = await f.owner.authorize(f.event("lsp_fix", metadataEdit), f.ctx);
    const metadataGrant = consumePermissionPathApproval(metadataEdit, "test-call", "lsp_fix")!;
    assert.equal(metadataGrant.canonicalTarget, path.join(await fs.realpath(path.join(f.root, ".sp")), "config.ts"));
    metadataInvocation.release();
    f.runtime.executionBoundary.register("plan-fixture", { revoke() {}, async drain() {}, toolSelectionMode: () => "plan" });
    await assert.rejects(f.owner.authorize(f.event("lsp_fix", { ...input, root: "src" }), f.ctx), /Plan mode/);
    const preview = { ...input, root: "src", write: false };
    (await f.owner.authorize(f.event("lsp_fix", preview), f.ctx)).release();
    assert.equal(consumePermissionPathApproval(preview, "test-call", "lsp_fix"), undefined);
    await f.runtime.executionBoundary.transition(() => undefined);
    assert.throws(() => grant.assertCurrent!(), /expired/); assert.equal(grant.revocationSignal?.aborted, true);
    const sandbox = await fixture(t, {}, "sandbox", "sandbox-write");
    await assert.rejects(sandbox.owner.authorize(sandbox.event("lsp_fix", input), sandbox.ctx, sandbox.definition("lsp_fix")), /SANDBOX_UNSUPPORTED/);
});

test("sandbox policy keeps @ workspaces distinct for observation and mutation", async t => {
    const f = await fixture(t, { rules: [{ tool: "*", path: "@private", decision: "deny" }] }, "sandbox", "sandbox-write");
    for (const tool of ["read", "write", "grep"]) {
        const definition = f.definition(tool);
        const input = { path: "private/file", content: "x", pattern: "x" };
        (await f.owner.authorize(f.event(tool, input), f.ctx, definition)).release();
        await assert.rejects(f.owner.authorize(f.event(tool, { ...input, path: "@private/file" }), f.ctx, definition), /Explicitly denied/);
    }
});

test("host policy distinguishes literal @ directories in both directions", async t => {
    for (const [blocked, allowed] of [["private", "@private"], ["@private", "private"]]) {
        const f = await fixture(t, { rules: [{ tool: "*", path: blocked, decision: "deny" }] }, "trusted-host", "host-write");
        for (const directory of [blocked, allowed]) {
            await fs.mkdir(path.join(f.root, directory));
            await fs.writeFile(path.join(f.root, directory, "file"), directory);
        }
        for (const tool of ["read", "grep", "find", "ls", "ast_search"]) {
            const suffix = tool === "read" ? "/file" : "";
            await assert.rejects(f.owner.authorize(f.event(tool, { path: blocked + suffix }), f.ctx), /Explicitly denied/);
            const input = { path: allowed + suffix };
            const grant = await f.owner.authorize(f.event(tool, input), f.ctx);
            assert.equal(consumeToolPath(input, tool, "test-call"), path.join(f.root, input.path));
            grant.release();
        }
        for (const operation of ["write", "edit"] as const) {
            const denied = { path: blocked + "/file", content: "denied", edits: [] };
            await assert.rejects(f.owner.authorize(f.event(operation, denied), f.ctx), /Explicitly denied/);
            await assert.rejects(f.owner.authorize(f.event("file_batch", { operations: [{ operation, ...denied }] }), f.ctx), /Explicitly denied/);
            const input = { ...denied, path: allowed + "/file" };
            const grant = await f.owner.authorize(f.event(operation, input), f.ctx);
            assert.equal(consumePermissionPathApproval(input, "test-call", operation)!.canonicalTarget, path.join(f.root, input.path));
            grant.release();
        }
    }
});

test("host paths authorize normalized targets and execute the bound read/search target", async t => {
    const f = await fixture(t, { rules: ["private", "@private"].map(path => ({ tool: "*", path, decision: "deny" })) }, "trusted-host", "host-write");
    for (const directory of ["private", "@private", "public", "@public"]) await fs.mkdir(path.join(f.root, directory));
    await fs.writeFile(path.join(f.root, "private/secret.txt"), "secret");
    await fs.writeFile(path.join(f.root, "@private/secret.txt"), "decoy");
    for (const tool of ["read", "grep", "find", "ls"]) {
        const suffix = tool === "read" ? "/secret.txt" : "";
        for (const prefix of ["", "@"]) await assert.rejects(
            f.owner.authorize(f.event(tool, { path: prefix + "private" + suffix }), f.ctx), /Explicitly denied/);
    }
    const file = path.join(f.root, "@public/example.txt"); await fs.writeFile(file, "expected content");
    for (const operation of ["write", "edit"]) {
        const input = { path: "@private/secret.txt", content: "denied", edits: [] };
        await assert.rejects(f.owner.authorize(f.event(operation, input), f.ctx), /Explicitly denied/);
        await assert.rejects(f.owner.authorize(f.event("file_batch", { operations: [{ ...input, operation }] }), f.ctx), /Explicitly denied/);
    }
    const write = { path: "@public/new.txt", content: "allowed" }, writeInvocation = await f.owner.authorize(f.event("write", write), f.ctx);
    assert.equal(consumePermissionPathApproval(write, "test-call", "write")!.canonicalTarget, path.join(await fs.realpath(f.root), "@public/new.txt"));
    writeInvocation.release();
    const read = createReadToolDefinition(f.root);
    const spellings = ["@public/example.txt", file], fromHome = path.relative(os.homedir(), file);
    // A task-owned TEMP can be on another Windows drive; ~/D:/... is not a valid home-relative spelling.
    if (!path.isAbsolute(fromHome)) spellings.push("~/" + fromHome.replaceAll("\\", "/"));
    for (const raw of spellings) {
        const input = { path: raw }, invocation = await f.owner.authorize(f.event("read", input), f.ctx);
        invocation.consume(input, "test-call", "read");
        const result = await read.execute("test-call", input, undefined, undefined, f.ctx);
        assert.match((result.content[0] as any).text, /expected content/); invocation.release();
    }
    const listing = { path: "@public" }, lsInvocation = await f.owner.authorize(f.event("ls", listing), f.ctx);
    const listed = await createLsToolDefinition(f.root).execute("test-call", listing, undefined, undefined, f.ctx);
    assert.match((listed.content[0] as any).text, /example.txt/); lsInvocation.release();
    // A newly appearing spelling must not redirect a read authorized via screenshot fallback.
    await fs.writeFile(path.join(f.root, "capture’s.txt"), "original variant");
    const variant = { path: "capture's.txt" }, bound = await f.owner.authorize(f.event("read", variant), f.ctx);
    await fs.writeFile(path.join(f.root, "capture's.txt"), "later spelling");
    const result = await read.execute("test-call", variant, undefined, undefined, f.ctx);
    assert.match((result.content[0] as any).text, /original variant/); bound.release();
    const changed = { path: "public" }, pending = await f.owner.authorize(f.event("find", changed), f.ctx);
    changed.path = "private";
    assert.throws(() => consumeToolPath(changed, "find", "test-call"), /path changed/); pending.release();
    const stale = { path: "public" }, expired = await f.owner.authorize(f.event("grep", stale), f.ctx);
    await f.runtime.executionBoundary.transition(() => undefined);
    assert.throws(() => consumeToolPath(stale, "grep", "test-call"), /expired/); expired.release();
});

test("native delegated tools receive exact one-call scopes and revoke with their parent", async t => {
    const f = await fixture(t, {}, "trusted-host", "host-write"); f.ctx.signal = undefined;
    await fs.mkdir(path.join(f.root, "src"));
    const task = { agent: "worker", task: "inspect", cwd: "src" };
    await assert.rejects(f.owner.authorize(f.event("subagent", task), f.ctx), /Parent execution channel is unavailable/);
    f.runtime.openSubagentExecution = () => { throw new Error("This authorization-only fixture must not execute a task"); };
    for (const input of [task, { tasks: [task, { ...task, readOnly: true }] }, { chain: [task] }]) {
        const invocation = await f.owner.authorize(f.event("subagent", input), f.ctx);
        const requests = "tasks" in input ? input.tasks! : "chain" in input ? input.chain! : [input];
        const grants = consumeDelegatedTaskPolicies(input, requests.map(item => item.cwd), f.root, "test-call");
        assert.equal(grants.length, requests.length); assert.equal(grants[0].canonicalCwd, await fs.realpath(path.join(f.root, "src")));
        assert.equal(grants[0].writable, true); if (grants.length === 2) assert.equal(grants[1].writable, false);
        assert.equal(grants[0].parentExecution?.profile.workspace, f.root);
        assert.equal(grants[0].parentExecution?.profile.mode, "host-write");
        assert.throws(() => consumeDelegatedTaskPolicies(input, requests.map(item => item.cwd), f.root, "test-call"), /delegation is missing/);
        invocation.release();
    }
    const browser = { code: "return 1" }, browserInvocation = await f.owner.authorize(f.event("browser_exec", browser), f.ctx);
    const browserGrant = consumeBrowserExecAuthorization(browser, "test-call"); browserInvocation.release();
    f.runtime.executionBoundary.register("plan-fixture", { revoke() {}, async drain() {}, toolSelectionMode: () => "plan" });
    const plan = await f.owner.authorize(f.event("subagent", task), f.ctx);
    assert.equal(consumeDelegatedTaskPolicies(task, [task.cwd], f.root, "test-call")[0].writable, false); plan.release();
    await assert.rejects(f.owner.authorize(f.event("browser_exec", browser), f.ctx), /Plan mode/);
    await f.runtime.executionBoundary.transition(() => undefined);
    assert.throws(() => browserGrant.assertCurrent(), /expired/);
    assert.equal(browserGrant.revocationSignal.aborted, true);
    const sandbox = await fixture(t, {}, "sandbox", "sandbox-write");
    for (const name of ["subagent", "browser_exec"])
        await assert.rejects(sandbox.owner.authorize(sandbox.event(name, {}), sandbox.ctx, sandbox.definition(name)), /SANDBOX_UNSUPPORTED/);
});

test("native delegation enforces scoped rules, exact identities and changed input", async t => {
    const f = await fixture(t, { rules: [{ tool: "*", path: "private", decision: "deny" }] }, "trusted-host", "host-write");
    f.runtime.openSubagentExecution = () => { throw new Error("This authorization-only fixture must not execute a task"); };
    await fs.mkdir(path.join(f.root, "private")); await fs.mkdir(path.join(f.root, "public"));
    await assert.rejects(f.owner.authorize(f.event("subagent", { agent: "worker", task: "inspect" }), f.ctx), /Explicitly denied/);
    const task = { agent: "worker", task: "inspect", cwd: "public", readOnly: false }, invocation = await f.owner.authorize(f.event("subagent", task), f.ctx);
    task.readOnly = true;
    assert.throws(() => invocation.consume(task, "test-call", "subagent"), /changed after authorization/); invocation.release();
    await fs.rename(path.join(f.root, "public"), path.join(f.root, "original-public")); await fs.mkdir(path.join(f.root, "public"));
    assert.throws(() => consumeDelegatedTaskPolicies(task, ["public"], f.root, "test-call"), /identity changed/);

    const fresh = { agent: "worker", task: "inspect", cwd: "public", readOnly: true };
    const serialized = JSON.stringify(fresh);
    const renewed = await f.owner.authorize(f.event("subagent", fresh), f.ctx);
    try {
        assert.equal(JSON.stringify(fresh), serialized);
        const [policy] = consumeDelegatedTaskPolicies(fresh, ["public"], f.root, "test-call");
        const current = await fs.stat(path.join(f.root, "public"), { bigint: true });
        assert.equal(policy.device, current.dev);
        assert.equal(policy.inode, current.ino);
        assert.throws(() => consumeDelegatedTaskPolicies(fresh, ["public"], f.root, "test-call"), /missing/);
    } finally { renewed.release(); }
});
test("ask never silently grants, and changed arguments cannot consume an approval", async t => {
    const f = await fixture(t, { approval: "never", rules: [{ tool: "powershell", decision: "ask" }] });
    await assert.rejects(f.owner.authorize(f.event("powershell", { command: "ok" }), f.ctx, f.definition("powershell")), /APPROVAL_REQUIRED/);
    const g = await fixture(t);
    const input = { command: "ok", inputs: [] };
    const grant = await g.owner.authorize(g.event("powershell", input), g.ctx, g.definition("powershell"));
    input.command = "different";
    assert.throws(() => grant.consume(input, "test-call", "powershell"), /changed after authorization/);
    grant.release();
});
test("Plan mode runs read-only shell commands, refuses the rest, and honors Plan's opt-in subcommands", async t => {
    const f = await fixture(t);
    let subcommands: { git?: string[] } | undefined;
    f.runtime.executionBoundary.register("plan-fixture", { revoke() {}, async drain() {}, toolSelectionMode: () => "plan", readOnlyShellSubcommands: () => subcommands });
    const run = (command: string) => f.owner.authorize(f.event("powershell", { command, inputs: [] }), f.ctx, f.definition("powershell"));
    for (const command of ["git status; git log --oneline -3", "Get-ChildItem -Recurse *.ts | Select-Object -First 5"]) (await run(command)).release();
    await assert.rejects(run("git status; Remove-Item x"), /Plan mode runs only read-only commands; this one is not: Remove-Item x/);
    await assert.rejects(run("git describe --tags"), /this one is not: git describe --tags/);
    subcommands = { git: ["describe"] };
    (await run("git describe --tags")).release();
});
test("host MCP calls ask for declared destructive tools and honor server-scoped rules", async t => {
    async function decide(rules: object[], name: string, destructive: boolean, server = name.slice(5, name.indexOf("__", 5)), mcpToolPrefix = `mcp__${server}__`): Promise<string> {
        const f = await fixture(t, { rules }, "trusted-host", "host-write");
        try { (await f.owner.authorize(f.event(name, {}), f.ctx, { name, mcpDestructive: destructive, mcpServer: server, mcpToolPrefix } as any)).release(); return "allow"; }
        catch (error: any) { return /APPROVAL_REQUIRED/.test(error.message) ? "ask" : /Explicitly denied/.test(error.message) ? "deny" : error.message; }
    }
    const tool = "mcp__github__delete_repo";
    assert.equal(await decide([], "mcp__github__get_issue", false), "allow");
    assert.equal(await decide([], tool, true), "ask");
    // The catch-all and an unanchored MCP allow glob are not a standing approval for destructive tools.
    assert.equal(await decide([{ tool: "*", decision: "allow" }], tool, true), "ask");
    assert.equal(await decide([{ tool: "mcp__*", decision: "allow" }], tool, true), "ask");
    for (const pattern of ["mcp__github__*", "mcp__github", tool]) assert.equal(await decide([{ tool: pattern, decision: "allow" }], tool, true), "allow");
    assert.equal(await decide([{ tool: "mcp__github", decision: "deny" }], "mcp__github__get_issue", false), "deny");
    assert.equal(await decide([{ tool: "mcp__github", decision: "deny" }], "mcp__githubx__get_issue", false), "allow");
    assert.equal(await decide([{ tool: "mcp__*", decision: "ask" }], "mcp__github__get_issue", false), "ask");
    assert.equal(await decide([{ tool: "mcp__github__get_*", decision: "deny" }, { tool: "mcp__github__*", decision: "allow" }], "mcp__github__get_issue", false), "deny");
    // Server IDs may contain `__`: rules for `github` never reach the distinct server `github__other`.
    const other = "mcp__github__other__delete_repo";
    for (const pattern of ["mcp__github", "mcp__github__*"]) assert.equal(await decide([{ tool: pattern, decision: "allow" }], other, true, "github__other"), "ask");
    assert.equal(await decide([{ tool: "mcp__github__other", decision: "allow" }], other, true, "github__other"), "allow");
    // Tool names normalize the server ID; a rule may spell the server as configured or as normalized.
    assert.equal(await decide([{ tool: "mcp__GitHub__*", decision: "deny" }], "mcp__github__get_issue", false, "GitHub", "mcp__github__"), "deny");
    for (const pattern of ["mcp__GitHub", "mcp__GitHub__delete*", "mcp__github__*", "mcp__github"])
        assert.equal(await decide([{ tool: pattern, decision: "allow" }], tool, true, "GitHub", "mcp__github__"), "allow", pattern);
    assert.equal(await decide([{ tool: "mcp__GitHub*", decision: "allow" }], tool, true, "GitHub", "mcp__github__"), "ask");
});

test("host-restricted runs workspace file work and read-only commands, and asks for other commands, MCP and outside paths", async t => {
    const f = await fixture(t, {}, "trusted-host", "host-restricted"), outside = await fixture(t);
    await fs.writeFile(path.join(f.root, "a.txt"), "a"); await fs.writeFile(path.join(outside.root, "b.txt"), "b");
    await fs.mkdir(path.join(f.root, "sub"));
    async function decide(name: string, input: object, definition: object = { name }): Promise<string> {
        try { (await f.owner.authorize(f.event(name, input), f.ctx, definition as any)).release(); return "allow"; }
        catch (error: any) { return /APPROVAL_REQUIRED/.test(error.message) ? "ask" : error.message; }
    }
    const far = path.join(outside.root, "b.txt").replaceAll("\\", "/");
    for (const [tool, command] of [
        ["bash", "ls; ".repeat(70)+"git status"], ["powershell", "Get-Item a.txt; ".repeat(70)+"git status"],
        ["bash", "rg key src/{first,second}.ts"], ["bash", "git --no-optional-locks -P diff --stat"],
        ["bash", "git status && ls -la"], ["bash", "mkdir build && touch build/a.txt"], ["bash", "rm a.txt; echo done > log.txt"],
        ["powershell", "Remove-Item a.txt; Get-ChildItem"], ["powershell", "New-Item -ItemType Directory out"],
    ]) assert.equal(await decide(tool, { command }), "allow", command);
    for (const [tool, command] of [
        // `cp a.txt sub` writes `sub/a.txt`, which may be a link out of the workspace.
        ["bash", "ls; ".repeat(70)+"rm -f changed"], ["powershell", "Get-Item a; ".repeat(70)+"Remove-Item a"],
        ["bash", "cp a.txt sub"], ["bash", "npm test"], ["bash", "rm \"$TARGET\""], ["bash", `cp -t ${path.dirname(far)} a.txt`], ["bash", `rm ${far}`], ["bash", `cat a.txt > ${path.dirname(far)}/c.txt`], ["powershell", "Remove-Item env:FOO"],
    ]) assert.equal(await decide(tool, { command }), "ask", command);
    // The class and the mutation analysis read one token table: one lex in restricted mode.
    const lexes = windowsLexerCounters.lexes;
    assert.equal(await decide("powershell", { command: "Remove-Item a.txt; Get-ChildItem" }), "allow");
    assert.equal(windowsLexerCounters.lexes - lexes, 1);
    assert.equal(await decide("read", { path: "a.txt" }), "allow");
    assert.equal(await decide("read", { path: far }), "ask");
    assert.equal(await decide("write", { path: "new.txt", content: "x" }), "allow");
    assert.equal(await decide("write", { path: path.join(outside.root, "new.txt"), content: "x" }), "ask");
    assert.equal(await decide("mcp__docs__search", {}, { name: "mcp__docs__search", mcpServer: "docs", mcpToolPrefix: "mcp__docs__" }), "ask");
    // The existing refusals still apply, and an explicit rule is the user's standing approval.
    assert.match(await decide("bash", { command: "rm -rf .git" }), /敏感目标禁止删除/);
    const g = await fixture(t, { rules: [{ tool: "bash", decision: "allow" }] }, "trusted-host", "host-restricted");
    (await g.owner.authorize(g.event("bash", { command: "npm test" }), g.ctx, { name: "bash" } as any)).release();
    assert.throws(() => new SessionExecutionPolicy(createExtensionRuntime(), "sandbox", {}, "host-restricted"), /disagree/);
});

test("all batch paths are checked before any native mutation is prepared", async t => {
    const f = await fixture(t, { rules: [{ tool: "file_batch", decision: "allow", path: "." }] });
    await assert.rejects(f.owner.authorize(f.event("file_batch", { operations: [
        { operation: "write", path: "ok.txt", content: "x" }, { operation: "write", path: "../escape.txt", content: "x" },
    ] }), f.ctx, f.definition("file_batch")), /workspace_escape/);
    assert.deepEqual(await fs.readdir(f.root), []);
});

test("canonical workspace selection protects additional roots through aliases and permits ordinary siblings", async t => {
    const additional = await fixture(t), f = await fixture(t, { rules: [{ tool: "*", decision: "allow" }] }, "trusted-host", "host-write", [additional.root]);
    for (const name of [".git", ".sp"]) {
        await fs.mkdir(path.join(additional.root, name));
        await fs.writeFile(path.join(additional.root, name, "config"), "protected");
    }
    await fs.writeFile(path.join(additional.root, "ordinary.txt"), "ordinary");
    await fs.symlink(additional.root, path.join(f.root, "alias"), process.platform === "win32" ? "junction" : "dir");
    for (const target of ["alias", "alias/.git/config", "alias/.sp/config"]) {
        await assert.rejects(f.owner.authorize(f.event("delete", { path: target }), f.ctx), /workspace_(root|git_root|sp_root)/);
    }
    const input = { path: "alias/ordinary.txt", content: "allowed" };
    const invocation = await f.owner.authorize(f.event("write", input), f.ctx);
    assert.equal(consumePermissionPathApproval(input, "test-call", "write")!.canonicalTarget, await fs.realpath(path.join(additional.root, "ordinary.txt")));
    invocation.release();
    await fs.mkdir(path.join(f.root, "..ordinary"));
    const sandbox = await fixture(t, {}, "sandbox", "sandbox-write", [additional.root]);
    await fs.symlink(additional.root, path.join(sandbox.root, "alias"), process.platform === "win32" ? "junction" : "dir");
    (await sandbox.owner.authorize(sandbox.event("read", { path: "alias/ordinary.txt" }), sandbox.ctx, sandbox.definition("read"))).release();
    (await f.owner.authorize(f.event("write", { path: "..ordinary/new.txt", content: "allowed" }), f.ctx)).release();
});

test("unavailable additional grants block their own paths without disabling the primary host workspace", async t => {
    const additional = await fixture(t), directory = path.join(additional.root, "grant");
    await fs.mkdir(directory);
    const f = await fixture(t, {}, "trusted-host", "host-write", [directory]);
    await fs.writeFile(path.join(f.root, "ordinary.txt"), "ordinary");
    await fs.rmdir(directory);
    (await f.owner.authorize(f.event("read", { path: "ordinary.txt" }), f.ctx)).release();
    (await f.owner.authorize(f.event("write", { path: "new.txt", content: "allowed" }), f.ctx)).release();
    await assert.rejects(f.owner.authorize(f.event("write", { path: path.join(directory, "new.txt"), content: "blocked" }), f.ctx), /unavailable|redirected/i);
    await fs.symlink(f.root, directory, process.platform === "win32" ? "junction" : "dir");
    (await f.owner.authorize(f.event("read", { path: "ordinary.txt" }), f.ctx)).release();
    await assert.rejects(f.owner.authorize(f.event("read", { path: path.join(directory, "ordinary.txt") }), f.ctx), /unavailable|redirected/i);
    const sandbox = await fixture(t, {}, "sandbox", "sandbox-write", [directory]);
    await assert.rejects(sandbox.owner.authorize(sandbox.event("ls", { path: "." }), sandbox.ctx, sandbox.definition("ls")), /unavailable|redirected/i);
});
test("native workspace leases retain original directory identity and revoke on transitions", async t => {
    const f = await fixture(t);
    const target = path.join(f.root, "input.txt"); await fs.writeFile(target, "input");
    const read = await f.owner.prepareInputRead(f.ctx, [target]);
    const workspace = await f.owner.prepareInputWorkspaceRead(f.ctx, [target]);
    await workspace.renew();
    assert.equal(workspace.binding.canonicalPath, await fs.realpath(f.root));
    await f.runtime.executionBoundary.transition(() => undefined);
    assert.throws(() => read.assertCurrent(), /expired/);
    assert.throws(() => workspace.assertCurrent(), /expired/);
    read.dispose(); workspace.dispose();
    assert.equal(read.diagnostics.weakReferences, 0); assert.equal(workspace.diagnostics.weakReferences, 0);
});
test("legacy grants are not widened after an explicit refusal", async t => {
    const f = await fixture(t, { rules: [{ tool: "powershell", decision: "ask" }] });
    f.ctx.hasUI = true; let prompts = 0; f.ctx.ui.select = async (_title: string, choices: string[]) => { prompts++; return choices[1]; };
    const e = f.event("powershell", { command: "exact" }), d = f.definition("powershell");
    await assert.rejects(f.owner.authorize(e, f.ctx, d), /User declined/);
    await assert.rejects(f.owner.authorize(e, f.ctx, d), /Explicitly denied/);
    assert.equal(prompts, 1); assert.equal((f.branch[0] as any).customType, "native-permission-denial-v2");
    f.manager.appendCustomEntry("session-permission-state-v1", { mode: "full-access", approvalPolicy: "never-ask" });
    await assert.rejects(f.owner.authorize(f.event("powershell", { command: "another" }), f.ctx, d), /LEGACY_PERMISSION_MIGRATION/);
});

for (const action of ["allow", "explain", "cancel", "abort"] as const) test(`native human approval waits without a deadline: ${action}`, { timeout: 10000 }, async t => {
    const { InteractiveMode } = await import("../packages/coding-agent/src/modes/interactive/interactive-mode.ts");
    const { Container } = await import("@super-pi/tui");
    const { initTheme } = await import("../packages/coding-agent/src/modes/interactive/theme/theme.ts");
    initTheme("dark");
    const f = await fixture(t, { rules: [{ tool: "controlled", decision: "ask" }] }, "trusted-host", "host-write");
    const mode: any = Object.create(InteractiveMode.prototype);
    mode.ui = { terminal: { rows: 24, columns: 80 }, setFocus() {}, requestRender() {}, showOverlay() { return { hide() {} }; } };
    mode.editor = new Container(); mode.editorContainer = new Container();
    mode.disposeActiveSelector = () => {};
    const abort = new AbortController();
    f.ctx.signal = abort.signal; f.ctx.hasUI = true;
    t.after(() => { abort.abort(); mode.cancelExtensionDialogs(); });
    let shown!: () => void, inputShown!: () => void;
    const visible = new Promise<void>(resolve => { shown = resolve; });
    const inputVisible = new Promise<void>(resolve => { inputShown = resolve; });
    f.ctx.ui.select = (title: string, choices: string[], opts: any) => {
        const pending = mode.showExtensionSelector(title, choices, opts); shown(); return pending;
    };
    f.ctx.ui.input = (title: string, placeholder: string | undefined, opts: any) => {
        const pending = mode.showExtensionInput(title, placeholder, opts); inputShown(); return pending;
    };
    t.mock.timers.enable({ apis: ["setInterval"] });
    let settled = false;
    const run = f.owner.authorize(f.event("controlled", {}), f.ctx).then(
        grant => { grant.release(); return "allowed"; },
        error => error.message,
    ).finally(() => { settled = true; });
    await visible;
    const selector = mode.extensionSelector;
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, "absence must not cancel approval or grant execution");
    assert.equal(mode.extensionSelector, selector);
    assert.deepEqual(f.owner.listRefusals(f.ctx), []);
    if (action === "abort") abort.abort();
    else if (action === "cancel") selector.cancel();
    else {
        selector.render(80);
        if (action === "allow") selector.handleInput("\x1b[A");
        else {
            selector.handleInput("\x1b[B"); selector.handleInput("\x1b[B");
            selector.handleInput("\r");
            assert.equal(mode.extensionSelector, selector, "stale focus cannot settle approval");
            assert.match(selector.render(80).join("\n"), /› 拒绝并说明原因/);
        }
        selector.handleInput("\r");
        if (action === "explain") {
            await inputVisible;
            const input = mode.extensionInput;
            t.mock.timers.tick(24 * 60 * 60 * 1000);
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.equal(settled, false, "a refusal explanation also waits for the user");
            assert.equal(mode.extensionInput, input);
            input.handleInput("Keep this request blocked"); input.handleInput("\r");
        }
    }
    const result = await run;
    if (action === "allow") assert.equal(result, "allowed");
    else if (action === "explain") assert.match(result, /User declined.*Keep this request blocked/);
    else if (action === "cancel") assert.match(result, /APPROVAL_CANCELLED/);
    else assert.match(result, /abort/i);
    assert.equal(mode.extensionSelector, undefined);
    assert.equal(mode.extensionInput, undefined);
    if (action !== "abort") assert.equal(f.owner.listRefusals(f.ctx).length, action === "explain" ? 1 : 0);
    assert.equal(getEventListeners(abort.signal, "abort").length, 0, "closed dialogs release their cancellation listeners");
});

test("cancelled approvals never persist; explicit reasons and revocations survive disk restore", async t => {
    const f = await fixture(t, { rules: [{ tool: "powershell", decision: "ask" }] }, "trusted-host", "host-write");
    const manager = SessionManager.create(f.root, path.join(f.root, "history"));
    manager.appendMessage({ role: "user", content: "permission fixture", timestamp: 1 });
    f.ctx.sessionManager = manager; f.ctx.hasUI = true;
    f.runtime.appendEntry = (type, data) => { manager.appendCustomEntry(type, data); };
    let selection: number | undefined, explanation: string | undefined, prompts = 0;
    f.ctx.ui.select = async (_title: string, choices: string[], options: any) => {
        prompts++; assert.equal(options.timeout, undefined); assert.equal(options.kind, "permission");
        assert.match(options.details, /cwd:/); return selection === undefined ? undefined : choices[selection];
    };
    f.ctx.ui.input = async (_title: string, _placeholder: string | undefined, options: any) => {
        assert.equal(options.timeout, undefined); return explanation;
    };
    const event = f.event("powershell", { command: "Write-Output fixture" });
    await assert.rejects(f.owner.authorize(event, f.ctx), /APPROVAL_CANCELLED/);
    selection = 2;
    await assert.rejects(f.owner.authorize(event, f.ctx), /APPROVAL_CANCELLED/);
    assert.deepEqual(f.owner.listRefusals(f.ctx), []); assert.equal(manager.getEntryCount(), 1);
    selection = 0; (await f.owner.authorize(event, f.ctx)).release();
    selection = 2; explanation = "Keep this request blocked";
    await assert.rejects(f.owner.authorize(event, f.ctx), /User declined.*Keep this request blocked/);
    assert.equal(prompts, 4);
    const refused = f.owner.listRefusals(f.ctx)[0]!;
    assert.equal(refused.source, "explicit"); assert.equal(refused.reason, explanation);
    f.owner.dispose();

    const runtime = createExtensionRuntime(), restored = SessionManager.open(manager.getSessionFile()!);
    runtime.appendEntry = (type, data) => { restored.appendCustomEntry(type, data); };
    const owner = new SessionExecutionPolicy(runtime, "trusted-host", { rules: [{ tool: "powershell", decision: "ask" }] }, "host-write");
    const ctx = { ...f.ctx, sessionManager: restored, signal: runtime.executionBoundary.signal };
    try {
        await assert.rejects(owner.authorize(event, ctx), /Explicitly denied/);
        assert.equal(prompts, 4); assert.deepEqual(owner.listRefusals(ctx), [refused]);
        assert.equal(owner.revokeRefusal(ctx, refused.key), true);
        assert.equal(owner.revokeRefusal(ctx, refused.key), false);
        ctx.sessionManager = SessionManager.open(manager.getSessionFile()!);
        assert.deepEqual(owner.listRefusals(ctx), [], "disk restoration includes the explicit revocation");
        selection = 0; (await owner.authorize(event, ctx)).release();
        assert.equal(prompts, 5, "revocation asks again rather than granting permanent allow");
    } finally { owner.dispose(); await runtime.executionBoundary.dispose(); }
});

test("legacy refusal recovery is explicit and a batch revocation only removes its selected operation", async t => {
    const f = await fixture(t, { rules: [{ tool: "write", decision: "ask" }, { tool: "file_batch", decision: "ask" }] }, "trusted-host", "host-write");
    f.ctx.hasUI = true; let prompts = 0, choice = 1;
    f.ctx.ui.select = async (_title: string, choices: string[]) => { prompts++; return choices[choice]; };
    f.manager.appendCustomEntry("fixture", {}); const fork = f.manager.getLeafId()!;
    const first = { operation: "write", path: "first.txt", content: "first" }, second = { operation: "write", path: "second.txt", content: "second" };
    const batch = f.event("file_batch", { operations: [first, second] });
    await assert.rejects(f.owner.authorize(batch, f.ctx), /User declined/);
    const records = f.owner.listRefusals(f.ctx); assert.equal(records.length, 2);
    f.manager.appendCustomEntry("native-permission-denial-v1", { key: records[0]!.key });
    assert.equal(f.owner.listRefusals(f.ctx)[0]!.source, "legacy");
    f.manager.branch(fork);
    await assert.rejects(f.owner.authorize(batch, f.ctx), /Explicitly denied/);
    assert.equal(f.owner.revokeRefusal(f.ctx, records[0]!.key), true);
    choice = 0;
    (await f.owner.authorize(f.event("write", { path: first.path, content: first.content }), f.ctx)).release();
    await assert.rejects(f.owner.authorize(batch, f.ctx), /Explicitly denied/);
    await assert.rejects(f.owner.authorize(f.event("write", { path: second.path, content: second.content }), f.ctx), /Explicitly denied/);
    assert.equal(prompts, 2); assert.deepEqual(f.owner.listRefusals(f.ctx).map(record => record.key), [records[1]!.key]);
});

test("ordinary no-policy tools share only an epoch gate; revocation still blocks every borrowed gate", async () => {
    const runtime = createExtensionRuntime();
    const runner = new ExtensionRunner([], runtime, process.cwd(), SessionManager.inMemory(process.cwd()), {} as any);
    const gates = [];
    for (let index = 0; index < 129; index++) gates.push((await runner.emitToolCall({ type: "tool_call", toolName: "probe", toolCallId: String(index), input: {} } as any))!.finalAuthorization!);
    assert.equal(new Set(gates).size, 1); assert.equal((runner as any).finalAuthorizations, undefined);
    const input = {}; assert.equal(gates[0].consume(input, "0", "probe"), input);
    runner.invalidate("test revoke", true);
    for (const gate of gates) assert.throws(() => gate.consume(input, "0", "probe"), /revoked/);
    assert.equal((runner as any).ordinaryToolEpoch, undefined);
    await runtime.executionBoundary.dispose();
});

test("authorization scans only new branch entries and rechecks a different branch", async t => {
    const runtime = createExtensionRuntime(), session = SessionManager.inMemory(process.cwd());
    const owner = new SessionExecutionPolicy(runtime, "sandbox", { rules: [{ tool: "*", decision: "allow" }] });
    const definition: any = { name: "powershell" }; owner.registerDefinition(definition);
    for (let i = 0; i < 10000; i++) session.appendCustomEntry("history", {});
    const fork = session.getLeafId()!;
    const ctx: any = { cwd: process.cwd(), sessionManager: session, hasUI: false, signal: runtime.executionBoundary.signal };
    const event: any = { type: "tool_call", toolName: "powershell", toolCallId: "review", input: { command: "exact" } };
    let lookups = 0, visits = 0; const getEntry = session.getEntry.bind(session), visit = owner.visitSessionEntry;
    owner.visitSessionEntry = function(entry) { visits++; visit.call(owner, entry); };
    t.mock.method(session, "getBranch", () => { throw new Error("Unbounded branch materialization"); });
    t.mock.method(session, "getEntries", () => { throw new Error("Unbounded session materialization"); });
    t.mock.method(session, "getEntry", (id: string) => { lookups++; return getEntry(id); });
    try {
        (await owner.authorize(event, ctx, definition)).release(); const initial = lookups;
        assert.equal(visits, 10000);
        for (let i = 0; i < 20; i++) (await owner.authorize(event, ctx, definition)).release();
        assert.equal(lookups, initial); assert.equal(visits, 10000);
        session.appendCustomEntry("history", {}); session.appendCustomEntry("history", {});
        (await owner.authorize(event, ctx, definition)).release(); assert.equal(lookups - initial, 2); assert.equal(visits, 10002);
        session.branch(fork); session.appendCustomEntry("session-permission-state-v1", {});
        await assert.rejects(owner.authorize(event, ctx, definition), /LEGACY_PERMISSION_MIGRATION/);
        session.branch(fork); (await owner.authorize(event, ctx, definition)).release();
        t.diagnostic(JSON.stringify({ history: 10000, unchangedInvocations: 20, unchangedLookups: 0, unchangedAppendVisits: 0, appendedLookups: 2, appendedVisits: 2, historyArrays: 0 }));
    } finally {
        owner.dispose(); await runtime.executionBoundary.dispose();
        assert.equal((owner as any).denied.size, 0); assert.equal((owner as any).refusalManager, undefined);
        assert.equal((owner as any).scannedLeaf, undefined); assert.equal((owner as any).refusalCursor, 0);
    }
});

test("explicit read deny and ask rules cover grep, ast_search, read_media and copy sources without blocking ls/find or widening", async t => {
    for (const [env, mode] of [["trusted-host", "host-write"], ["sandbox", "sandbox-write"]] as const) {
        const f = await fixture(t, { rules: [{ tool: "read", decision: "deny", path: "secret" }] }, env, mode);
        await fs.mkdir(path.join(f.root, "secret")); await fs.mkdir(path.join(f.root, "other")); await fs.mkdir(path.join(f.root, "secret-other"));
        await fs.writeFile(path.join(f.root, "secret/a.ts"), "x"); await fs.writeFile(path.join(f.root, "secret/clip.wav"), "x");
        await fs.writeFile(path.join(f.root, "other/a.ts"), "x");
        await fs.symlink(path.join(f.root, "secret"), path.join(f.root, "secret-link"), process.platform === "win32" ? "junction" : "dir");
        const def = (name: string) => env === "sandbox" ? f.definition(name) : { name } as any;
        const allow = async (tool: string, input: object) => {
            (await f.owner.authorize(f.event(tool, input), f.ctx, def(tool))).release();
            return tool === "grep" ? consumeSearchExclusions("test-call", input) : undefined;
        };
        const deny = (tool: string, input: object) => assert.rejects(f.owner.authorize(f.event(tool, input), f.ctx, def(tool)), /Explicitly denied/);
        await deny("read", { path: "secret/a.ts" });
        await deny("read_media", { path: "secret/clip.wav", mode: "info" });
        await deny("copy", { path: "secret/a.ts", destination: "other/copied.ts" });
        await deny("copy", { path: "secret", destination: "other/copied-dir" });
        await deny("file_batch", { operations: [{ operation: "copy", path: "secret/a.ts", destination: "other/batch.ts" }] });
        for (const input of [{ pattern: "x" }, { path: ".", pattern: "x" }]) {
            assert.deepEqual(await allow("grep", input), ["secret"], `${env} ${JSON.stringify(input)}`);
        }
        for (const input of [{ path: "secret", pattern: "x" }, { path: "secret/a.ts", pattern: "x" }, { path: "secret-link", pattern: "x" }]) await deny("grep", input);
        await deny("ast_search", { path: "secret/a.ts", pattern: "x" });
        await deny("ast_search", { path: "secret", pattern: "x" });
        assert.equal(await allow("grep", { path: "other", pattern: "x" }), undefined);
        assert.equal(await allow("grep", { path: "secret-other", pattern: "x" }), undefined);
        await allow("ast_search", { path: "other/a.ts", pattern: "x" });
        for (const tool of ["ls", "find"]) { await allow(tool, { path: "." }); await allow(tool, { path: "secret" }); }
    }
    const deniedWithAllow = await fixture(t, { rules: [
        { tool: "*", decision: "allow" }, { tool: "grep", decision: "allow" }, { tool: "read", decision: "deny" },
    ] }, "trusted-host", "host-write");
    await fs.writeFile(path.join(deniedWithAllow.root, "a.ts"), "x");
    await assert.rejects(deniedWithAllow.owner.authorize(deniedWithAllow.event("grep", { path: ".", pattern: "x" }), deniedWithAllow.ctx), /Explicitly denied/);
    await assert.rejects(deniedWithAllow.owner.authorize(deniedWithAllow.event("ast_search", { path: "a.ts", pattern: "x" }), deniedWithAllow.ctx), /Explicitly denied/);

    const ask = await fixture(t, { rules: [
        { tool: "grep", decision: "allow" }, { tool: "read", decision: "ask", path: "secret" },
    ] }, "trusted-host", "host-write");
    await fs.mkdir(path.join(ask.root, "secret")); await fs.mkdir(path.join(ask.root, "other"));
    await fs.writeFile(path.join(ask.root, "secret/a.ts"), "x"); await fs.writeFile(path.join(ask.root, "other/a.ts"), "x");
    for (const input of [{ pattern: "x" }, { path: ".", pattern: "x" }, { path: "secret", pattern: "x" }, { path: "secret/a.ts", pattern: "x" }])
        await assert.rejects(ask.owner.authorize(ask.event("grep", input), ask.ctx), /APPROVAL_REQUIRED/);
    await assert.rejects(ask.owner.authorize(ask.event("ast_search", { path: "secret/a.ts", pattern: "x" }), ask.ctx), /APPROVAL_REQUIRED/);
    (await ask.owner.authorize(ask.event("grep", { path: "other", pattern: "x" }), ask.ctx)).release();
    (await ask.owner.authorize(ask.event("ast_search", { path: "other/a.ts", pattern: "x" }), ask.ctx)).release();
    (await ask.owner.authorize(ask.event("ls", { path: "secret" }), ask.ctx)).release();

    const noWiden = await fixture(t, { rules: [
        { tool: "read", decision: "allow" }, { tool: "grep", decision: "ask" }, { tool: "ast_search", decision: "deny" },
    ] }, "trusted-host", "host-write");
    await fs.writeFile(path.join(noWiden.root, "a.ts"), "x");
    await assert.rejects(noWiden.owner.authorize(noWiden.event("grep", { path: ".", pattern: "x" }), noWiden.ctx), /APPROVAL_REQUIRED/);
    await assert.rejects(noWiden.owner.authorize(noWiden.event("ast_search", { path: "a.ts", pattern: "x" }), noWiden.ctx), /Explicitly denied/);

    const noDowngrade = await fixture(t, { rules: [
        { tool: "grep", decision: "deny" }, { tool: "read", decision: "ask" },
    ] }, "trusted-host", "host-write");
    await assert.rejects(noDowngrade.owner.authorize(noDowngrade.event("grep", { path: ".", pattern: "x" }), noDowngrade.ctx), /Explicitly denied/);

    const legacy = await fixture(t, { rules: [{ tool: "read", decision: "allow" }] }, "sandbox");
    await assert.rejects(legacy.owner.authorize(legacy.event("grep", { path: ".", pattern: "x" }), legacy.ctx, legacy.definition("grep")), /APPROVAL_REQUIRED/);
    await assert.rejects(legacy.owner.authorize(legacy.event("ast_search", { path: "a.ts", pattern: "x" }), legacy.ctx, legacy.definition("ast_search")), /APPROVAL_REQUIRED/);
});

test("search exclusion bindings are frozen, single-consume, released and bounded", () => {
    assert.throws(() => bindSearchExclusions("", "auth.json"), /Invalid/);
    assert.throws(() => bindSearchExclusions("k", ""), /Invalid/);
    assert.throws(() => bindSearchExclusions("k", "auth.json", ""), /Invalid/);
    bindSearchExclusions("single", "config/auth.json");
    assert.throws(() => bindSearchExclusions("single", "other/auth.json"), /Duplicate/);
    const one = consumeSearchExclusions("single");
    assert.deepEqual(one, ["config/auth.json"]);
    assert.equal(Object.isFrozen(one), true);
    assert.equal(consumeSearchExclusions("single"), undefined);
    bindSearchExclusions("pair", "a/auth.json", "b/auth.json");
    assert.deepEqual(consumeSearchExclusions("pair"), ["a/auth.json", "b/auth.json"]);
    assert.throws(() => bindSearchExclusions("nul", "a\0b"), /Invalid/);
    bindSearchExclusions("drop", "auth.json");
    releaseSearchExclusions("drop");
    assert.equal(consumeSearchExclusions("drop"), undefined);
    const ids: string[] = [];
    try {
        for (let i = 0; i < 256; i++) { const id = "cap-" + i; ids.push(id); bindSearchExclusions(id, "auth.json"); }
        assert.throws(() => bindSearchExclusions("cap-overflow", "auth.json"), /capacity/);
    } finally {
        for (const id of ids) releaseSearchExclusions(id);
    }

    // WeakMap policy attachment: validation, empty-clear, toolCallId mismatch, assertCurrent, and merge with id binding.
    const noop = () => {};
    const frozenInput = Object.freeze({ pattern: "x" });
    attachSearchExclusions(frozenInput, "wm-1", ["private.txt"], noop);
    assert.throws(() => consumeSearchExclusions("wm-wrong", frozenInput), /Authorized search exclusions changed/);
    assert.equal(consumeSearchExclusions("wm-1", frozenInput), undefined, "failed consume must still delete entry");

    const clearInput = { pattern: "x" };
    attachSearchExclusions(clearInput, "wm-clear", ["private.txt"], noop);
    attachSearchExclusions(clearInput, "wm-clear", [], noop);
    assert.equal(consumeSearchExclusions("wm-clear", clearInput), undefined);

    const expiredInput = { pattern: "x" };
    attachSearchExclusions(expiredInput, "wm-exp", ["private.txt"], () => { throw new Error("[POLICY_BLOCKED] expired"); });
    assert.throws(() => consumeSearchExclusions("wm-exp", expiredInput), /expired/);
    assert.throws(() => attachSearchExclusions({}, "wm-bad", [""], noop), /Invalid/);
    assert.throws(() => attachSearchExclusions({}, "wm-bad", ["a\0b"], noop), /Invalid/);
    assert.throws(() => attachSearchExclusions({}, "wm-bad", new Array(MAX_SEARCH_EXCLUSIONS_PER_CALL + 1).fill("a"), noop), /Invalid/);

    const mergeInput = { pattern: "x" };
    bindSearchExclusions("merge-id", "auth.json");
    assert.throws(() => bindSearchExclusions("merge-id", "other.json"), /Duplicate/);
    const dupAuth = process.platform === "win32" ? "AUTH.JSON" : "auth.json";
    attachSearchExclusions(mergeInput, "merge-id", ["private.txt", "secret", dupAuth], noop);
    const merged = consumeSearchExclusions("merge-id", mergeInput);
    assert.deepEqual(merged, ["auth.json", "private.txt", "secret"]);
    assert.equal(Object.isFrozen(merged), true);
    assert.equal(consumeSearchExclusions("merge-id", mergeInput), undefined);
});

test("read deny strict-descendant grep exclusions cover absent files, subdirs, symlinks, 128 rules, read ask, and keep grep/star deny blocking", async t => {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    for (const [env, mode] of [["trusted-host", "host-write"], ["sandbox", "sandbox-write"]] as const) {
        const f = await fixture(t, {
            rules: [
                { tool: "read", decision: "deny", path: "private.txt" },
                { tool: "read", decision: "deny", path: "sub/private.txt" },
            ],
        }, env, mode);
        await fs.mkdir(path.join(f.root, "sub"));
        const def = env === "sandbox" ? f.definition("grep") : { name: "grep" } as any;
        const rootInput = { path: ".", pattern: "x" };
        (await f.owner.authorize(f.event("grep", rootInput), f.ctx, def)).release();
        assert.deepEqual(consumeSearchExclusions("test-call", rootInput), ["private.txt", "sub/private.txt"]);
        const subInput = { path: "sub", pattern: "x" };
        (await f.owner.authorize(f.event("grep", subInput), f.ctx, def)).release();
        assert.deepEqual(consumeSearchExclusions("test-call", subInput), ["private.txt"]);
        // Reusing input on a clean invocation replaces or clears any stale WeakMap entry.
        const staleInput = { path: "sub", pattern: "x" };
        attachSearchExclusions(staleInput, "stale-id", ["stale.txt"], () => {});
        (await f.owner.authorize(f.event("grep", staleInput), f.ctx, def)).release();
        assert.deepEqual(consumeSearchExclusions("test-call", staleInput), ["private.txt"]);
        await fs.mkdir(path.join(f.root, "clean"), { recursive: true });
        const staleClearInput = { path: "clean", pattern: "x" };
        attachSearchExclusions(staleClearInput, "stale-id-2", ["stale.txt"], () => {});
        (await f.owner.authorize(f.event("grep", staleClearInput), f.ctx, def)).release();
        assert.equal(consumeSearchExclusions("test-call", staleClearInput), undefined);
    }

    // Symlink rule.path inside workspace and pointing outside workspace.
    const outsideRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "sp-native-outside-")));
    t.after(async () => { await fs.rm(outsideRoot, { recursive: true, force: true }); });
    const outsideSecret = path.join(outsideRoot, "secret");
    await fs.mkdir(outsideSecret);
    const sym = await fixture(t, {
        rules: [
            { tool: "read", decision: "deny", path: "link-in" },
            { tool: "read", decision: "deny", path: "link-out" },
        ],
    }, "trusted-host", "host-write");
    await fs.mkdir(path.join(sym.root, "real-secret"));
    await fs.symlink(path.join(sym.root, "real-secret"), path.join(sym.root, "link-in"), linkType);
    await fs.symlink(outsideSecret, path.join(sym.root, "link-out"), linkType);
    const symInput = { path: ".", pattern: "x" };
    (await sym.owner.authorize(sym.event("grep", symInput), sym.ctx)).release();
    assert.deepEqual(consumeSearchExclusions("test-call", symInput), ["real-secret", "link-in", "link-out"]);
    await assert.rejects(sym.owner.authorize(sym.event("grep", { path: "link-in", pattern: "x" }), sym.ctx), /Explicitly denied/);
    await assert.rejects(sym.owner.authorize(sym.event("grep", { path: "real-secret", pattern: "x" }), sym.ctx), /Explicitly denied/);
    await assert.rejects(sym.owner.authorize(sym.event("grep", { path: "link-out", pattern: "x" }), sym.ctx), /Explicitly denied/);

    // 128 read deny rules.
    const rules128 = Array.from({ length: 128 }, (_, index) => ({ tool: "read", decision: "deny" as const, path: `d${index}/secret.txt` }));
    const many = await fixture(t, { rules: rules128 }, "sandbox", "sandbox-write");
    const manyInput = { path: ".", pattern: "x" };
    (await many.owner.authorize(many.event("grep", manyInput), many.ctx, many.definition("grep"))).release();
    assert.deepEqual(consumeSearchExclusions("test-call", manyInput), rules128.map(r => r.path));

    // read deny + read ask together: still asks; once approved, exclusions stay attached.
    const combined = await fixture(t, {
        rules: [
            { tool: "read", decision: "deny", path: "secret" },
            { tool: "read", decision: "ask", path: "asked" },
        ],
    }, "trusted-host", "host-write");
    await fs.mkdir(path.join(combined.root, "secret"));
    await fs.mkdir(path.join(combined.root, "asked"));
    await assert.rejects(combined.owner.authorize(combined.event("grep", { path: ".", pattern: "x" }), combined.ctx), /APPROVAL_REQUIRED/);
    const approvedCtx = { ...combined.ctx, hasUI: true, ui: { select: async () => "允许一次", notify: () => {} } };
    const approvedInput = { path: ".", pattern: "x" };
    (await combined.owner.authorize(combined.event("grep", approvedInput), approvedCtx)).release();
    assert.deepEqual(consumeSearchExclusions("test-call", approvedInput), ["secret"]);

    // Path-scoped grep deny and * deny still block ancestor `.`.
    for (const tool of ["grep", "*"] as const) {
        const blocked = await fixture(t, { rules: [{ tool, decision: "deny", path: "secret" }] }, "trusted-host", "host-write");
        await fs.mkdir(path.join(blocked.root, "secret"));
        await assert.rejects(blocked.owner.authorize(blocked.event("grep", { path: ".", pattern: "x" }), blocked.ctx), /Explicitly denied/);
    }
});

test("search exclusion path matching avoids string case-folding on ASCII, CJK, and Kelvin while matching Unicode folds", () => {
    const workerSource = ts.createSourceFile("mxc-file-worker.mjs", readFileSync("packages/coding-agent/src/core/sandbox/mxc-file-worker.mjs", "utf8"), ts.ScriptTarget.Latest, true);
    const workerHelpers = workerSource.statements.filter(node => ts.isFunctionDeclaration(node)
        && ["isCaseIsolated", "hasDottedI", "samePath", "matchesAnyBase"].includes(node.name?.text ?? ""));
    assert.equal(workerHelpers.length, 4);
    const { samePath } = new Function("const IGNORE_CASE = process.platform === 'win32';\n"
        + workerHelpers.map(node => node.getText(workerSource)).join("\n") + "\nreturn { samePath };")() as { samePath(a: string, b: string): boolean };

    const origLower = String.prototype.toLowerCase;
    const origReplaceAll = String.prototype.replaceAll;
    let lowerCalls = 0, replaceCalls = 0;
    String.prototype.toLowerCase = function (this: string) { lowerCalls++; return origLower.call(this); };
    String.prototype.replaceAll = function (this: string, search: any, rep: any) { replaceCalls++; return origReplaceAll.call(this, search, rep); };
    const win = process.platform === "win32";
    try {
        // Zero toLowerCase/replaceAll calls on ASCII, CJK, and Kelvin (U+212A).
        assert.equal(sameOrInsideRelativePath("secret", "secret"), true);
        assert.equal(sameOrInsideRelativePath("secret/a.ts", "secret"), true);
        assert.equal(sameOrInsideRelativePath("secret/a.ts", "secret/"), true);
        assert.equal(sameOrInsideRelativePath("./secret/a.ts", "secret"), true);
        assert.equal(sameOrInsideRelativePath("secret-other/a.ts", "secret"), false);
        assert.equal(sameOrInsideRelativePath("private.txt.bak", "private.txt"), false);
        assert.equal(sameOrInsideRelativePath("sub/private.txt", "private.txt"), false);
        assert.equal(sameOrInsideRelativePath("..secret\\private.txt", "..secret/private.txt"), true);
        assert.equal(sameOrInsideRelativePath("..secret-other\\ok.txt", "..secret"), false);
        assert.equal(sameOrInsideRelativePath("..CAF\u00c9\\config\\ok.txt", "ok.txt"), false);
        assert.equal(sameOrInsideRelativePath("项目A", "项目B"), false);
        assert.equal(sameOrInsideRelativePath("项目", "目录"), false);
        assert.equal(sameOrInsideRelativePath("D:\\项目\\src", "D:\\项目\\config"), false);
        assert.equal(sameOrInsideRelativePath("\u212a-dir/a.ts", "k-dir"), win);
        assert.equal(sameOrInsideRelativePath("SECRET/a.ts", "secret"), win);
        assert.equal(matchesExcluded("项目/src/a.ts", ["secret", "private.txt", "目录/b.ts"]), false);
        assert.equal(samePath("项目A", "项目B"), false);
        assert.equal(samePath("D:\\项目\\src", "D:\\项目\\config"), false);
        assert.equal(samePath("\u212a-dir", "k-dir"), win);
        assert.equal(samePath("SECRET", "secret"), win);
        assert.equal(lowerCalls, 0, "expected 0 toLowerCase calls on ASCII/CJK/Kelvin fast paths");
        assert.equal(replaceCalls, 0, "expected 0 replaceAll calls on ASCII/CJK/Kelvin fast paths");

        // Exact correctness on Unicode case folds.
        assert.equal(sameOrInsideRelativePath("CAF\u00c9/a.ts", "caf\u00e9"), win);
        assert.equal(sameOrInsideRelativePath("..CAF\u00c9\\config\\auth.json", "..caf\u00e9/config/auth.json"), win);
        assert.equal(sameOrInsideRelativePath("I\u0130/a.ts", "ii\u0307"), win);
        assert.equal(sameOrInsideRelativePath("\u0130i\u0307/a.ts", "i\u0307\u0130"), win);
        assert.equal(sameOrInsideRelativePath("\u0130/a", "i\u0307"), win);
        assert.equal(sameOrInsideRelativePath("i\u0307/a", "\u0130"), win);
        assert.equal(sameOrInsideRelativePath("\u0130a/b", "i\u0307a"), win);
        assert.equal(sameOrInsideRelativePath("\u03a3/a.ts", "\u03c3"), win);
        assert.equal(sameOrInsideRelativePath("A\u03a3/a.ts", "a\u03c2"), win);
        assert.equal(sameOrInsideRelativePath("A\u03a3/a.ts", "a\u03c3"), false);
        assert.equal(sameOrInsideRelativePath("\uff21/a.ts", "\uff41"), win);
        assert.equal(samePath("CAF\u00c9", "caf\u00e9"), win);
        assert.equal(samePath("I\u0130", "ii\u0307"), win);
        assert.equal(samePath("\u0130i\u0307", "i\u0307\u0130"), win);
        assert.equal(samePath("\u03a3", "\u03c3"), win);
        assert.equal(samePath("A\u03a3", "a\u03c2"), win);
        assert.equal(samePath("\uff21", "\uff41"), win);
    } finally {
        String.prototype.toLowerCase = origLower;
        String.prototype.replaceAll = origReplaceAll;
    }
});

test("grep exclusions handle non-ASCII and length-changing Unicode case folds on win32", { skip: process.platform !== "win32" }, async t => {
    const { rgPath } = await import("@vscode/ripgrep");
    const { createGrepToolDefinition } = await import("../packages/coding-agent/src/core/tools/grep.ts");
    const f = await fixture(t, {}, "trusted-host", "host-write");
    const priorPath = process.env.PATH, priorAgent = process.env.SP_CODING_AGENT_DIR;
    process.env.PATH = path.dirname(rgPath) + path.delimiter + (priorPath ?? "");
    process.env.SP_CODING_AGENT_DIR = f.root;
    t.after(() => {
        if (priorPath === undefined) Reflect.deleteProperty(process.env, "PATH"); else process.env.PATH = priorPath;
        if (priorAgent === undefined) Reflect.deleteProperty(process.env, "SP_CODING_AGENT_DIR"); else process.env.SP_CODING_AGENT_DIR = priorAgent;
    });
    for (const [rel, text] of [
        ["CAFÉ/config/auth.json", "top\nsentinel-cafe-auth\nbottom\n"],
        ["CAFÉ/config/ok.json", "sentinel-cafe-ok\n"],
        ["Iİ/config/auth.json", "top\nsentinel-dotted-auth\nbottom\n"],
        ["Iİ/config/ok.json", "sentinel-dotted-ok\n"],
    ] as const) {
        const full = path.join(f.root, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, text);
    }
    const cafeKey = "CAFÉ/config/auth.json".toLowerCase();
    const dottedKey = "Iİ/config/auth.json".toLowerCase();
    const tool = createGrepToolDefinition(f.root);
    bindSearchExclusions("unicode-stream", cafeKey, dottedKey);
    const streamed = await tool.execute("unicode-stream", { pattern: "sentinel", path: ".", glob: "auth.json", context: 1 }, undefined, undefined, f.ctx);
    assert.equal((streamed.content[0] as any).text, "No matches found");

    const readFiles: string[] = [];
    const custom = createGrepToolDefinition(f.root, {
        operations: {
            isDirectory: async target => (await fs.stat(target)).isDirectory(),
            readFile: target => { readFiles.push(target); return fs.readFile(target, "utf8"); },
        },
    });
    bindSearchExclusions("unicode-custom", cafeKey, dottedKey);
    const result = await custom.execute("unicode-custom", { pattern: "sentinel", path: ".", context: 1 }, undefined, undefined, f.ctx);
    const text = (result.content[0] as any).text;
    assert.doesNotMatch(text, /sentinel-cafe-auth|sentinel-dotted-auth|top|bottom/);
    assert.match(text, /sentinel-cafe-ok/); assert.match(text, /sentinel-dotted-ok/);
    assert.equal(readFiles.length, 2);
    assert.equal(readFiles.some(file => file.toLowerCase().endsWith("auth.json")), false);
});

test("grep exclusions match full relative paths for in-root directories starting with '..' on win32", { skip: process.platform !== "win32" }, async t => {
    const { rgPath } = await import("@vscode/ripgrep");
    const { createGrepToolDefinition } = await import("../packages/coding-agent/src/core/tools/grep.ts");
    const f = await fixture(t, {}, "trusted-host", "host-write");
    const priorPath = process.env.PATH, priorAgent = process.env.SP_CODING_AGENT_DIR;
    process.env.PATH = path.dirname(rgPath) + path.delimiter + (priorPath ?? "");
    process.env.SP_CODING_AGENT_DIR = f.root;
    t.after(() => {
        if (priorPath === undefined) Reflect.deleteProperty(process.env, "PATH"); else process.env.PATH = priorPath;
        if (priorAgent === undefined) Reflect.deleteProperty(process.env, "SP_CODING_AGENT_DIR"); else process.env.SP_CODING_AGENT_DIR = priorAgent;
    });
    for (const [rel, text] of [
        ["..CAF\u00c9/config/auth.json", "top\nsentinel-dotdot-cafe-auth\nbottom\n"],
        ["..CAF\u00c9/config/ok.txt", "sentinel-dotdot-cafe-ok\n"],
        ["..secret/private.txt", "top\nsentinel-dotdot-secret-private\nbottom\n"],
        ["..secret/ok.txt", "sentinel-dotdot-secret-ok\n"],
        ["..secret-other/ok.txt", "sentinel-dotdot-secret-other\n"],
    ] as const) {
        const full = path.join(f.root, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, text);
    }
    const cafeKey = "..CAF\u00c9/config/auth.json".toLowerCase();
    const secretKey = "..secret/private.txt";
    const tool = createGrepToolDefinition(f.root);

    // Streamed context: Unicode fallback (..CAFÉ) and ASCII (..secret) both drop match and context lines.
    bindSearchExclusions("dotdot-stream-auth", cafeKey, secretKey);
    const streamedAuth = await tool.execute("dotdot-stream-auth", { pattern: "sentinel", path: ".", glob: "auth.json", context: 1 }, undefined, undefined, f.ctx);
    assert.equal((streamedAuth.content[0] as any).text, "No matches found");

    bindSearchExclusions("dotdot-stream-secret", cafeKey, secretKey);
    const streamedSecret = await tool.execute("dotdot-stream-secret", { pattern: "sentinel", path: ".", glob: "private.txt", context: 1 }, undefined, undefined, f.ctx);
    assert.equal((streamedSecret.content[0] as any).text, "No matches found");

    // Directory-level '..secret' excludes '..secret/*' while keeping '..secret-other/ok.txt', and root 'ok.txt' does not hide '..CAFÉ/config/ok.txt'.
    bindSearchExclusions("dotdot-stream-dir", "..secret", "ok.txt");
    const streamedDir = await tool.execute("dotdot-stream-dir", { pattern: "sentinel-dotdot-", path: ".", context: 0 }, undefined, undefined, f.ctx);
    const dirText = (streamedDir.content[0] as any).text;
    assert.doesNotMatch(dirText, /sentinel-dotdot-secret-private|sentinel-dotdot-secret-ok/);
    assert.match(dirText, /sentinel-dotdot-secret-other/);
    assert.match(dirText, /sentinel-dotdot-cafe-ok/);

    // Custom operations: readFile is never called on excluded '..CAFÉ/config/auth.json' or '..secret/private.txt', while siblings match.
    const readFiles: string[] = [];
    const custom = createGrepToolDefinition(f.root, {
        operations: {
            isDirectory: async target => (await fs.stat(target)).isDirectory(),
            readFile: target => { readFiles.push(target); return fs.readFile(target, "utf8"); },
        },
    });
    bindSearchExclusions("dotdot-custom", cafeKey, secretKey);
    const result = await custom.execute("dotdot-custom", { pattern: "sentinel", path: ".", context: 1 }, undefined, undefined, f.ctx);
    const text = (result.content[0] as any).text;
    assert.doesNotMatch(text, /sentinel-dotdot-cafe-auth|sentinel-dotdot-secret-private|top|bottom/);
    assert.match(text, /sentinel-dotdot-cafe-ok/);
    assert.match(text, /sentinel-dotdot-secret-ok/);
    assert.match(text, /sentinel-dotdot-secret-other/);
    assert.equal(readFiles.length, 3);
    assert.equal(readFiles.some(file => file.toLowerCase().endsWith("auth.json") || file.toLowerCase().endsWith("private.txt")), false);
});
