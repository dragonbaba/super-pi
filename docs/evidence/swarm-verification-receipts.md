# Swarm 验证回执轮换

[长期验证计划](../native-swarm-verification-plan.md#31-本次离线复现)的 R3。Windows x64、Node 26.13.0，基线 `1217cf314`。候选文件 SHA-256 前缀为 [board.ts](../../packages/coding-agent/src/core/swarm/board.ts) `029e4b2f1553`、[team.ts](../../packages/coding-agent/src/core/swarm/team.ts) `e4fc99de2b13`、[verification.ts](../../packages/coding-agent/src/core/swarm/verification.ts) `a27ced0796b9`。

## 复现与修复

同一验证者逐项申请，主控和成员均确认收件页。在全部退回和模拟执行两条路径中，原先第 65 份申请都因历史记录占满而失败。现在协作板使用同一张 64 项表保存活动请求和近期回执，只在新申请及回复预留均可接纳时替换最早可回收的记录。

- 申请与回复各占一份收件引用。只有真实确认、收件箱封存或预留取消才释放。执行中、通道清理中、尚有未读页的记录不能替换。重复确认不会多释放。退队清空回执表与可回收集合。
- 占满后仅共享验证者可从空收件箱取得一个新编号，使用现有 `requestId` 字段。旧请求保留原编号。命中时核对原始内容，已过期或跨成员时拒绝重新执行。失败的申请不消耗新编号。详见[协议](../native-swarm-design.md)。
- 不在进度、面板刷新或唤醒路径遍历历史。每项完成和分页确认按编号直接更新，满表接纳才取队首。没有新增逐事件闭包、Promise、AbortController、定时器或帧复制。编号及空页响应只在收件查询时生成。未使用对象池。
- 首次使用时编译验证申请和命令列表的静态 Schema。630 组结构对照输入中 142 组通过，编译与解释判断一致。授权、原命令逐项匹配、候选失效与执行结果分类沿用原路径。

## 同机测量

[基准](../../scripts/bench/swarm-verifications.ts)使用真实 SwarmTeam、消息、交接与回填，模拟 Worker 和命令通道。每次检查均查询第二次，核对没有重复执行。三轮中位数，包含分配采样开销。每 64 项采样堆占用，结束后做四轮 GC。

| 同等工作量，32 个团队各 64 次 | 基线 | 候选 |
| --- | ---: | ---: |
| 验证执行、通道释放、收件确认 | 2,048 / 2,048 / 4,096 | 2,048 / 2,048 / 4,096 |
| 三轮 CPU，ms | 219、250、218 | 78、78、109 |
| 每项采样分配，B | 61,389 | 32,517 |
| 采样堆峰值，MiB | 34.00 | 33.69 |
| 停队后保留堆，MiB | 20.67 | 20.54 |
| 进程峰值 RSS，MiB | 121.28 | 115.84 |

基线主要采样点为 Set 与 Schema 检查。候选主要为夹具循环、UUID 和收件页序列化。每轮连同预热的 105 个团队、结果和请求弱引用均释放。未将短时 CPU 差值推广到模型或实际命令耗时。

候选单队每轮 10,000 份申请、10,000 次重复查询、20,000 页确认，模拟执行和通道释放均为 10,000 次。CPU 为 719、844、501 ms，包含四个中途 GC 观察点。每轮在团队存活时均确认首项请求和结果的弱引用已释放。每 2,500 项观察的保留堆为 20.61 至 20.71 MiB。旧版不能完成此工作量。

面板稳定读取 20,000 次、工作进度栏稳定读取 100,000 次，均无新增帧。各 5,000 次切换仍更新 5,000 帧。单队 10,000 条不可见便笺仍为 0 次成员页重绘请求。与[上轮](swarm-post-receipts.md)同口径，该场景 CPU 中位数仍为 125 ms，采样分配从 8,536 到 8,650 B/条。

## 验证与复跑

类型检查、离线构建、140 项热路径检查和 361 项相关测试通过。默认跳过的 Windows MXC 用例在本地模拟提供商和真实沙箱中单独通过。编译 Worker 用例在 Node 与 Bun AOT 各执行 67 轮退回、读取和确认，最后三份使用宿主编号。未调用外部付费模型，未覆盖终态成员归档与两小时观测。

按仓库规则设置子进程独占临时目录。对照旧版时在相同基准脚本中用原表达式 `BOARD_BYTES / PAGE_BYTES` 代替当时尚未导出的 `VERIFICATION_RECEIPTS`。

```powershell
npm run check
npm run build:offline
npm run test:hot
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-*.test.ts tests/worker-dock.test.ts tests/background-shell-tasks.test.ts tests/native-swarm-bench.test.ts tests/native-swarm-evaluation.test.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --prefix
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-posts.ts --panel
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
```

分别为子进程设置 `SP_SWARM_RUNTIME=node` 和 `SP_SWARM_RUNTIME=bun-aot`，运行 `node --experimental-strip-types --test --test-name-pattern="compiled verifier reads host-issued IDs" tests/swarm-preview.test.ts`。MXC 复跑见[主控发帖验证](swarm-post-receipts.md#复验)。
