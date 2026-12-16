# SP110-03 · 常用文字测宽

Windows x64，Node 26.13.0，基线 `df6f2ce05`。原路径遇中文和常用标点会解析整个 Unicode 核心。[测宽实现](../../packages/tui/src/utils.ts)用初始化后只读的 64 KiB Uint8Array 查列宽，0 表示需要完整分段。覆盖常用汉字、标点、假名、预组韩文、希腊文、西里尔文、全角字符和块元素。U+303F 为一列，U+302A–302F 等组合符触发整行回退。保留既有终端序列跳过、512 项共享缓存、1,024 单位键上限和键复制。跳过缓存的试验会让重复的近千字中文行中位从约 7 ns 增到 1,814 ns，未采用。

## 同机结果

两版均跑[完整基准](sp110-01-render-baseline.md)。35 组最终哈希、滚动与光标哈希、更新规模、高亮及测量计数全部匹配。三种流式场景各 150 次写入，哈希相同。下表测宽为预热后五批中位，每批 1,024 条不同输入。独立采样折算每次测宽的字节。

| 输入 | 测宽 ms 旧 → 新 | 换行 ms 旧 → 新 | 采样 B/次 旧 → 新 |
| --- | ---: | ---: | ---: |
| 纯汉字 | 12.25 → 0.59 | 21.45 → 9.23 | 8,907 → 1,071 |
| 64 字含十个句号 | 11.75 → 0.55 | 20.53 → 8.49 | 8,881 → 1,033 |
| ANSI 与标点 | 11.30 → 1.55 | 44.82 → 31.66 | 9,658 → 2,958 |
| 复杂组合字素 | 9.55 → 9.74 | 11.09 → 10.78 | 9,012 → 9,318 |

- 纯汉字首批 12.04 → 0.72 ms。分配首位由 visibleWidth 的分段变为缓存键复制中的 fromCharCode。独立交替 64 条重复近千字中文行约 7 → 8 ns，1,024 条不同输入中位约 136 → 5 μs。复杂 emoji 保留分段。
- 31,890 单位 Thinking 500 帧 P95 为 17.80 → 3.48 ms，累计进程 CPU 3,922 → 968 ms，GC 113 → 40 次，步骤间堆峰值 94.6 → 95.4 MB，受控 GC 后堆差 +569 → +440 kB。按新旧顺序重跑 P95 为 4.49 和 44.01 ms。完整基准中 JS P95 3.54 → 7.78 ms，千行直接载入上键中位 147.15 → 296.70 ms。同一构建按旧、新、新、旧交替加载两版测宽模块，单跑代码和编辑器组，JS P95 分别为 3.75、3.63、3.51、3.46 ms，上键中位为 271、273、281、278 ms。全组的翻倍差异未随版本稳定复现，两项均不宣称改善。
- 5,000 条 Text 十次改宽仍测量 50,000 项，中位 56.55 → 26.39 ms。五万条单独按旧、新、新、旧交替，逐轮测量 500,000 项，视口输出一致。中位分别为 1,123、191、175、1,216 ms，首帧分别为 1,961、478、473、1,949 ms。**步骤间堆峰值升高**，旧约 134–148 MiB，新约 305 MiB。受控 GC 后仍挂载历史时分别约 69、74 MiB。额外限制 V8 老生代为 192 MiB 后峰值 134 → 143 MiB，GC 后 69.0 → 69.1 MiB，中位 1,264 → 183 ms。禁用简单串缓存的独立试验仍约 264 MiB 峰值。观察值随堆配置变化，未确定峰值成因，SP110-19 和 27 继续验证改宽和长会话。

## 分配和释放

已核对 Agent 合并与快照 → AgentSession → InteractiveMode → 助手、工具、编辑器 → RetainedContainer、Markdown、Text → TuiAltScreen 布局与终端行 → TerminalFrameQueue → ProcessTerminal 写入及结束。变更只在测宽，模块持有一张固定表，无输入引用。每次扫描新增闭包、Promise、控制器、包装、数组、整帧复制均为零。未知字符仍按原算法分段，没有对象池。完整字素对照覆盖表中各字符、3,364 对标点、跨控制序列和不完整输入。宽度缓存淘汰与超长输入测试保留复杂字素以验证实际回退。

生产备用屏幕 2,000 帧各生成一次，均为 183 字节，无全屏复制，完成项重绘为零。写队列活动和待写峰值分别为 1 和 0，结束均为 0 字节。每帧采样 10,952 → 10,943 B，首位均为 layoutComponent。处置后受控堆差约 +1.34 → +1.34 MB，布局及组合引用归零。独立队列 20,000 帧采样约 113 → 121 B/帧，首位为计时 now，刷新后活动与待写引用为零。回放阻塞时一帧活动、零帧待写、一个重绘意图，刷新和中止后均释放。源码与 AST 检查覆盖写失败及取消后的生命周期边界。

## 复跑

在每个版本先执行 `npm run build:offline`。隔离子进程临时目录，串行执行下列命令。交替比较可在各自构建目录按同一顺序重复 `--group resize`。

```powershell
node --test tests/tool-result-presentation-ui.test.ts tests/tui-visible-width.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-frame-queue.test.ts tests/tui-real-hot-paths.test.ts tests/tui-hot-paths.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode
node --expose-gc scripts/bench/tui-render-baseline.ts --group unicode --sample
node --expose-gc scripts/bench/tui-render-baseline.ts --group resize
node --expose-gc --max-old-space-size=192 scripts/bench/tui-render-baseline.ts --group resize
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
