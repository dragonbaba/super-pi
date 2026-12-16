# SP110-04 · Unicode 换行和终端列布局

基于 `ae2a905dd`，Windows、Node 26.13.0。[测宽表](sp110-03-unicode-width.md)命中后，中文换行、长词、标签截断、光标与 OSC 8 命中、覆盖层和选区仍调用完整分段器。新回归中的 14 次调用降为 0。用固定种子 11004 在本机对两版 dist 比较 12,000 个混合输入，每例检查换行及尾部、截断、切片、覆盖、选区、三种光标列结果和链接，共 120,000 次完全相同。包括严格切片、制表符、组合符、孤立代理、残缺控制序列及小数截断宽度。

## 调用链和边界

Markdown / Text → wrapTextWithAnsi 或 Tail → splitIntoTokensWithAnsi / breakLongWord，Editor / Input / 面板 → 截断、光标，TUI 帧 → overlay / scrollbar / selection / link → 切片、列命中和反显。按终端控制序列划分文本段。独立单元复用只读宽度表和原字符串，其他段整体走 Intl.Segmenter。截断在首次越界立即停止，每个已知单元至少一列，所以只需确认至上取整列数加二，覆盖越界单元及其右邻。保留 ASCII 词组快路、原拼接和样式顺序。

未引入回调、生成器、异步任务、对象封装、共享工作区或新缓存。保留已有结果字符串、分词数组、迭代器和调用方 scratch。切片临时引用释放后为 0 个码元。未改变排队、取消和原子提交。全量回放阻塞时活动帧、待写帧、重绘意图分别 1、0、1，flush 和 abort 后对应引用均清空。

## 同机对照

Unicode 每批 1,024 行，五批计时和采样独立。Unicode、Markdown 各八组和三种 150 帧增长场景输出哈希一致，交付数不变。采样值受噪音影响。

| 换行 | 批 P50 ms 前 → 后 | 批 P95 ms 前 → 后 | 采样 B/行 前 → 后 |
| --- | --- | --- | --- |
| 纯汉字 | 9.31 → 7.05 | 9.78 → 7.74 | 11779 → 7049 |
| 多种标点 | 9.16 → 7.58 | 10.37 → 7.83 | 11799 → 7290 |
| 混合文种 | 9.77 → 5.51 | 11.00 → 5.93 | 12306 → 7414 |
| ANSI | 29.41 → 13.28 | 40.39 → 14.34 | 21364 → 16825 |
| 复杂字素 | 11.05 → 11.05 | 11.75 → 12.35 | 11367 → 11379 |

- ANSI 首批 28.54 → 13.39 ms，总 CPU 156 → 62 ms，GC 4 → 4 次，观测峰值堆 52.15 → 46.02 MB，强制 GC 后增量 60 → 95 kB，最大采样点仍为 splitIntoTokensWithAnsi。另按旧新新旧复测，ANSI P50 为 32.35 / 13.22 / 12.84 / 32.49 ms，复杂字素 10.94 / 11.30 / 11.39 / 11.02 ms，后者有约 3% 开销。
- Thinking 500 帧首帧 0.16 → 0.15 ms，P95 4.53 → 3.46 ms，最大 5.18 → 3.88 ms，总 CPU 1203 → 1031 ms，GC 72 → 39 次，峰值堆 77.94 → 73.11 MB，GC 后增量 439 → 673 kB。仍为全量带样式渲染。
- 短 ANSI 切片混合样本含组合符和 emoji，15,000 次，P50 每 500 次 1.43 → 1.48 ms，956 → 974 B/次，主要为 highlightTerminalColumns。交替复测 1.49 / 1.60 / 1.44 / 1.44 ms，未见稳定提速。生产备用屏幕 2,000 帧 10843 → 10859 B/帧，主要为 layoutComponent，销毁后 GC 堆增量 1.335 → 1.333 MB。队列 20,000 帧 116 → 121 B/帧，flush 后活动、待写均为 0。

## 复跑

各版本先独立执行 `npm run check` 和 `npm run build:offline`。本地 17 个相关文件通过，新补的截断边界另跑通过。

```powershell
node --test tests/tui-visible-width.test.ts tests/tui-markdown-incremental-wrap.test.ts tests/tui-alt-overlay-selection-allocation.test.ts tests/tool-result-presentation-ui.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode --sample
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown
node --expose-gc scripts/bench/tui-ansi-slicing.ts --iterations 500 --batches 30
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
