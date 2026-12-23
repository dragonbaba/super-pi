# Swarm 并行派工与文件冲突回归

## 症状与验证方法

基线 `70897f3a1` 收到两名作者、独立调查员和验证者的共享批次。两条路由各有四个名额，实际只启动首名作者。调度夹具固定四个角色，修改前首次调度只观察到一个回合。原先写入者持有整轮独占租约，父端工具又把作者和正式验证放在同一豁免通道。

普通任务和 Build 允许独立作者和调查员一起启动。依赖前一名作者时使用成员字段 `after`。同批验证者等所有作者正常交接，在途作者的旧证据失效。正式验证继续独占。直接工具和 CodeMode 共用父端授权与调度。宿主机多作者单文件写入复用原生路径规范化方法，路径冲突、身份不明确、宽范围操作和不能共享的命令在实际调用期间互斥。原生快照检查仍决定修改能否执行。

## 回归与测量

- 编译 Worker 连接本机模拟模型，三名成员的首次请求同时在途，面板显示三人工作、一人等待前置任务。两份输出分别通过直接写入和 CodeMode 写入同一个新目录，审查者在两次交接后读取全部内容。测试使用临时文件，不重放真实项目写入。
- 两次原生创建同时准备同一缺失父目录，复现一次成功、一次 `TARGET_APPEARED`。调度器按第一级缺失路径互斥，其他目录仍可写，目录建好后同级文件可以并行。调度和文件变更相关的 8 个测试文件共通过 190 项，跳过 2 项。
- 调度夹具覆盖目标不同、目录别名、取消、工具排空、路由名额、休眠让位、依赖失败、独立工作继续和稳定审查。未调用付费模型或真实 MXC。
- 类型检查、离线构建和 5 个 AOT 适配器通过，默认选用 Bun AOT。增加缺失父目录回归前的 Node 全量测试 562 单元，7,518 通过、137 跳过、0 失败或取消。默认 AOT 团队相关用例 204 通过、1 个实时 MXC 跳过。四人交接、同目标排队与编译 Worker 三项在强制 AOT 下再跑五轮，15/15 通过。热路径 140/140。

Windows、Node 26.13.0，同机按旧、新、新、旧、旧、新交替运行。旧版使用基线源码与相同构建的 TUI 依赖。下表每组切换 5,000 次，均收到 5,000 次刷新和帧替换。稳定输入框面板 100,000 次、成员面板 20,000 次均无新帧或刷新请求。

| 组件 | 每次采样分配，旧 → 新，字节 | CPU，旧 → 新，毫秒 | 进程峰值 RSS，旧 → 新，KiB |
| --- | --- | --- | --- |
| 输入框面板 | 4,375–4,446 → 4,367–4,401 | 46、46、31 → 63、47、46 | 90,148–91,348 → 90,240–90,756 |
| 成员面板 | 7,175–7,253 → 7,219–7,256 | 78、78、109 → 108、63、110 | 121,944–139,092 → 119,232–121,712 |

成员面板旧版首轮 RSS 偏高。两项 CPU 中位数上升，成员面板耗时波动明显，不能据此推断吞吐提升。输入框面板清理后 GC 堆均在 16.03–16.06 MB，帧和成员两份弱引用均释放。主要采样点是宽度裁剪、成员行和文本折行。

调度状态沿 `pump → WorkerActivity → WorkerDock.select/render` 和 `TeamView.changed → SwarmPanel` 更新。排队原因仅在状态变化时选取，计时仍为 5 秒，长任务为 15 秒。未新增每帧回调、Promise、控制器、临时数组、全帧拷贝或对象池。任务期依赖计数归该批次所有，工具等待票据在接纳、取消或团队关闭时移除，活动路径键在调用结束时释放。路径查询、等待和单文件释放回调只在工具调用期间创建。队列基准排空 20,000 帧，活动与等待字节均归零。生产终端混合负载 5,000 帧，采样 31,214 字节/帧，CPU P95 为 0.102 毫秒，峰值 RSS 127.87 MB。释放后跟踪的行、缓存和引用均为零，强制 GC 后进程堆比开始时多 8.35 MB。该单次终端测量无法归因到面板变更。

## 复跑

临时目录使用仓库任务目录，构建与测试按顺序执行。

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test tests/swarm-team.test.ts tests/swarm-preview.test.ts tests/swarm-admission.test.ts tests/worker-dock.test.ts tests/swarm-panel.test.ts
npm.cmd test -- --keep-going
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
npm run bench:tui-frame-queue-allocations
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --items 5000 --frames 5000 --warmup 500 --alt-control mixed
```
