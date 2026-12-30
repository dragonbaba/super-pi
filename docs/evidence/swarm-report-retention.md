# Swarm 共享报告保留

[长期验证计划 R5](../native-swarm-verification-plan.md#31-本次离线复现)的字节容量部分。Windows x64，Node 26.13.0，基线 `eff110729`。同一团队串行交接，逐个读取 4 KiB 报告并确认唤醒。基线在无在途任务时仍拒绝第 257 人。

## 回收条件

以下为共享成员阶段的记录。盲组、失败、取消和接管成员的后续行为见[盲组与接管链归档](swarm-terminal-archives.md)。

- [主控读取](../../packages/coding-agent/src/core/swarm/host.ts)经团队调用[报告分页](../../packages/coding-agent/src/core/swarm/reports.ts)。序列化成功后利用本次起止位置更新连续进度，无第二次解析或重复计量。只有从头连续返回至末尾的共享报告进入队列。面板、收件确认、跳到末页、盲组和失败诊断不参与。重新读取首页且还有下页时，立即退出候选队列。
- [协作板](../../packages/coding-agent/src/core/swarm/board.ts)只持有已封存收件箱的引用，容量受现有 1,024 条记录限制。每次读取通过原始身份直接查询，维护可回收字节数。新工作通过完整预检，写入确实缺空间时，按队列顺序仅释放足够的正文。保留原成员地址、版本和交卷状态，旧查询返回过期标记。团队销毁时清空。原有 1 MiB 和 1,024 条上限均不变。
- [成员面板](../../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts)按名称索引替换已过期的提交，只有正在显示的报告需要清除详情缓存和刷新。过期不产生第二条完成事件。新分配限于首次加入候选队列的集合存储、过期时替换的冻结记录和选中详情的缓存重置。无逐帧历史扫描、回调、Promise、计时器或额外帧复制。

## 同机观测

[报告基准](../../scripts/bench/swarm-reports.ts)使用真实调度、收件箱与序列化，模拟 Worker。相同前缀为八个团队各 256 人，共 2,048 次启动、分页、关闭，逐项核对身份与正文。三轮采样，含分配采样开销，堆每 64 次取样，结束后四次受控 GC。

| 指标 | 基线 | 候选 |
| --- | ---: | ---: |
| CPU 三轮，ms | 63、62、32 | 47、47、47 |
| 每项采样分配中位数，B | 26,614 | 26,740 |
| 采样堆峰值中位数，MiB | 37.33 | 37.48 |
| 回收后堆中位数，MiB | 19.70 | 19.72 |
| 峰值 RSS 中位数，MiB | 121.76 | 121.67 |

主要分配点为夹具、报告序列化和文本检查。同等前缀采样分配增加约 0.5%。单队继续到 1,024 人，1,024 份原文逐一核对通过，768 份旧正文过期，最后 256 份仍保留。CPU 三轮为 31、31、110 ms，墙钟均在 34 至 35 ms。单队尚存活时首份原提交的弱引用已释放，停队后所有采样弱引用均释放。没有将短时 CPU 数字解释为整体加速。

面板稳定 20,000 次与进度栏稳定 100,000 次均零新增帧，切换各 5,000 次产生各 5,000 帧。三轮切换 CPU 中位数分别从 78 到 77 ms、32 到 31 ms，每帧采样分配从 7,214 到 7,242 B、4,388 到 4,395 B。面板开启时 10,000 条不可见便笺仍零次重绘，CPU 为 125、141、140 ms，基线为 141、125、125 ms，每条采样分配中位数从 8,650 到 8,609 B。另测组件稳定、切换、时间线滚动和反复开关各 25,000 次。重开后抽查 251 个关闭实例，回收后存活数为零。未测物理终端写入。

## 复验

先按仓库约定设置子进程临时目录。旧版仅执行等量前缀，将基准读取替换为当时宿主使用的 `reportPage(team.readMember(name))`，不依赖旧版尚无的过期字段。

```powershell
npm run check
npm run build:offline
npm run test:hot
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-*.test.ts tests/worker-dock.test.ts tests/background-shell-tasks.test.ts tests/native-swarm-bench.test.ts tests/native-swarm-evaluation.test.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-reports.ts --prefix
node --expose-gc --experimental-strip-types scripts/bench/swarm-reports.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-posts.ts --panel
```

类型检查、离线构建、140 项热路径检查与 364 项相关测试通过。默认跳过的 Windows MXC 用例按[前轮方法](swarm-post-receipts.md#复验)在真实沙箱与模拟提供商上单独通过。未使用付费模型。本轮尚未覆盖第 1,025 名成员。后续见[成员轮换验证](swarm-member-turnover.md)。盲组归档和跨重启恢复待验证。
