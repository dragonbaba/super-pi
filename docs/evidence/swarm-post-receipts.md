# Swarm 主控发帖回执与面板重绘

基于 Windows x64、Node 26.13.0、`49ae4b50e` 的本地修改。候选文件 SHA-256 前缀为 [host.ts](../../packages/coding-agent/src/core/swarm/host.ts) `b306cab3849e` 和 [swarm-panel.ts](../../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts) `40bb99ba9380`。对应[长期验证计划](../native-swarm-verification-plan.md#31-本次离线复现)中的 SV-01 和 SV-02 的 R6。

## 问题与修改

模拟成员分 16 批读完并确认 256 条便笺后，原生宿主拒绝第 257 条。换任务仍然失败。无编号便笺现在随助手回合释放回执。显式编号由宿主按范围查重，新范围首次投递成功才替换旧回执。保留原消息、在途工作与收件游标。旧范围失效时拒绝重发。测试覆盖改文冲突、失败后重试、跨回合复用工具 ID、批量派工和已结束的接收人。参见[主控协议](../native-swarm-design.md)。

`SwarmHost` 首次使用控制动作时编译静态 Schema，复用校验器。用当前 Schema 对照解释和编译校验，2,471 组输入判断一致，294 组通过结构检查。5 个新进程内依次测量首次 status 校验，解释中位 0.496 ms，编译加首次检查 0.717 ms。该探针仅测校验，存在顺序影响。

消息经 `SwarmTeam.post`、`Board.commit/project` 到 `SwarmPanel.notice`。保留最新 64 条时间线记录，移位直接更新索引，省去 splice 的返回数组。当前页看不到的新消息不再请求重绘。时间线和选中成员的新证据仍刷新。现有每条消息的时刻、预览文本和历史记录仍会分配。新增路径每条通知增加的闭包、Promise、AbortController、临时包装对象和数组均为 0。关闭面板清空历史、详情、视图和帧引用。无对象池。

## 同机对照

下表为三轮中位数。每条分配为 HeapProfiler 抽样字节，包括夹具和宿主生命周期。CPU 只计投递、读取、确认和可选的面板调用。堆峰值每 128 条取样，保留堆在停队后进行四次 GC。RSS 为进程峰值。内存以 MiB 计。

| 工作量 | CPU ms | 采样 B/条 | 堆峰值 | GC 后堆 | 峰值 RSS |
| --- | ---: | ---: | ---: | ---: | ---: |
| 显式编号，40 队各 256 条 | 343 → 95 | 26,706 → 9,142 | 88.03 → 81.10 | 54.53 → 54.46 | 226.47 → 214.61 |
| 无编号，40 队各 256 条 | 360 → 110 | 26,142 → 9,211 | 87.43 → 81.00 | 54.39 → 54.49 | 228.98 → 214.99 |
| 新宿主固定，单队 10,000 条，对比面板修改前后 | 187 → 125 | 11,673 → 8,536 | 85.27 → 84.78 | 53.99 → 53.85 | 216.72 → 216.54 |

- 原宿主仅比较能完整完成的相同工作量。前两组第一轮 CPU 分别为 343 → 95、329 → 110 ms。原采样主要集中在 Set、属性匹配和 Schema 检查。候选主要为夹具循环、宿主执行和消息 ID。每轮 10,240 条逐条核对 ID、正文和确认，含预热的 86 个宿主与团队弱引用全部释放。
- 新宿主单队分别完成显式与无编号各 10,000 条。显式轮换 39 次。面板对照的首轮 CPU 为 187 → 140 ms。每轮完整读回 10,000 条，成员页请求及帧替换均从 10,000 降到 0，首尾内容一致，切换时间线可见最后一条。面板对照的 12 个弱引用全部释放。组件重绘请求不能等同物理终端写入。
- 面板稳定读取 20,000 次、进度栏稳定读取 100,000 次均为 0 请求和 0 换帧。5,000 次选中成员切换仍产生 5,000 帧，CPU 78 → 78 ms，采样 7,238 → 7,279 B/帧。进度栏 5,000 次切换 CPU 47 → 32 ms，候选一次达到 110 ms，追加五轮为 31、94、47、31、47 ms，未观察到稳定加速。每轮进度栏两项弱引用均释放。
- 生产布局与队列夹具各 20,000 帧。每帧生成一个帧字符串，全历史回退和整屏数组复制均为 0。队列排空后活动及等待帧均为 0。布局采样主要来自 layoutComponent，采样运行保留分析结果，销毁后堆比起点高 9.38 MiB。关闭采样另测 64 次生命周期，主场景销毁后堆差约 157 KiB，后 32 次生命周期的堆差约 19 KiB，记录到的组件和行残留引用为 0。会话事件夹具中消息和工具各 100,000 次更新，内置监听器每次新增 Promise 为 0。
- 类型检查、离线构建和 140 项热路径检查通过。相关测试 358 项通过，默认跳过的真实 Windows MXC 验证用例单独通过。MXC 实跑使用本地模拟模型与沙箱内 PowerShell 命令。未使用付费模型。未解决 R3 验证回执与 R5 终态成员容量，未做两小时观测。

## 复验

按仓库约定给子进程设置独占的临时目录。需要比较原宿主时，在相同环境使用相同的[基准脚本](../../scripts/bench/swarm-posts.ts)运行两组 `--prefix`。面板对照仅切换面板实现。基准本身不需要提供商。

```powershell
npm run check
npm run build:offline
npm run test:hot
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-*.test.ts tests/worker-dock.test.ts tests/background-shell-tasks.test.ts tests/native-swarm-bench.test.ts tests/native-swarm-evaluation.test.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-posts.ts --prefix
node --expose-gc --experimental-strip-types scripts/bench/swarm-posts.ts --prefix --implicit
node --expose-gc --experimental-strip-types scripts/bench/swarm-posts.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-posts.ts --implicit
node --expose-gc --experimental-strip-types scripts/bench/swarm-posts.ts --panel
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
npm run bench:tui-frame-queue-allocations
npm run bench:tui-frame-allocations
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --timing-only --lifecycle-cycles 64
npm run bench:tui-session-event-allocations
```

在有 MXC 的 Windows 测试环境中，仅为该子进程设置 `SUPERPI_MXC_LIVE=1`，运行 `node --experimental-strip-types --test --test-name-pattern="interactive verifier hands off once and keeps chat clean: live MXC" tests/swarm-preview.test.ts`。
