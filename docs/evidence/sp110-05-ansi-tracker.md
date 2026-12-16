# SP110-05 · 跳过无控制序列的样式追踪

Windows、Node 26.13.0，对照 `af1520d6f`。Text、Markdown、选择器和面板走 wrapTextWithAnsi，工具预览经 visual-truncate 走 wrapTextWithAnsiTail。软换行时 wrapSingleLine 按 token 追踪，长词自行处理。此前另有跨行 tracker，即使末行也按码元重新解析一遍。

单行直接返回软换行结果，省掉外层拆行数组、结果数组及跨行 tracker。多行与尾部仅在存在下一行时更新跨行状态。小于三个码元无法组成有效序列，其余用 indexOf 找 ESC，复用 findTerminalSequenceEnd，不再在该路径构造 extractAnsiCode 返回对象。中断处前进一个码元，保留紧随的 ESC。原有 SGR 参数、链接和输出行归本次调用所有，未新增整串复制、容器、缓存、池、回调、Promise 或控制器。多行完整输出仍使用既有拆行数组，工具尾部仍按调用方上限保留。

## 复现与对照

临时给两版 dist 的 findTerminalSequenceEnd 加计数，另用无计数版本预热 60 次后按旧新新旧计时。输入和行哈希一致。下表为 wrapTextWithAnsi 每次调用，多行输入均以 LF 结尾。

| 输入与列宽 | 序列探测次数 | 平均耗时 µs，旧 / 新 / 新 / 旧 |
| --- | --- | --- |
| x 重复 32,768，40,000 列 | 32768 → 0 | 100 / 41 / 41 / 101 |
| 160 行，每行 150 个 a，160 列 | 24000 → 0 | 82 / 38 / 36 / 79 |
| 120 行，每行 130 个 b 加红色 RED 和重置，160 列 | 16202 → 242 | 90 / 57 / 53 / 82 |
| 100 行，每行加粗 A、绿色 B、重置，80 列 | 503 → 303 | 33 / 32 / 32 / 31 |

- 同机 12,000 组混合输入的完整和尾部换行均与旧版一致。回归覆盖 CRLF、CR、LF、末尾空行、嵌套颜色与重置、残缺 CSI / OSC、跨行 OSC 8 及下一次调用。17 文件 297 项测试、类型检查、离线构建通过。
- Unicode 与 Markdown 各八组以及三种 150 帧增长场景输出哈希一致。ANSI 混排换行每批 1,024 条，首批 13.37 → 12.54 ms，五批 P50 12.72 → 11.13 ms，P95 13.54 → 12.54 ms，CPU 78 → 62 ms，GC 各 4 次，观测堆峰值 46.05 → 38.54 MB，强制 GC 后增量 93 → 36 kB。单独采样 16633 → 12897 B/行，主要为 splitIntoTokensWithAnsi。另测 P50 12.89 / 10.89 / 10.92 / 12.80 ms。
- 混合文种换行 P95 5.81 → 6.07 ms。Thinking 500 帧 P95 3.39 → 3.42 ms，最大 3.71 → 4.06 ms，CPU 952 → 891 ms，GC 各 38 次。三个增长场景 P95 分别 0.274 → 0.275、0.622 → 0.613、0.627 → 0.645 ms。未观察到普遍帧延迟改善。
- 生产备用屏幕 2,000 帧采样 10993 → 11106 B/帧，主要分配点从 renderComponentsViewport 变为 layoutComponent，销毁后强制 GC 增量 1.33 → 1.07 MB。队列 20,000 帧约 119 B/帧，flush 后活动和待写字节归零。全量回放受阻时活动、待写、重绘意图引用 1、0、1，flush、abort 后对应引用清空。队列失败和销毁沿用原测试。

## 复跑

```powershell
node --test tests/tui-markdown-incremental-wrap.test.ts tests/tool-result-presentation-ui.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-frame-queue.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode --sample
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
