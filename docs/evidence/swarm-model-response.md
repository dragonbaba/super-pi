# 成员模型响应与恢复

## 复现与处理

Windows AOT 基线 `b81ca9092` 上，一名共享作者触发慢响应提醒，依赖它的验证者仍在排队。距上一次模型用量记录约 15 分钟时，Codex SSE 请求以 `ECONNRESET` 结束，记录为一次临时故障，未重试。原协调器安排了替代作者和新验证者，后者正常完成。记录无法确定连接由哪一端重置，也不能证明存在固定超时。

隔离复现发现另一个问题。触发原有 5 分钟提醒后，同一轮的第一条请求已交回用量并进入第二条请求，旧版仍显示 1 条警告。旧版也无法识别正在持续输出的长请求。新版在下一条请求开始时警告为 0。宿主按最近一次上报的非空增量重新计时。每次请求只建立一个进度包和一个子进程上报计时器，不传正文。连续 1,000 个文本增量只上报 1 次，结果仍有 1,000 个字符。

[协调与中止规则](../native-swarm-design.md#72-状态栏面板用量)要求确认异常后才可中止指定模型请求。恢复输出、过期标识、盲组、工具执行和后续请求均受保护。子进程丢弃被中止的残缺回复，保留已有工具往返。协调器需要检查部分成果、继续或接管、重新安排跳过的验证。未加入时间驱动的中止、重试或工具重放。

## 验证

- 隔离候选通过类型检查及 11 个包的离线构建，AOT 检查 5 个适配器。Bun 提示可选依赖 `supports-color` 未解析。相关回归 436 项通过，跳过 1 项真实 MXC 测试。热路径检查通过 140 项。
- 独立回环探针用本地 SSE 服务模拟响应，Node 与 Bun AOT 各通过 9 次通用请求和 4 次 Codex 适配器验证。覆盖首个输出前中止、输出后暂停、恢复并再次提醒、同进程续接、上一条工具结果仍在且只执行一次。测试直接触发提醒回调，不等待 5 分钟。未访问付费模型。另用离线故障注入验证单次 `ECONNRESET` 保留诊断且不重试。

## 同机开销

每组运行 3 次，每次 100,000 次稳定渲染均无新帧或刷新请求，5,000 次状态切换均产生 5,000 次刷新。解绑后监听器、计时器已释放，旧帧与旧行弱引用每次均回收 2/2。采样主要来自 `truncateToWidth`、迭代器、`select` 和 `render`。

| 底栏场景 | 采样 B/切换 | CPU ms，按运行顺序 | 峰值 RSS KiB | GC 后最大堆 B |
| --- | ---: | ---: | ---: | ---: |
| 基线工具等待 | 4468–4505 | 31 / 110 / 46 | 106632 | 20298560 |
| 候选工具等待 | 4489–4508 | 78 / 31 / 31 | 105736 | 20282360 |
| 候选慢响应 | 4504–4532 | 62 / 31 / 31 | 105248 | 20323704 |

基线第二次和候选首次 CPU 波动较大，慢响应展示的内容也不同，不据此推断提速。另单独测量实际事件过滤函数，每轮 100 万条混合增量，替代 IPC 与计时器刷新。基线耗时 2.18–3.82 ms，候选 3.77–5.27 ms，CPU 低于计量精度。候选每轮仅发送一次，未创建增量快照，采样共 18,400–23,056 B，包含预热与探针开销。进程峰值 RSS 65,296 KiB，候选 GC 后堆最高 9,080,336 B，基线 9,000,912 B，进度包与事件弱引用每轮均释放。已移除逐增量读时钟的实现，该实现耗时 31.73–32.97 ms。

候选帧渲染和队列各覆盖 20,000 帧。渲染采样 9,420.50 B/帧，CPU P95 0.0345 ms，峰值 RSS 146,546,688 B，GC 后堆增量 9,889,096 B，主要采样点为布局、缓存渲染和视口渲染。释放后组件、行、来源及屏幕引用计数均为 0。单测队列采样 118.18 B/帧，CPU P95 0.0009 ms，GC 后堆增量 268,952 B，排空后在写及候写帧和字节数为 0。堆测量包含采样器开销。三种会话事件各 100,000 次，末次更新均正确，消息和工具更新内建监听器每次创建 0 个 Promise。

## 复跑仓库检查

在隔离副本使用任务临时目录，构建完成后再运行测试。独立回环重复试验和过滤函数微测为本次附加探针。仓库回归保留请求生命周期、适配器故障、进度包和交接断言。

```powershell
$env:SP_SWARM_RUNTIME = 'bun-aot'
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-admission.test.ts tests/swarm-host.test.ts tests/swarm-panel.test.ts tests/swarm-preview.test.ts tests/swarm-runtime.test.ts tests/swarm-team.test.ts tests/swarm-worker.test.ts tests/worker-dock.test.ts tests/custom-message-ordering.test.ts tests/agent-settled-aborted.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts --waits
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts --slow
npm run bench:tui-frame-queue-allocations
npm run bench:tui-frame-allocations
npm run bench:tui-session-event-allocations
```
