# 协调器后台命令结束后继续编辑

在 `9210d4f34` 的运行文件上，协调器启动后台 PowerShell 命令，成员已经交接。CodeMode 编辑 `README.md` 时收到 `1 active read leases, 0 queued`。同一条命令完成后，重读再编辑成功。离线回归用真实后台 Shell 和临时文件复现了相同错误。

原调度以工作中的成员数决定是否接纳文件操作进入冲突队列。后台命令仍持有独占权时，成员数可以为零。现在按尚未释放的租约选择队列。原生授权、稳定审查、直接用户命令、命令清理和实际执行时的版本检查保持不变。不能排队的调用在协调器独占命令期间会提示查询后台任务。

合成主模型经 CodeMode 启动实际 PowerShell 进程，确认未放行命令时文件不变。清理后，原文件未变时编辑成功，后台更新过目标时保留更新并拒绝旧编辑。调度测试另覆盖取消等待、单文件写入、正式批次和版本推进。没有新增命令超时或脚本预检。变更仅涉及工具准入和拒绝信息，不在增量、事件或渲染热路径，未运行分配基准。

本地候选在隔离目录通过类型检查与离线构建，11 个包和 5 个 AOT 适配器通过。7 个测试文件共 309 项通过、1 项真实 MXC 用例跳过。三项新增测试将测试及其辅助模块的包源码导入改指隔离构建的 `dist` 后，连续 5 轮共 15 项通过。没有在用户项目重放写入，也未替换正在使用的运行文件。

以下命令在已安装依赖的隔离副本中复验。

```powershell
$env:SP_SWARM_RUNTIME = 'bun-aot'
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-preview.test.ts tests/swarm-runtime.test.ts tests/background-shell-tasks.test.ts tests/swarm-worker.test.ts tests/swarm-admission.test.ts
```
