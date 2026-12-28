# 成员命令占用与单独中止

## 问题与复现

Windows 上运行 `d5f21bafd` 的 AOT 会话中，一个共享成员用 Git Bash 循环统计 64 份有限日志。外层 `head` 已读够行数，前台命令却一直没有退出。命令占用工作区超过一小时，5 个工具排队，后续审查也在等待。核对进程树后仅中止该命令，原有进程组清理生效，排队的编辑随即继续。原会话的 3 名成员均恢复推进，依赖它们的审查随后完成。

用基线的 `prepareShellInvocation` 和 `WindowsShellJob` 隔离运行相同只读统计，两次均在约 1.1 秒输出 220 行、14,882 字节，直到探针分别在 6.5 秒和 8 秒中止时仍未退出。将外层改为 `sed -n '1,220p'` 后，输出逐字节相同，两次正常结束分别用时 1.69 和 1.74 秒。

合成对照使用 64 个从 000 到 063 编号的目录，每个 `game.log` 含 5 行，每行由 `Ready `、65 个 x 和换行组成。用 Git Bash 在其父目录运行下列有限输入。复现时用隔离的进程组清理未退出的命令。

```bash
for f in */game.log; do echo "== $f"; grep -E "Load|Ready" "$f" | head -12; done 2>/dev/null | head -217
```

取 217 行时最后一行恰好是循环输出的标题，约 1.07 秒已收到 13,552 字节，探针在 5 秒时仍需中止。改用 `sed -n '1,217p'` 后 1.72 秒正常结束，输出一致。同一组合成输入取 220 行可以正常退出。探针的停止条件只用于回收测试资源。以上结果定位到管道提前关闭时的退出问题，未确定 Git Bash 内部具体等待点。

## 处理与验证

[命令占用和交接](../native-swarm-design.md#72-状态栏面板用量)按实际取得租约的共享成员显示持有者和工具。协调器可据当次 `status.exclusiveCommand` 中的名称和请求 ID 请求 `stop_command`。每条受控命令仅在启动时绑定一个中止控制器，命令清理后交还租约并清空持有者。旧 ID、错误成员、重复中止、队首交接、团队撤销均有回归。未添加时长检测、自动中止、命令解析规则或命令改写。

共享作者工作时，已授权并绑定单个普通文件的原生读取可在符合条件的本地命令期间进行。提前结束读取不会释放命令租约。写入、宽范围查询、带前缀命令和稳定审查仍受保护。Windows 下提示优先使用原生搜索，对有限输出保留管道读端直到结束。

在隔离目录验证本地候选，类型检查通过，11 个包完成离线构建。22 个相关测试文件通过 854 项，失败 0 项，跳过 11 项，包括 5 项真实 MXC、5 项平台信号或继承输出和 1 项图片显示。热路径检查通过 140 项。使用隔离构建产物和本地模拟模型，连续 8 轮启动实际成员与前台命令，主控并行读文件、查询持有者并中止本次命令。8 轮均收到工具中断，原成员可再次读取并完成任务。未调用在线模型，未替换本机 AOT。

## 面板开销

Windows、Node 26.13.0，同机各测三轮。每轮 100,000 次稳定渲染均无新增帧或渲染请求，5,000 次切换各产生 5,000 帧和 5,000 次请求。全部轮次在关闭后释放帧和成员行两个弱引用，计时器与监听器均已解除。面板只在状态变更时查找持有者，沿用原有刷新机制，没有增加逐帧回调、Promise、控制器或包装对象。

| 负载 | 每次切换采样分配范围 B | 三轮 CPU ms | 峰值 RSS 上界 KiB | 关闭后 GC 堆上界 B |
| --- | ---: | ---: | ---: | ---: |
| 基线普通排队 | 4,519–4,570 | 31 / 31 / 31 | 107,520 | 20,290,960 |
| 候选普通排队 | 4,456–4,481 | 30 / 31 / 47 | 107,636 | 20,270,808 |
| 候选显示命令持有者 | 4,519–4,555 | 94 / 46 / 109 | 107,480 | 20,280,968 |

同输出比较看前两行，第三轮候选 CPU 偏高。持有者场景多显示成员名和工具，第一、三轮 CPU 较高。分配采样主要落在宽度截断、迭代、状态文本选择和渲染。该场景输出不同，不能由此推断加速。

在不与运行中实例共享构建输出的工作目录依次执行下列检查。

```powershell
npm run check
$env:SP_SWARM_RUNTIME = 'node'
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-admission.test.ts tests/swarm-host.test.ts tests/swarm-panel.test.ts tests/swarm-preview.test.ts tests/swarm-runtime.test.ts tests/swarm-team.test.ts tests/swarm-worker.test.ts tests/worker-dock.test.ts tests/native-file-service.test.ts tests/native-file-operations.test.ts tests/native-file-revisions.test.ts tests/codemode-session.test.ts tests/subagent-parent-execution.test.ts tests/custom-message-ordering.test.ts tests/agent-settled-aborted.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/shell-process-observation.test.ts tests/shell-result-contract.test.ts tests/background-shell-tasks.test.ts tests/readonly-shell-command.test.ts tests/host-shell-permissions.test.ts tests/prompt-composition.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts --waits
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts --commands
```
