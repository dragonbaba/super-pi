# SP110-25 · 上下文用量查询

Windows x64，Node 26.13.0，对照 `e573f462a`。AgentSession 发出会话事件后，[statusline](../../packages/statusline/src/statusline.ts) 替换内置页脚，按事件更新上下文读数。配置 context 时，启动读一次、100 次绘制无新增查询、切模型再读一次。[内置 Footer](../../packages/coding-agent/src/modes/interactive/components/footer.ts) 在 Alt 布局中每帧请求用量，结果参与文本与光标差分，最后通过帧队列写出。已有会话统计游标只覆盖累计值，原来 20 次绘制和一次追加后查询复制 21 条完整分支数组。

## 处理与验证

[AgentSession](../../packages/coding-agent/src/core/agent-session.ts) 创建一个显示用游标，记录会话管理器、上下文代次、叶节点、最近助手和付费压缩账本条目的 ID 及检查点标记。首次读和上下文代次改变时从叶向前定位至最近压缩或根，普通追加只看新尾部。先完成遍历再提交位置。历史不确定或会话已释放时走完整分支，dispose 解除游标引用。不缓存消息、用量估计或模型。每次重新核对当前模型、设置、真实消息身份和付费边界。请求及自动压缩决策继续使用原有完整分支和基准。未命中最近助手或账本时仍可能回查当前压缩区间，估算尾部令牌也仍有实际成本。

[测试](../../tests/tui-context-usage.test.ts) 包含改写用量、等值副本、不同模型的多笔账本、压缩、分支摘要、重置和新会话。原版分支复制断言失败。对 10,000 次种子 25012718 的分支、追加、复制、模型、压缩与消息替换操作逐次读两次，20,000 个返回值与父版完整分支计算一致。AST 覆盖游标及付费判断。无新增逐帧闭包、Promise、控制器、包装对象、整帧字符串副本或对象池。原有估算对象、公开用量结果和页脚行仍会生成。

## 实测

[驱动](../../scripts/bench/tui-context-usage.ts)使用真实会话与内置页脚，离线模型。父版、候选、候选、父版依次各跑计时和采样，模块钩子替换父版 agent-session.ts。每组预热 40 帧后测 1,000 帧、2,000 行，初末哈希与行数一致。每组分支复制 1,000 → 0，候选下表三个场景每帧 getEntry 分别 0、1、2 次。

| 场景 | 首帧 ms | P50 ms | P95 ms | CPU ms | 采样 kB/帧 |
| --- | --- | --- | --- | --- | --- |
| 5,000 项 | 0.174–0.186 → 0.075–0.083 | 0.099–0.103 → 0.006 | 0.119–0.127 → 0.010–0.011 | 94–171 → 0–30 | 165–166 → 7.9–8.1 |
| 再压缩、追加助手与 5,000 条元数据 | 0.354–0.363 → 0.046–0.051 | 0.254–0.257 → 0.005 | 0.289–0.303 → 0.006–0.007 | 265–266 → 0–16 | 243–244 → 7.4 |
| 再追加待提交付费边界 | 0.300–0.311 → 0.045–0.050 | 0.246–0.249 → 0.005 | 0.289–0.306 → 0.005–0.006 | 297–345 → 0–16 | 243 → 7.4 |

短跑 CPU 计数精度有限。首位分配 getBranch → next，计时轮 GC 5–7 → 0，峰值堆 82–83 → 57 MB，受控 GC 后增量 −29 至 +46 → +10 至 +31 kB。普通组增量约 +13 → +16 kB。另测 256 次包含历史工具体的压缩后读数及绘制，两版均 329,509 tokens、512 行、81,152 字符、零序列化，采样 6.06 → 3.12 MB，释放后会话、设置和页脚弱引用均为零。

备用屏 2,000 帧 P95 0.0429 → 0.0427 ms，11,002 → 10,979 B/帧，峰值 RSS 108.3 → 107.9 MB。队列 20,000 帧 117 → 120 B/帧，阻塞回放保持一写一意图，冲刷、中止后帧引用清零。三组增长流各 150 帧 P95 0.230/0.573/0.499 → 0.230/0.536/0.511 ms，最终哈希一致。完整备用屏测试用于检查回归，未把内置页脚收益推算到默认 statusline。

## 复跑

`npm run check`、`npm run build:offline` 和 429 项测试通过。另见[备用屏、队列和增长流命令](sp110-20-render-backoff.md)。

```powershell
node --expose-gc scripts/bench/tui-context-usage.ts
node --expose-gc scripts/bench/tui-context-usage.ts --sample
node --expose-gc scripts/bench/compaction-usage-epoch.ts --footer
node --expose-gc --test --test-concurrency=1 tests/tui-context-usage.test.ts tests/statusline-host-compatibility.test.ts tests/compaction-usage-epoch.test.ts tests/compaction-usage-epoch-hot-paths.test.ts tests/alpha-footer-scans.test.ts tests/source-invariants.test.ts
```
