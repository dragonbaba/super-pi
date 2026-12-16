# SP110-19 · 长历史改宽时分开测高和绘制

Windows x64，Node 26.13.0，对照 `6c43831e3`。备用屏经 ScrollView、ViewportContainer 与 RetainedContainer 先取得精确总高，再按绝对行合成选区、历史窗口或尾部，保留 Kitty 裁切和原子写队列。采用同步、精确的两阶段处理，避免异步校正导致滚动条或选区跳动。

每个已完成项仍只保留一份绘制行，额外保存一个宽度和高度数值。滚回该宽度时先复用高度，仅进入窗口时才生成新宽度的行。版本、视觉代次和四项展示上下文必须一致。内置 Text 对可直接测量的单行按与折行器相同的空格、词及 CJK 边界计数。未知高度仍完整渲染，包含首次布局、首次改宽的 Markdown、活动项、复杂字素、转义序列和自定义渲染。改宽仍遍历高度记录，未做异步高度估算。定向和全局失效清掉对应缓存，完全释放时清空索引。无逐项新增回调、Promise、任务或数组。另复现了测量失败后重试返回 6 行而非 8 行的问题，现仅在全部测量成功后发布宽度。

同机计时与分配采样分开。三组视口、总高度和滚动哈希相同。下表为往返改宽，时间单位 ms。

| 样本 | 次数 | 首帧 | P50 | P95 | 采样 MB/次 |
| --- | --- | --- | --- | --- | --- |
| 300 Markdown | 12 | 3.97→4.06 | 3.596→0.067 | 4.04→4.06 | 5.04→0.50 |
| 5,000 Text | 10 | 36.78→4.02 | 5.94→0.125 | 36.78→4.02 | 24.18→0.18 |
| 50,000 Text | 10 | 303.38→14.16 | 54.84→1.115 | 310.71→14.16 | 211.36→0.62 |

50,000 条的 CPU 2,001→16 ms，GC 67→0 次，采样堆峰值 318.31→84.53 MB，受控 GC 后改宽阶段堆增量 −91→62 kB，采样首位 `splitIntoTokensWithAnsi`→`prepareViewportIndex`。同宽滚动 P95 0.0016→0.0017 ms。Markdown 测高所需完整渲染 3,600→300 次。

本机 ABBA 补充探针从 120 列改到 81 至 72 列，交替底部和中段，50,000 条 Text 各 10 次。已完成项实际渲染 500,000→205 次，哈希均 `cd29353095d6210c`。中位 299–302→12.97–13.32 ms，首次 309–314→17.33–17.81 ms，仍超过 16 ms。初始驻留增量 55.6–55.8→56.4 MB，改宽后 59.4→56.55 MB，释放后 0/200 引用存活。另对单个 BMP 单位及随机串做差分，70,029 次直接计高全部匹配，110,535 次保守回退，其余空白由 Text 处理。

备用屏 2,000 帧采样 10,864→10,930 B/帧，20,000 次写队列 119→119 B/次，慢写门控 1/0/1，刷新和取消后归零。三组 150 帧增长哈希相同，P95 0.232/0.545/0.490→0.221/0.527/0.509 ms。类型检查、12 包离线构建、490 项定向测试及扩展后的 17 项视口测试通过。未测桌面终端实际绘制。

```sh
npm run build:offline
node --expose-gc --test tests/tui-viewport.test.ts tests/tui-viewport-boundaries.test.ts tests/tui-retained-transcript.test.ts tests/tui-layout-frame-scope.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group resize
node --expose-gc scripts/bench/tui-render-baseline.ts --group resize --sample
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
