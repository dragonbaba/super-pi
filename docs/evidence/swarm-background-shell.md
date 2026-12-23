# Swarm 主控后台命令回归

在 Windows x64、Node v26.13.0 上验证基于 `d7e29d51e` 的修复。会话记录中，主控通过 CodeMode 调用 PowerShell，显式指定工作目录、`background: true` 和 360 秒超时。Swarm 在启动前拒绝该调用。随后相同参数的前台命令返回退出码 0。没有重新执行用户命令。

## 复现和修复

在本机交互会话夹具中保留相同调用方式，改用只输出固定数字的命令。旧实现返回 `Background commands cannot share a Swarm workspace`。新实现先返回受管任务 ID，等待冲突工具释放后复核权限并执行。任务管理器在进程清理完成后释放工作区，可能写入的命令使工作区版本推进一次。

## 核对结果

- 用本机编译产物复测后台命令。PowerShell 结果包含预期数字和退出码 0。Bash 队列取消未启动进程，停止团队取消在途和排队工作，重新组队后的命令保留退出码 7。模拟无法确认进程清理时，团队先撤销，等待者未获准执行，失败记录可查。POSIX 进程组报错和无诊断文字两种情形下，原先停止团队后都能继续接纳后台命令。现在两项均拒绝新任务，执行环境清理也会报告失败。
- 关联测试 334 项通过，跳过 1 项真实 MXC 测试。全量测试 7,541 项通过、137 项跳过，失败和取消均为零。类型检查、隔离离线构建 12 个包和 5 个 Bun AOT 适配器检查通过。改动位于命令接纳、启动和清理阶段，没有改变逐块输出或渲染路径。
- 使用离线模型夹具和本地 Shell，没有调用外部生成服务。复测入口如下。

```powershell
node --experimental-strip-types --test --test-name-pattern="background shell|Swarm foreground" tests/swarm-host.test.ts
```
