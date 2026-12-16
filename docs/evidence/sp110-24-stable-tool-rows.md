# SP110-24 · Spacer 和自绘工具行

Windows x64，Node 26.13.0，对照 `e916eba7a`。适配 [#13060](https://github.com/earendil-works/pi/pull/13060)。[本地 Container](../../packages/tui/src/tui.ts) 每次生成新的调用方数组，已折叠普通嵌套容器，直接比较数组身份无法命中。保留这一行为和已有 TypeScript 签名。调用方按 Component 约定只读使用 [Spacer](../../packages/tui/README.md#spacer) 与工具行。

## 生产路径和边界

Agent 进度 → AgentSession → InteractiveMode 更新、版本失效 → RetainedItem → ToolExecutionComponent → 当前子组件 → 布局与可见行 → 差分、光标及终端写队列。普通容器和视口只取行，布局同帧借用，历史完成项已有独立缓存。自绘每次按顺序调用当前子组件，允许原地修改或返回等值数组。仅同宽尝试匹配，变更或缩短时最多复制一次匹配前缀，命中不分配连接数组。用循环拼接，避免把大数组展开为函数实参。

- 每个 Spacer 最多留一个 1,024 行以内的数组。每个自绘工具最多留一份非空、无图片的输出，上限 1,024 行和 65,536 个 UTF-16 单位。超限完整渲染。变更、失效、隐藏、未派发、子渲染异常和缓存释放均丢弃旧引用。图片树每次独立绘制。
- 三项新断言组在旧版失败，图片行为原本正确。覆盖行数、嵌套、可变行、宽度、进度、异常重试、16 万行与缓存释放。另用种子 19474514 同机对照 50,000 次操作，含随机改行、错误、更新与清空，当前输出和上帧内容一致。AST 计入两个互斥前缀复制点及 Spacer 构造，数组生成点 40 → 42，调用展开 3 → 0。无新增逐帧闭包、Promise、控制器、包装对象、整帧字符串、复制或对象池。

## 对照

[驱动](../../scripts/bench/tui-stable-tool-rows.ts)使用真实 edit 与 ask_user 各 100 个和 200 个 Spacer。父版、候选、候选、父版依次各跑计时和分配，父版用模块钩子加载原工具和原构建的 Spacer。预热 25 帧，初末输出哈希及总行数匹配。每轮保留组件，释放后受控 GC，400 个输出弱引用全部消失。

- 同宽 500 帧 30 万行，替换 200,000 → 0。首帧 0.032–0.040 → 0.032–0.036 ms，P50 0.014–0.015 → 0.008，P95 0.039 → 0.012。CPU 61–63 → 0–47 ms，短跑计数精度有限。每帧采样 110–112 kB → 506–687 B，首位 paint → memoryUsage。计时轮 GC 3 → 0，堆峰值 42.4 → 25.9 MB，受控 GC 后增量 +52–53 → −4 kB。
- 80/81 列交替 80 帧 48,000 行，替换 32,000 → 15,800。每帧采样 372–387 → 314–317 kB，首位均 render。堆峰值 42.2 → 42.1 MB，GC 2 → 1，受控 GC 后增量 −33 → −27 至 −22 kB。改宽也比较旧行的原型 P95 约 0.18 ms，跳过后仍有代价，父版 0.135–0.137 → 候选 0.155–0.158 ms。各三次 1,000 帧，P50 0.087–0.089 → 0.082–0.087，P95 0.111–0.124 → 0.130–0.133，CPU 94–110 → 94–110 ms。此压力测试同时绘制全部工具，实际虚拟化历史只重绘所需项。
- 备用屏 2,000 帧 P95 0.0459 → 0.0443 ms，11,041 → 11,008 B/帧，首位均 layoutComponent，峰值 RSS 109.0 → 109.8 MB。队列 20,000 帧 117 → 123 B/帧。阻塞回放一写一意图，冲刷和中止后帧引用归零。三组增长流各 150 帧 P95 0.286/0.515/0.520 → 0.251/0.530/0.521 ms。通用、内置、自定义、图片各 2,000 次进度交付，采样 941/992/1318/1842 → 974/963/1190/1579 B/次，各写一帧，待处理调度项为零。增长流和进度各组末帧哈希一致。

## 复跑

`npm run check`、`npm run build:offline` 和 639 项测试通过。另见[备用屏、队列和增长流命令](sp110-20-render-backoff.md)。

```powershell
node --expose-gc scripts/bench/tui-stable-tool-rows.ts
node --expose-gc scripts/bench/tui-stable-tool-rows.ts --sample
node --expose-gc scripts/bench/tui-stable-tool-rows.ts --long
node --expose-gc scripts/bench/tui-tool-leaf-allocations.ts --updates 2000 --warmup 200 --history-items 5000
node --expose-gc --test --test-concurrency=1 tests/tui-stable-tool-rows.test.ts tests/tui-terminal-state.test.ts tests/tui-tool-image-lifecycle.test.ts tests/tui-tool-leaf-closeout.test.ts tests/tool-result-presentation-ui.test.ts tests/source-invariants.test.ts tests/tui-frame-hot-paths.test.ts
```
