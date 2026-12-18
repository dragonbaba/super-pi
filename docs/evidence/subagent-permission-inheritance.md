# 父会话托管子代理权限继承与 `auth.json` 防护

- **基线提交**：`41e0cfec5`（Windows 离线候选）。
- **问题与复现**：此前父会话托管子代理仍启用 `child-guard.ts` 的 `tool_call` 钩子，对 `ls`/`find`/`grep` 执行额外目录允许列表和 4,096 目录 / 50,000 项 / 64 层全树预扫描，并因单个 `.env`/`.pem`/跨根或悬空链接拒绝整目录，同时在 `bash` 上运行 `bashRiskReason`。结果导致 `host-write` 下 `read` 可读的外部目录无法 `ls`/`grep`，大目录（`>4,096` 子目录）触发 `Subagent guard` 拒绝。
- **修复**：在 `SessionFiles` 增加 `hasParentExecution`；`child-guard.ts` 仅在 `SP_SUBAGENT_PARENT_EXECUTION === "1"` 且 `getSessionFiles(pi)?.hasParentExecution === true` 时进入托管分支（否则 fail-closed 保留独立模式全部检查），保留 `installChildControl(pi)` 与更新后的 `<subagent-security>` 提示，不再注册 `tool_call`。父会话 `SubagentExecution`（由 `AgentSession._agentDir` 经 `SubagentExecutionOptions.agentDir` 传入，不写入 IPC `profile`）在 `this.pending` 追踪的 `run()` 内，对结构化文件工具的路径字段（`path`/`file_path`/`destination`/`paths[]`/`items[]`/`operations[]`）复用 `canonicalizeProspectivePath`（读工具叠加 `resolveReadPathAsync`）执行 O(1) `auth.json` 检查（无目录树扫描）：通过 `isSameOrAncestor`（兼容 POSIX `/` 与 Windows `c:`/`c:/` 盘符根及前缀隔离）对 `grep` 目标（`path` 含省略时按 `profile.cwd` 解析的路径，以及 `file_path`）与 `copy`/`move`/`delete` 源路径（`path`/`paths[]`/`items[].path` 及 `file_batch` 中 `copy`/`move`/`delete` 项的 `path`）同时拦截 `auth.json` 及其祖先目录（含符号链接/junction）；`read`/`ast_search`/`write`/`edit`/`ls`/`find` 与所有 `destination`（及 `file_batch` 的 `write`/`edit`）保持精确路径检查。命中时返回 `isError: true`、`executionStatus: "not_executed"` 而不进入 `scope.callTool` 或终止子进程。同步更新 `limits.ts`、`packages/extensions/subagent/README.md` 与 `docs/execution-environments.md`，回退此前未提交的局部方案（`loader.ts`、`types.ts`、`child-security.ts`、`regex.ts` 与旧证据稿）。
- **热路径说明**：本次变更仅触及冷启动配置与单次工具分发边界（`SubagentExecution.execute`/`run` 属 `tests/subagent-hot-paths.test.ts:44` 豁免项，托管子代理不再注册 `tool_call`），无需热路径分配基准。
- **验证结果**（离线，Windows，独立 `.task-tmp`）：
  - `npm run check`：通过（0 错误）；`npm run build:offline`：通过（12/12 包，10.6 s，预编译 204 个扩展模块）。
  - `tests/subagent-hot-paths.test.ts`：6/6 通过；`tests/source-invariants.test.ts`：13/13 通过；`tests/bundled-extensions.test.ts`：11/11 通过。
  - `tests/subagent-parent-channel.test.ts`（`--expose-gc`）：7/7 通过（`liveTaskReferences: 0`，`sampledBytesPerRequest: 1283.888`）。
  - `tests/subagent-parent-execution.test.ts`：20/20 通过，3 跳过（MXC 实机测试未设 `SUPERPI_MXC_LIVE`；含扩展的 `auth.json` 祖先目录 `grep`/`copy`/`file_batch`、junction 链接、兄弟目录 `config-other` 与目标写入 `<agentDir>` 回归）。
  - 其余 6 个关联套件串行（基线 PR #549 验证，本次仅改 `subagent-execution.ts` 路径守卫）：112/113 通过，1 跳过（POSIX 专属用例），耗时 27.3 s。
- **三目录只读探针（脱敏，无写入/会话/LLM 调用）**：托管 `child-guard` 仅注册 `before_agent_start`（0 个 `tool_call`、0 次目录预扫描）。`host-write` 下：`primary`（子目录计数在 `4097` 处截断确认 `>4,096`，耗时 `136 ms`）`ls`（`limit: 10`）成功（`3 ms`，11 行），`grep`（字面 `"res://"`，`limit: 5`）成功（冷启动 `60685 ms`，返回命中）；`additional` `ls` 成功（`1 ms`，11 行）；`unregistered` `ls` 成功（`1 ms`，10 行）。均未触发 `Subagent guard`。
- **已知限制**：本机未安装 `fd`（`find: false`），测试通过断言 `find` 穿过守卫与策略后返回缺失二进制错误验证；未执行实机 MXC（3 跳过）、POSIX 进程组（1 跳过）及真实 LLM 会话；对规范目标包含 `auth.json` 的祖先目录 `grep` 与 `copy`/`move`/`delete` 源路径（含 `file_batch` 与符号链接/junction）现已以 O(1) 拦截，而 `host-write` 中已显式开放的 `bash` 仍不属此文件工具守卫，`ls`/`find` 仅检查精确 `auth.json`；Windows 上悬空目录 junction 会使父进程 `rg` 对主代理和子代理同样以退出码 2 报错（`os error 2`），不属子代理守卫。

```powershell
# 串行执行；勿与 build:offline 并发运行依赖 dist 的测试
npm run check
npm run build:offline
node --expose-gc --import tsx --test tests/subagent-hot-paths.test.ts tests/source-invariants.test.ts tests/subagent-parent-channel.test.ts tests/bundled-extensions.test.ts tests/subagent-parent-execution.test.ts
node --expose-gc --import tsx --test tests/subagent-management.test.ts tests/native-execution-policy.test.ts tests/sandbox-workspace-paths.test.ts tests/host-shell-permissions.test.ts tests/host-file-permissions.test.ts tests/session-permission-modes.test.ts
```
