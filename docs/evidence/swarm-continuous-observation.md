# Swarm 主控进程连续观测

## 问题与实现

在 `fa1c0306a` 的交互团队请求 `status`，没有可用的观测编号。后台命令最长 7,200 秒，无法保证预热、两小时连续采样和清理全都完成。现在交互团队用[独立计时器](../../packages/coding-agent/src/core/swarm/observations.ts)采集当前主控进程 RSS。[操作示例](../native-swarm-design.md#53-coordinator-唤醒与合并p0-c-内核p0-d-接入父会话)给出编号、时长和间隔。仅接受宿主读数，单调时间决定覆盖，相邻两种时钟中的较大间隔用于识别断流。缺判据、采样不足、超限、要求失效和工作区失效分别报告。

每个团队按需生成编号并订阅一次授权撤销，同时最多一个采样器。开始时建立一个窗口和定时器，常规取样只更新标量和序号，沿用同一回调，不在每帧扫描，不追加会话消息。仅终态需要通知时进入原合并队列，查询时才生成回执。停止时清计时器，撤权时连同待办、摘要、未用编号和监听一起释放。普通后台命令和团队生命周期保持原时限语义。

## 本地验证

Windows，Node 26.13.0。类型检查、离线构建、团队 181 项、宿主 9 项、交互 3 项、热路径 141 项通过。

- 交互会话用真实 RSS 与离线模型。20 ms 预热后取样至少 60 ms，期间无模型心跳，结束只发一次私有请求。相同编号重交不重启，冲突拒绝。另一条设置 7,200,001 ms 后主动取消，原区间仍可读。
- 受控时钟模拟 1 小时预热和 25 小时采样，26 个样本，记录第 3 个首次超限值。分别注入两种时钟的超长间隔、回拨和无效读数，后续恢复不补足已中断的区间。另测修订、换任务、暂停、回执轮换和撤权。
- 真实计时器三次各取 64 个样本，各发 1 次终态通知，覆盖 1,004.7 至 1,007.2 ms，最大间隔 23 ms。下一次取样中停止团队，定时器和撤权监听均清除，每轮 4 个弱引用目标全部释放。
- 不能由这些结果推断两小时真实连续性、采样间隔内的峰值、独立进程、外部负载或整个产品通过。未接在线供应商或 MXC，未验证进程重启恢复。

## 性能

同机各三次取中位数。原有两组基准在未启动采样的相同工作量下对照。后台基准使用真实管理器和命令桩，每轮 10,000 个终态、10,000 次释放、20,000 份快照、0 次普通触发，8 个弱引用目标均释放。面板稳定读取 20,000 次，均无渲染请求或替换。切换 5,000 次，各产生 5,000 次请求和替换。

| 负载 | CPU ms 基线 → 候选 | 墙钟 ms | 采样分配 B/次 | 峰值 RSS MiB |
| --- | --- | --- | --- | --- |
| 后台通知 | 157 → 126 | 109.9 → 107.6 | 12,674 → 12,698 | 151.25 → 151.70 |
| 面板稳定读取 | 0 → 0 | 0.534 → 0.499 | 0.99 → 0.88 | 见同进程切换行 |
| 面板切换 | 78 → 78 | 77.5 → 75.0 | 7,291 → 7,287 | 133.88 → 133.17 |

后台峰值堆 58.80 → 58.92 MiB，回收后 23.24 → 23.27 MiB，采样分配略增。主要分配点分别为后台 `run` 和面板 `members`。面板切换前堆 24.73 → 24.76 MiB。切换 CPU 基线首轮和候选第三轮均为 140 ms，其他轮为 63 至 78 ms。稳定读取的 CPU 低于计时分辨率，不能据此认定零开销或提速。

另用加速时钟实读 RSS 100,000 次，仅测取样与聚合，不计定时调度。CPU 三轮 16、16、31 ms，墙钟中位 14.69 ms，采样分配总计 18,064 至 43,480 B，其中 `sample` 为 5,296 至 14,136 B。峰值堆约 19.68 MiB，回收后约 19.64 MiB，进程峰值 RSS 94.71 至 95.30 MiB。分配为统计采样，不能声称零字节分配。

## 复跑

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="continuous RSS|background shell|Swarm foreground|CodeMode edit waits|native review coverage" tests/swarm-host.test.ts
node --experimental-strip-types --test --test-name-pattern="Swarm TUI commands maintain|idle Swarm wake|interruption holds a coalesced wake|wake after tool result" tests/swarm-preview.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/swarm-observations.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-shell-wakes.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
```
