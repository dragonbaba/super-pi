# SP110-06 · 扩大短键缓存并限制总长度

Windows、Node 26.13.0，基线 `816da5673`。[上游 #13078](https://github.com/earendil-works/pi/pull/13078) 将测宽缓存从 512 增至 4,096 项。Super Pi 全输入和 Unicode 核心共用一个 FIFO，缓存时复制键以隔离原文。内置 Footer 已按访问游标增量读取 session_info，按会话和历史代失效。公开 SessionManager.getSessionName 仍会复制条目再逆序查找，程序状态上报等调用独立于 Footer 绘帧。本项只调整测宽。

## 仅改容量的反例

对基线 dist 的 utils.js 用进程内 Node 模块钩子分别替换 WIDTH_CACHE_SIZE，按表中顺序和逆序各跑一次。另在临时副本统计两个 Map.get 的命中和删除次数。300 条 Markdown 改宽 12 次，5,000 和 50,000 条 Text 各改宽 10 次。每组先同宽滚动 250 次，均无缓存查询。输出、滚动哈希、测量项数和高亮计数一致。下表耗时为两轮 P50，单位 ms。

| 容量 | Markdown 命中 / 86400 | Markdown | 5k Text | 50k Text | 50k 两轮 CPU ms |
| --- | --- | --- | --- | --- | --- |
| 512 | 60400 | 18.61 / 19.25 | 5.40 / 5.23 | 61.12 / 61.90 | 2047 / 2079 |
| 1024 | 60816 | 17.92 / 17.76 | 5.98 / 5.80 | 65.01 / 62.91 | 2094 / 2141 |
| 2048 | 61008 | 18.83 / 18.31 | 7.07 / 6.63 | 166.29 / 193.76 | 2485 / 2516 |
| 4096 | 86400 | 16.76 / 16.50 | 9.23 / 9.70 | 221.67 / 228.24 | 3061 / 3124 |

50k 淘汰次数从 790090 降至 754755，但每次从头创建键迭代器使耗时上升，4,096 项两轮最慢帧 936 / 992 ms。固定 4,096 后，用持续迭代器或固定环形数组替换淘汰，两者 P50 都回到 54–57 ms。采用持续迭代器，避免另存一份键引用数组。

## 候选和生命周期

Text / Markdown、Editor、工具结果预览、覆盖层及 TUI 布局 → visibleWidth → rememberWidth。仅未命中的键进入缓存。模块持有一个 Map、一个总长计数和首次淘汰才建立的键迭代器。插入前同时检查 4,096 项、524,288 个 UTF-16 单位，每键仍限 1,024，保留 ownedTerminalFragment。迭代器能看到后续插入，只在需要淘汰时前进并删除刚取得的键。单键可放进空表，故不会读到迭代终点。未增加每次调用的数组、回调、Promise、控制器、对象包装、池或整帧复制。现有键复制和迭代结果仍有成本。

1 MiB 只约束键数据，Map、字符串和迭代器另占堆。用 80、1024、1025 单位的不同中文键各连续写入 32768 次，循环四轮，另做 50 轮长短交替并核对计数和键总长。80 单位键稳定 4096 项，满长键 512 项，超限键不改变驻留集合。首轮强制 GC 后相对启动堆增量分别约 1.00 / 1.14 / 1.15 MB，旧版约 0.17 / 1.14 / 1.14 MB。后两轮两版均有约 1 MB 启动堆被回收，不能按负值推算缓存成本。模块缓存跨会话存在，淘汰释放旧键，不持有消息、终端或组件引用。

## 最终复测

- 旧新新旧，300 条 Markdown P50 18.43 / 16.10 / 16.53 / 18.15 ms，首帧也是 P95，27.78 / 24.62 / 24.29 / 25.95 ms。CPU 282 / 360 / 344 / 344 ms，未稳定下降。候选 2120 个键，改宽 86400 次全命中。5k P50 5.41 / 4.84 / 4.91 / 5.17 ms。
- 50k P50 56.84 / 53.80 / 52.80 / 56.65 ms，首帧 319.67 / 305.36 / 305.67 / 316.26 ms，P95 320.70 / 311.80 / 306.70 / 317.35 ms，CPU 1906 / 1968 / 2032 / 2077 ms。观测峰值堆 324 / 322 / 322 / 324 MB，GC 后本阶段增量绝对值均小于 16 kB。历史全量改宽和峰值堆仍待 19、27。
- Unicode、Markdown、改宽、三组 150 帧增长场景哈希一致。1,024 行预热后 ANSI 换行批 P50 11.07 → 8.65 ms，采样 12690 → 9523 B/行，主要为 splitIntoTokensWithAnsi。复杂字素换行 10.17 → 0.12 ms 来自重复命中。新增 8,192 行超容量对照，中文标点测宽 P50 4.96 / 4.40 / 4.21 / 4.78 ms，复杂字素 223 / 156 / 151 / 179 ms，首轮偏高。标点换行 58.99 / 56.41 / 58.79 / 56.32 ms，未见稳定收益。
- Thinking 500 帧 P95 3.28 → 3.24 ms。三组增长 P95 0.289 → 0.278、0.611 → 0.663、0.616 → 0.601 ms。备用屏幕 2000 帧采样 10916 → 10939 B/帧，主要分配点 layoutComponent 和 renderComponentsViewport，销毁后 GC 增量 1.33 → 1.35 MB。独立队列 20000 帧 119 → 129 B/帧，不调用测宽。回放阻塞时活动、待写和重绘意图 1、0、1，flush、abort 后相关引用归零。
- 本地 307 项含 AST、失败、取消、销毁和 Footer 生命周期通过。类型检查与 12 包离线构建通过。单独复跑基准测试与类型检查通过。

## 复跑

```powershell
node --test tests/tui-visible-width.test.ts tests/tool-result-presentation-ui.test.ts tests/footer-session-scan.test.ts tests/tui-render-baseline.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group resize
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode --large-unicode
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode --sample
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
