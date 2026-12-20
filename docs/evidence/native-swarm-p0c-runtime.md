# Native Swarm P0-C 常驻运行时验证

[P0-A](native-swarm-p0a-backend-benchmark.md)显示多进程能隔离解析压力，但八人成员组的峰值私有提交量已达 625.5 MiB。生产版将驻留上限固定为 4，推理并发与团队人数分别计数。早期加载探针发现 agent-core 总入口会带入本机工具。改用独立 Agent 导出后，[编译入口探针](../../tests/swarm-worker.test.ts)逐一启动 5 个 API，均只加载目标适配器，未加载宿主工具栈、TUI、jiti 或 MCP。普通离线 CLI 夹具完成一次请求并正常结束，加载 Swarm 模块 0 个。

## Windows x64 R1

在 Node 26.13.0 上使用[生产后端](../../packages/coding-agent/src/core/swarm/backend.ts)与[专用入口](../../packages/coding-agent/src/core/swarm/worker.ts)。预载父端夹具，交替执行 1 人与 4 人，各 5 轮纯计时和 5 轮独立采样。每轮冷启，首轮工作后再用同一 PID 做第二轮。回环 HTTP 提供确定性 SSE，真实适配器、Agent 和父通道完成 100 次授权读取及 100 次后续回复，共 200 次独立鉴权与 200 条用量回执。无外部模型请求。

| 人数 | 首名 / 全员就绪 ms | 首次父端读完 / 首回合 / 全员首回合 ms | 合计 CPU ms | 父子私有 / RSS 峰值 MiB | 每人私有增量 MiB |
| --- | --- | --- | --- | --- | --- |
| 1 | 171.88 / 171.88 | 200.57 / 203.11 / 203.11 | 218.8 | 150.93 / 202.97 | 46.82 |
| 4 | 184.81 / 198.97 | 216.94 / 219.68 / 231.27 | 1063.2 | 300.73 / 484.44 | 49.20 |

各列独立取中位数。就绪包含父端开通、编译入口启动和代理握手。合计 CPU 取父进程增量及所有新子进程在首回合结束时的用户态与内核态累计值。每 10 ms 采样父子合计 PrivateUsage 和 WorkingSetSize，短峰可能漏采，RSS 包含重复共享页。每人增量为该轮私有峰值减启动前父进程基线再除以人数。

- 单人就绪依次为 173.78、172.63、171.88、170.54、167.95 ms。首次完整回复最慢，为 212.42 ms。每人私有增量范围 45.87–48.55 MiB。
- 四人就绪依次为 195.98、199.09、198.97、200.06、194.54 ms。每人私有增量范围 48.48–51.50 MiB，合计 CPU 在 890.6–1172.2 ms 间波动。
- 本次入口满足约 270 ms 与每人约 65 MiB 的参考预算。P0-A 使用原型加载器和进程内流夹具，本次走编译入口和回环 HTTP。两次数据只用于量级检查。未重跑 R2–R8，不能据此推算多模型质量或长时负载。

## 正确性与热路径

- [会话测试](../../tests/swarm-host.test.ts)用实际子进程完成父端读文件、热等待、定向唤醒、再写文件和前台 Bash 调用，核对 7 次独立鉴权、7 条归属用量、2 次版本推进和主对话隔离。Windows Job 创建与清理检查计数均增加，作业及进程句柄数回到基线。解析期间撤销会终止该实例。16 次启停后强制 GC，48 个宿主、调度器及工具弱引用存活 0，执行边界监听数回到基线。
- [调度和协作板测试](../../tests/swarm-team.test.ts)覆盖 6 人争用 4 个驻留槽、路由限额、排队写优先、取消与清理失败、全部驻留者等待时的失速、断连、盲测屏障、分页重取与唤醒水位。无法证明外部输入稳定时只报告未验证或过期。
- Worker 的稳定事件过滤器只匹配助手结束，AST 检查排除逐事件分配和调用。独立 TUI 混合场景 5,000 帧的 P95 为 0.1104 ms，抽样 31,425.52 B/帧，首要分配点为 highlightTerminalColumns。峰值 RSS 154,697,728 B，销毁后受控 GC 堆增量 8,402,552 B，生命周期跟踪引用剩余 0。帧队列实际写入 5,000 帧，清空后活跃与待写帧均为 0。独立会话桩的 100,000 次 message_update 抽样 0.738 B/次，直接通用工具夹具实际交付 20,000 次。以上为单次分配探针，未在同一窗口叠加真实模型流。
- 交互式 `!` 命令通过相同的工作区写租约。宿主 Bash 和沙箱 PowerShell 夹具都验证了读者在场时命令执行次数为 0，放行后执行一次，旧版本证据失效。已有命令运行时不能启动团队。
- 清理失败夹具验证了沙箱保留失败所有者、团队在释放写租约前撤销及禁止重新启动。满载收件箱封存后，板面从 246 条回落至 2 条终态预留或已提交记录，未读页不再挤占其他成员的容量。
- 本地类型检查和离线构建 12/12 通过。46 个相关测试文件通过 872 项，跳过 4 项真实 MXC、2 项平台限定的 Shell 测试、16 项 Windows 不支持的 Evidence Ledger 复用场景和 1 项需单独启用的 GC 探针。本阶段没有开放用户命令。

## 复跑

在仓库根目录设好本次任务的临时目录。构建完成后串行运行。

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test tests/swarm-host.test.ts tests/swarm-admission.test.ts tests/swarm-team.test.ts tests/swarm-worker.test.ts
node --expose-gc --experimental-strip-types scripts/bench/native-swarm-r1.mjs
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --frames 5000 --warmup 500 --lifecycle-cycles 8 --alt-control mixed
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-queue-allocations.ts --frames 5000 --warmup 500
node --expose-gc --experimental-strip-types scripts/bench/tui-session-event-allocations.ts --updates 100000 --warmup 10000
node --expose-gc --experimental-strip-types scripts/bench/tui-tool-leaf-allocations.ts --updates 20000 --warmup 5000
```
