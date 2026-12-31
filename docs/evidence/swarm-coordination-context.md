# Swarm 主控上下文与压缩

## 复现与修复

在 `5ffecd7f8` 的 Astra 离线夹具中，按顺序提交任务、只读限制和第三条要求，登记第三条的证据缺口。交接后让一次工具调用触发阈值压缩，压缩开始时再交接一次。原先只在工具结束时取快照。新事件在压缩中到达时，待办使旧检查点跳过恢复，下一请求末尾只见压缩记录。单独恢复首尾两条也会遗漏中间的只读限制。

现在在[下一轮准备](../../packages/coding-agent/src/core/agent-session.ts)提交压缩后取同一份待办快照。按事件选用操作说明，复用已配对的工具结果和原有接纳路径。没有新事件时也能恢复。任务提示和开发者指令前缀不变。

[要求索引](../../packages/coding-agent/src/core/swarm/revisions.ts)复用用户原文预览。仅在来源更新或恢复时遍历当前变动范围。中间预览按正文 UTF-8 字节和条目开销沿用板面单帖容量，另报未展开数量。未授权的历史、成员自述和旧压缩摘要不会成为用户要求。主控查原文时按来源号逐条读取。

[协调状态](../../packages/coding-agent/src/core/swarm/coordination.ts)用弱键把当前投递对象关联到生成时的修订号。会话写入后才推进已发布修订，不以生成提示或查询状态充当接纳。已接纳的旧消息不消费后续追加。压缩、任务切换和停止清除旧关联。重复交接保留版本、来源编号和当前缺项。未增加逐帧、逐样本或供应商增量操作。

## 回归和发送边界

Windows，Node 26.13.0，类型检查与离线构建通过。团队 182 项、宿主 9 项、交互 6 项、压缩 4 项、工具配对 1 项、热路径 141 项通过。

- [压缩夹具](../../tests/provider-contract/openai-compaction-lifecycle.contract.test.ts)分别覆盖压缩时有无新交接。工具只执行一次，原始结果在压缩请求中只有一份。恢复请求中有一个压缩项，包含中间限制和第三项缺口，没有重放旧结果。下一次用户发言不会再追加旧提示。另以缓存 WebSocket 与 SSE 夹具核对续传、手动压缩和指令漂移拒绝。
- 在模拟 HTTP 发送入口复用已有正文和压缩缓冲区计数。发生第二次交接的一轮，压缩、恢复、后续用户请求的正文依次为 63,603、64,386、64,709 B，对应 zstd 后为 15,661、15,506、15,636 B。未发生第二次交接时，恢复请求为 63,255 B，压缩后 15,545 B。压缩结果受动态标识影响。原缺失提醒的请求不参与性能对照。
- 使用本地模拟提供商，未调用线上模型或 MXC。用量为夹具输入，真实 token 与费用未测。跨进程恢复另验。

## 固定活动量

三组交错运行各三次，取中位数。同一驱动的基线沿用每次输出完整首尾要求的旧行为。每组 10,000 次验证、10,000 次重交、10,000 次条件核对和 20,000 页确认，16 个弱引用目标均释放。每 1,000 次模拟一次已提交压缩后的状态重建。长历史组多 500 次追加及对应撤回，当前有效要求相同。

| 组别 | 原文摘要次数 | 协调 JSON 合计 B | CPU ms | 墙钟 ms | 采样 B/次 | 峰值堆 / 回收后堆 MiB | 峰值 RSS MiB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 原路径 | 10,000 | 9,112,092 | 813 | 542.6 | 36,520 | 49.80 / 21.96 | 165.93 |
| 候选 | 10 | 3,237,972 | 734 | 551.6 | 35,913 | 50.55 / 21.95 | 166.97 |
| 候选长历史 | 10 | 3,297,972 | 829 | 556.5 | 35,880 | 50.73 / 21.97 | 165.29 |

主要分配来自驱动、随机编号和板面投递。长历史组额外 6 B/次来自修订号和来源号位数。三组首轮 CPU 分别为 813、719、874 ms，长历史第三轮为 688 ms。候选墙钟中位数增加 9 ms，峰值堆增加 0.75 MiB。协调摘要字节不代表整个请求，未据此推断模型成本或整体提速。

## 复跑

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="continuous RSS|background shell|Swarm foreground|CodeMode edit waits|native review coverage" tests/swarm-host.test.ts
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="round reminders|an idle escalation|one user request can delegate|Swarm TUI commands maintain|idle Swarm wake|interruption holds a coalesced wake|wake after tool result" tests/swarm-preview.test.ts
node --experimental-strip-types --test --test-name-pattern="Astra resumes the Swarm|wake instructions" tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
node --experimental-strip-types --test --test-name-pattern="Swarm yields a paired result" tests/codex-request-body.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --criteria --context
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --criteria --context --history
```
