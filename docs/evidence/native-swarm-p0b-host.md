# Native Swarm P0-B 宿主验证

2026-12-20，Windows x64，Node 26.13.0。对照为 `22a4fc4c6`，候选为本记录同批提交的 P0-B 源码。离线提供方与测试调度器驱动真实 AgentSession、父端文件通道、InteractiveMode 和磁盘会话。未启动生产成员、访问外部模型或验证真实 MXC。产品入口留到 P0-D。

## 行为与释放

- Astra 的 Worker 只接受模型支持的标准推理等级。两个接入端点可分别授权。名称与盲组规范化，整批检查大小、重名、用途和容量。消费时保留精确模型对象，成员数据不含请求头。无隔离环境时调查与验证成员不能直接执行命令。
- 原生工具经授权后再核对最终参数。改参、调用定义副本、换源、撤销读取权限、重复开通道、重复计费和停止后的用量都不能继续。真实通道读到夹具文件，拒绝写入。每个宿主 workerId 的用量进入既有账本一次。
- 直接销毁仍有团队的会话时，清除注册表、活动工具和模型工具投影中的控制引用。保持已销毁的会话可达，3 个弱引用从全部残留降为 0。团队运行时直接选择、列表轮换和限定范围轮换均拒绝更换主模型，后续请求正常，停止后可切换并切回。
- 同名扩展成功、拒绝、未分发及混合结果可见。真实成功控制在实时、展开、重启回放都不占正文，模型仍能读取结果。历史调用归属不符则显示。连续三次进入和停止含一次执行代次切换，普通委派工具恢复，执行服务数量固定。
- 原型首次注册的执行边界回调捕获首个团队。16 次启停、保持父会话存活并强制 GC 后，定义、调度器、宿主共 48 个弱引用中仍有 3 个存活。拆出按会话注册的方法后为 0，撤销监听器净增 0。另用编译产物保留 16 个预检实例及未消费票据，轮流撤销与切代，64 个定义、模型、策略和视图引用存活 0。编译 CLI 关闭 Swarm 完成一次离线对话，模块加载钩子记录 1,989 次加载，`core/swarm/` 0 次。

## 同机渲染与事件

同一依赖树，按候选、基线、基线、候选、候选、基线顺序各跑三次。基线使用归档源码。下表取中位数。采样包含仪表开销，P95 是各脚本计时段耗时，不能推断实机终端帧率或外部模型延迟。

| 工作量 | 基线 | 候选 |
| --- | ---: | ---: |
| 120×40、5,000 项历史、5,000 混合帧，采样 B/帧 | 31,276.1 | 31,258.4 |
| 混合帧 P95，微秒 | 107.9 | 103.1 |
| 渲染进程峰值 RSS，MiB | 148.1 | 147.2 |
| 释放后相对初始的强制 GC 堆增量，MiB | 7.98 | 7.99 |
| 64 KiB 预建帧独立队列，采样 B/帧 | 204.3 | 213.9 |
| 独立队列 P95，微秒 | 1.3 | 1.4 |
| 100,000 次消息更新，采样 B/次 | 0.7 | 0.7 |
| 100,000 次工具进度，采样 B/次 | 0.5 | 0.5 |
| 20,000 次内置工具组件交付，采样 B/次 | 723.5 | 717.8 |

六次混合渲染均生成 5,000 帧、985,000 UTF-8 字节。整段历史回退 0，8 个释放周期的最大残留引用数 0。主要分配点含选区的 `highlightTerminalColumns`。队列单测每轮写完 5,000 帧，活动与等待槽均归零。其采样分配增加 9.6 B/帧，首轮候选最大分配点是计时器 `now`。队列实现未变，不据此声称性能提升。直接消息和进度的内置监听器 Promise 为 0。合并场景 100,000 次原始更新仅交付 1 次，单独计数。四种工具组件的最终哈希逐项相同，内置组件无新增内部包装对象。自定义组件仍有每次两个既有包装对象。

## 复跑

`npm run check` 及 `npm run build:offline` 通过。最初的定向回归覆盖 394 项，389 通过，跳过 POSIX 专项 1 项和真实 MXC 4 项。补充销毁与主模型切换用例后重新构建，相关 274 项全部通过。以下命令在构建后运行，第二批与第一批有重叠。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=3 tests/swarm-admission.test.ts tests/native-swarm-bench.test.ts tests/native-execution-policy.test.ts tests/session-execution-profile.test.ts tests/session-permission-modes.test.ts tests/subagent-parent-channel.test.ts tests/subagent-parent-execution.test.ts tests/subagent-hot-paths.test.ts tests/subagent-management.test.ts tests/swarm-host.test.ts tests/tui-tool-leaf-closeout.test.ts tests/tui-real-hot-paths.test.ts tests/tui-hot-paths.test.ts tests/tui-frame-queue.test.ts tests/tui-frame-hot-paths.test.ts tests/bundled-extensions.test.ts tests/goal-state-restore.test.ts tests/codemode-tree.test.ts tests/codemode-hot-paths.test.ts tests/stream-hot-paths.test.ts tests/task-history-hot-paths.test.ts tests/session-append-hot-paths.test.ts tests/tui-alt-layout-allocation.test.ts tests/tui-alt-overlay-selection-allocation.test.ts tests/duration-rendering.test.ts tests/alpha-raw-session.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=3 tests/swarm-admission.test.ts tests/swarm-host.test.ts tests/native-execution-policy.test.ts tests/codemode-hot-paths.test.ts tests/tui-real-hot-paths.test.ts tests/alpha-runtime-dispose.test.ts tests/tool-selection.test.ts tests/source-invariants.test.ts tests/astra-mode-lifecycle.test.ts tests/agent-settled-aborted.test.ts tests/plan-idle-shutdown.test.ts tests/mcp-background-activation.test.ts tests/tool-prefix-providers.test.ts tests/alpha-session-replacement.test.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --frames 5000 --warmup 500 --lifecycle-cycles 8 --alt-control mixed
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-queue-allocations.ts --frames 5000 --warmup 500
node --expose-gc --experimental-strip-types scripts/bench/tui-session-event-allocations.ts --updates 100000 --warmup 10000
node --expose-gc --experimental-strip-types scripts/bench/tui-tool-leaf-allocations.ts --updates 20000 --warmup 5000
```
