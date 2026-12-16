# SP110-23 · Box 背景和主题刷新

Windows x64，Node 26.13.0，对照 `41ebe1f05`。本地有[闭包背景动态变色测试](../../tests/tui-box-cache.test.ts)。适配 [#13061](https://github.com/earendil-works/pi/pull/13061)，第三方 Box 保留默认采样。内置工具行、分支与压缩摘要、技能、扩展消息和自定义条目显式选择[失效后重绘](../../packages/tui/README.md#box)。即使传入同一个函数，setBgFn 也使缓存失效。

工具或消息更新 → 版本与视口失效 → Alt 布局 → Box 比对原始子行 → 失配时填充、测宽一次并画背景 → 差分与光标合帧 → 写队列。Box 只持有上次非空输出和对应子行快照。子组件可复用并改写自己的数组。相同内容沿用快照，变化或缩短时最多复制一次匹配前缀。AST 新增两处互斥 slice，命中无新数组或逐行回调。空内容、主动失效、移除和缓存释放均清除引用。

主题回调在扩展 rebind 前注册，stop 按原回调身份移除。TUI 已覆盖挂载的面板和覆盖层，交互模式补充刷新暂时移出的编辑器和对话框。预览失败安装 dark 时也使缓存失效。旧版在 session_start 等待期间、隐藏编辑器和零采样断言均失败。新测试覆盖切换、预览回退和恢复。6 万组随机宽度、行数、中文、组合字符、Emoji、ANSI、截断控制序列对照输出一致。

## 实测

[驱动](../../scripts/bench/tui-box-background.ts)对父版、候选、候选、父版依次各跑计时和分配采样。父版用同一脚本导入原 Box，旧构造器忽略第四项。500 个 Box，每个两行内容和两行留白。各组初末哈希、行数和实际背景调用次数一致。每轮释放并受控 GC 后，500 个缓存弱引用全部消失。

- 预热 25 帧后命中 500 帧，100 万行。额外采样 250,000 → 0。首帧 0.155–0.187 → 0.016–0.022 ms，P50 0.132–0.145 → 0.008–0.009，P95 0.199–0.200 → 0.009–0.011。CPU 140–156 → 0–79 ms，短跑计数精度有限。采样约 212–214 kB/帧 → 724–761 B/帧，首位从 render 变为探针 memoryUsage。计时轮 GC 7–8 → 0，观测堆峰值 69–73 → 22 MB，受控 GC 后相对起点 +1.5 → −10 至 −15 kB。
- 宽度 90/91 交替 80 帧，首帧命中，实际绘制 158,000 行。P50 1.015–1.022 → 0.405–0.410 ms，CPU 94–203 → 46–48 ms。采样 1.24–1.26 → 0.82–0.84 MB/帧，首位均 repeat。计时轮堆峰值 70.6 → 76.3 MB，GC 3 → 5，受控 GC 后增量 157–336 → 221–232 kB。改宽峰值有上升。
- 生产备用屏 2,000 帧 P95 0.0457 → 0.0461 ms，采样 11,163 → 11,055 B/帧，首位均 layoutComponent，峰值 RSS 108.7 → 109.4 MB。队列 20,000 帧 120 → 119 B/帧。历史回放阻塞时一写一意图，冲刷和中止后帧引用为零。三组增长流各 150 帧，末帧哈希一致，P95 0.235/0.556/0.496 → 0.236/0.559/0.525 ms。虚拟化历史不会每帧渲染所有 Box，局部收益不能直接换算为整机帧率。

## 复跑

独立临时目录，`npm run check`、`npm run build:offline` 和 575 项测试通过。另见[通用基准命令](sp110-20-render-backoff.md)中的备用屏、队列、回放和增长流。

```powershell
node --expose-gc scripts/bench/tui-box-background.ts
node --expose-gc scripts/bench/tui-box-background.ts --sample
node --expose-gc --test --test-concurrency=1 tests/tui-box-cache.test.ts tests/tui-box-theme.test.ts tests/tui-async-owner-closeout.test.ts tests/tool-result-presentation-ui.test.ts tests/source-invariants.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-editor-cache-lifecycle.test.ts
```
