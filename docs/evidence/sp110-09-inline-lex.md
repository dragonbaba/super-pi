# SP110-09 · 复用未变化的行内解析

Windows、Node 26.13.0，基线 `e22b1d42f`。适配 [#12982](https://github.com/earendil-works/pi/pull/12982)。Markdown.render → lexMarkdown → marked 先划分所有块，再按队列填充各块行内数组。每次仍处理整篇的块边界和 CRLF / CR，避免 `See issue` 后的 `#` 被追加成 `#12959` 时错误保留旧标题。

## 复用条件和释放

- 仅增量模式启用。直接检查 marked 自己的 inlineQueue，按位置和完整文本比较。复用时把不可变行内 token 引用写入新块的目标数组。未复用外层块或可能被改写的代码围栏。跳过最后一项，出现定义必需的 `]:` 即整篇重新解析，普通文字中的同一序列也会保守回退。遇到跨块链接或原始 HTML 状态、非空目标或预算耗尽时，剩余队列按原顺序解析。
- 组件只保留一段队列前缀，入选的源码合计最多 262144 个码元，队列项与递归行内 token 数分别不超过 8192，沿用 4 Mi 渲染字符上限。新入选项在解析前通过 ownedTerminalFragment 独立持有其源码，避免嵌套 raw/text 切片引用多代全文。既有 Lexer、队列、目标数组和 token 仍由 marked 构造。未增加每项闭包、Promise、控制器、包装对象、数组、Map、Set、对象池或整帧复制。
- 解析前断开组件的旧队列，异常不提交新队列，finally 恢复共享 tokenizer 的旧 lexer。无内容、超预算、失效、组件释放均放弃相应缓存。测试在组件存活时通过 WeakRef 检查超限前的队列和 token、再次建立后释放的队列和 token 均可回收，随后再次渲染与新组件一致。含异常、重入和嵌套异常测试。

## 同机验证

对 dist 的 Lexer.prototype.inlineTokens 单独计数，包含递归调用。每次追加一段带粗体的中文、一项列表或一行两列表格，200 次。各场景全部帧输出哈希与旧版一致。

| 输入 | 调用次数 前 → 后 | 传入码元次数 前 → 后 |
| --- | --- | --- |
| 段落 | 40200 → 798 | 327790 → 6742 |
| 列表 | 40200 → 798 | 227290 → 4747 |
| 表格 | 60700 → 801 | 264795 → 3776 |
| 带引用定义的段落 | 40200 → 40200 | 327790 → 327790 |

- 固定种子 11008，2500 组、每组 20 帧追加和替换，包含定义、未闭合链接、原始 HTML、CRLF、表格、列表、数学、代码、代理单元。旧版和增量版 token 树及 links 逐帧全部一致。基准 8 组 Markdown、3 组 150 帧增长及密集、表格场景最终输出哈希一致。
- 300 帧 paragraphs 首帧 0.111 → 0.112 ms，P95 0.357 → 0.216 ms，最慢 0.584 → 0.487 ms，CPU 63 → 47 ms，GC 4 → 2 次，峰值堆 39.30 → 39.12 MB，强制 GC 后增量 503 → 534 kB。采样 227163 → 157743 B/帧，首位仍为 getTokenSignature。旧新新旧交替 P95 为 0.361 / 0.212 / 0.220 / 0.362 ms。列表 P95 1.201 → 1.049 ms，采样 1103807 → 958472 B/帧，首位 list。
- 5000 条历史、80 帧表格，首对 P95 5.81 → 4.61 ms，CPU 282 → 266 ms。交替 P95 5.94 / 4.56 / 4.64 / 5.88 ms，CPU 344 / 297 / 359 / 344 ms。候选峰值堆 约 94 MB，高于原有约 88 MB。114090 码元的单段密集格式 180 帧 P95 292 → 299 ms，121 → 120 帧超 16 ms。单个持续变化的行内输入仍全量解析，留给 12。
- 生产备用屏幕 2000 帧采样 10925 → 10963 B/帧，主要分配点 均为 layoutComponent，销毁后 GC 增量 1.37 → 1.34 MB。队列 20000 帧 116 → 117 B/帧，flush 后活动、待写字节归零。回放受阻时活动、待写和意图引用为 1、0、1，flush 和 abort 后对应引用归零。类型检查、12 包离线构建、326 项本地测试通过。

## 复跑

```powershell
node --expose-gc --test tests/source-invariants.test.ts tests/tui-markdown-incremental-wrap.test.ts tests/tui-complex-markdown.test.ts tests/alpha-markdown-ownership.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown --sample
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --shape dense --deliveries 180
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --shape table --deliveries 80
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
```
