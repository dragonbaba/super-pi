# 宿主机 Shell 授权回归

基线为 `d7e29d51e` 加本地 Swarm 后台任务改动。Windows x64，Node 26.13.0。旧版在完全权限下仍逐条推断命令效果。切换目录后的写入被标记为目标不确定，混合清理和写入也触发确认。两条复现命令在禁用交互的授权入口均得到 `APPROVAL_REQUIRED`。

## 变更与验证

- 完全权限跳过默认的 Shell 变更分析。仅在存在匹配的显式路径限制时才收集目标，项目命令限制单独匹配。已拒绝请求、结构化文件工具和工作目录身份检查独立保留。
- 在编译后的权限入口分别检查 10 条相同输入，涵盖切目录后写入 here-document、混合删除与写入、变量日志、移动、敏感删除、路径列表搜索、长查询、Git 查询、长查询后删除和后续写入。完全权限从直接允许 6 条变为允许 10 条。分析对象创建数从 10 降至 0，Bash 和 PowerShell 分词分别从 7、3 次降至 0、0。各模式检查结束后存活的分析对象、缓存条目和保留字节均为 0。
- 受限模式下，路径列表搜索、超过 64 段的纯查询和带全局只读选项的 Git 查询从要求确认变为直接通过。Auto 对后两类也直接放行。若末尾出现可识别的文件操作，受限模式仍确认，Auto 转交已有审查。授权探针关闭了交互，Auto 的审查请求和后续查询另用离线模拟模型验证。
- 授权探针不执行命令。真实文件操作只在测试目录中执行，覆盖直接调用、CodeMode 和 Swarm 实现者通道，核对写入和清理结果。没有向线上模型发送请求，没有重放原项目的命令，也没有运行真实 MXC 会话。
- 变更位于调用授权和切换权限时的提示，不涉及逐帧渲染、进度或增量事件热路径。授权扫描的 AST 约束通过。
- 调整 Auto 长查询末尾文件变更的判定前，全量 562 个测试文件通过，7,546 项通过、137 项跳过、0 项失败。最终候选通过类型检查、12 个包的离线构建和 5 个 Bun AOT 适配器检查。默认运行时为 `bun-aot`。打包 `debug` 时仍提示缺少可选依赖 `supports-color`。最终复测 21 个相关文件，299 项通过，1 项 POSIX FIFO 测试在 Windows 跳过。

## 重跑核心用例

在仓库根目录设置测试子进程的临时目录后运行以下命令。

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test tests/host-shell-permissions.test.ts tests/native-execution-policy.test.ts tests/readonly-shell-command.test.ts tests/project-permissions.test.ts tests/auto-review.test.ts tests/swarm-host.test.ts tests/shell-analysis-source-invariants.test.ts
```
