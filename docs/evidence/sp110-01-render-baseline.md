# SP110-01 · TUI 离线基线

Windows x64，Node 26.13.0，生产源码 `70b665900`，使用本项脚本和离线构建。原有短替换不能复现持续增长的 Thinking。新增[组件基准](../../scripts/bench/tui-render-baseline.ts)和[流式形态](../../scripts/bench/tui-paced-real-leaf.ts)。本项没有修改生产热路径。[前期调查](tui-render-pi-1.10-audit.md)保留旧探针的口径。

## 复跑

在仓库根目录使用独立任务临时目录，将子进程的 TMP、TEMP、TMPDIR 指向该目录。先运行 `npm run build:offline`，完成后串行执行。组件基准可加 `--smoke` 做小规模正确性检查，或用 `--group unicode|markdown|code|editor|resize` 单独运行。`--sample` 开启堆分配采样，计时另跑。留存 JSON 时分别注明 HEAD 和未提交改动，dist 必须与被测源码对应。

```powershell
npm --silent run bench:tui-render-baseline
npm --silent run bench:tui-render-baseline '--' --smoke
node --expose-gc scripts/bench/tui-render-baseline.ts --sample --group code
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --shape prose --deliveries 775
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --shape dense --deliveries 180
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --shape table --deliveries 80
node --test --test-concurrency=1 tests/tui-render-baseline.test.ts tests/tui-real-hot-paths.test.ts tests/tui-hot-paths.test.ts tests/tui-frame-queue.test.ts tests/tui-retained-lifecycle-benchmark.test.ts
```

## 覆盖与观察

- 流式场景挂载 5,000 项历史，120×40，每帧合并 20 次更新。`render` 单独统计 renderNow 到同步接收端，`delivery` 包括事件处理。三项分别写入 775、180、80 帧，完成项重绘均为 0，末帧组件内容与全新排版相同，两个批次最终哈希一致。首批 P95 分别为 106.53、338.25、26.26 ms，第二批为 209.46、710.43、25.10 ms。第二批分别有 56、146、29 帧超过 16 ms，峰值 287.39、842.36、25.82 ms。长正文第 676–700 帧到 726–750 帧中位从 0.97 增至 227.36 ms。两批之间调整了基准统计代码，生产实现相同。
- 组件默认运行 35 组。Unicode 每组预热后五批，每批 1,024 行，序号在正文中。全量字素分段对照测宽，校验换行前后可见文本和 80 列上限。纯汉字和 10 个句号每批测宽中位分别为 13.14、12.15 ms。另含标点密度、框线、多语种、ANSI、OSC、APC 和复杂组合。
- 组件单独计 updateContent 加 render。15,890 和 31,890 单位的 Thinking P95 为 6.44、19.28 ms。后者累计进程 CPU 4,188 ms、113 次 GC、步骤间堆峰值约 90 MiB、受控 GC 前后存活堆差约 +555 KiB。首次短正文峰值 10.18 ms。JS 流式 600 行触发 120 次同步主题调用，P95 4.02 ms，独立采样约 527 MB 累计分配，最大采样点 exec。TS 同步调用 0 次。七种代码输入采样与计时输出哈希逐一匹配。TS 仅比较待着色的流式行。旧探针重跑长 Thinking 和 JS 分别为 19.98、3.64 ms，早期 44.27、10.72 ms 未稳定重现。
- 千行直接载入上键、历史恢复下键、折叠粘贴上键中位分别为 154.49、152.75、0.007 ms。直接载入输入字符中位 38.52 ms。以展开原文和插入位置校验，折叠粘贴只作短标记对照。300 条 Markdown 改宽 12 次共 3,600 次高亮，固定宽度滚动新增 0 次。5,000 和 50,000 条 Text 改宽十次共测量 50,000 和 500,000 项。五万项改宽两轮中位 507 和 1,316 ms，后者峰值 3,604 ms。此处只测 RetainedContainer 的视口，不含终端写入。
- 既有 `tui-secondary-panels.ts --timing-only` 覆盖 MCP（`--runs 150`）、技能滚动、通用菜单滚动和筛选（各 `--runs 1500`，分别加 `--skills --scroll`、`--menu --scroll`、`--menu --filter`）。三项大列表每次均有相应状态变化和写入，全部释放。`bench:tui-paced-tool-leaf` 四组各 20,000 次更新，末状态正确。`bench:tui-paced-streamed-tool-args` 十组各 20,000 次更新，收尾待处理键及任务为零。`bench:tui-frame-queue-allocations` 写入 20,000 帧，刷新后活动和等待均为零。`bench:tui-retained-lifecycle --runs 1 --warmup 1` 释放后视口记录为零。队列测试覆盖背压、取消和下一次写入。

耗时含 JIT、调度和运行时波动。组件的进程 CPU 含循环和内存采样，短操作可能低于计数精度。堆峰值只在步骤之间观测，受控 GC 后仍保留当前状态，采样时还包括分析器数据。仅凭这些值无法判定泄漏或提速。结果不包含桌面绘制、IME、真实网络提供商和 MXC。后续按[实施计划](../upstream-pi-1.10.0-implementation-plan.md)分层验收。
