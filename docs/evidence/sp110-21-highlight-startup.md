# SP110-21 · 首帧后分批准备语法

Windows x64，Node 26.13.0，`c7809e829` 和本项候选，均离线构建。InteractiveMode.init 首帧 renderNow 后由 finishInitializationHighlightLanguages 等待同一个模块级 Promise。原有动态导入会在下一次 setImmediate 前连续加载并注册整套 highlight.js。预读文件后光注册仍约 17 ms。强制最后一个文件 zephir 加载失败，旧版已发布 190 种且 XML 可用，MessageCodePaint 会误判整套已就绪。

[加载器](../../packages/coding-agent/src/utils/highlight-languages.ts)保留 20 种常用语法，先让出一轮，再按约 4 ms 一批准备定义。只从已锁定的 highlight.js 10.7.3 包目录读取固定名称。按原顺序同步发布 191 种，HTMLBars 在 Handlebars 注册后才构造，C 与 C++ 已预载。准备失败仍只有 20 种。测试与独立进程里的原索引对照顺序、别名、自动检测和 rawDefinition 新对象。升级依赖时要复查定义依赖和清单。单个同步文件、系统扫描或 GC 仍可能超过时间目标。

准备仅在主进程和每个代码着色 worker 首次请求完整语法时运行。一次性定义数组最多 191 项，注册后释放。工厂随语法存在，首次交付后清除预制对象引用，后续 rawDefinition 重新创建。每批一次让出事件循环的 Promise。无每帧新回调。若会话先停止，未完成的加载曾通过等待回调持有旧模式和八组并发工具结果。finishInitializationHighlightLanguages 每次初始化建立一次退出通知，用 Promise.race 解除本模式的等待。共享加载继续，代际检查通过才触发 invalidate 和 requestRender。Markdown 与工具预览经主题高亮，MessageCodePaint 在 XML 就绪后使旧代失效，CodePaintQueue 和 worker 沿用原有请求、取消与回收边界。

## 复测

- [独立进程探针](../../scripts/bench/tui-grammar-startup.ts)各 7 轮。注册与高亮摘要 14 次一致。加载期间事件循环检查点 0 → 9。最长间隔首轮 38.68 → 5.19 ms，中位 37.03 → 4.92，范围 36.42–38.68 → 4.52–5.34。总就绪时间中位 37.03 → 36.10 ms。进程 CPU 中位 32 → 47 ms，两组合计范围 30–63 ms，计数较粗。采样堆峰值增量中位 7.20 → 5.86 MB，采样点数量不同。受控 GC 后常驻增量 4.270 → 4.297 MB。中间方案每个文件从 agent 目录查包，总耗时 48–51 ms，改成一次定位后相对加载。
- 六次 [ConPTY 合成请求](sp110-02-cli-responsiveness.md)，普通、暂停读取、暂存写入各一次。首屏后首键回显 45.0/45.4/45.2 → 28.6/27.6/26.2 ms。首屏本身 6185/703/701 → 897/686/681 ms，两个首轮偏慢，加载器在首屏渲染后触发，不能由此归因。SP110-22 另查。空闲输入 P95 16.0–16.3 → 16.0–16.2，流式输入 31.7/31.7/136.7 → 31.6/32.1/138.7，暂存写入时取消 100.8 → 107.9。均取消后完成下一请求 40 次增量并退出。无真实桌面或在线服务结论。
- 八组代码逐组核对帧数、可见内容、样式和完成哈希。首次着色 TS 76.8 → 62.0 ms，JS 60.7 → 59.7，Python 58.2 → 58.0，Rust 58.1 → 57.9。三组增长流各 150 帧末帧一致，P95 0.222/0.523/0.509 → 0.228/0.542/0.509 ms。备用屏 2,000 帧 11,066 → 10,974 B/帧，首位均 layoutComponent，minor/major GC 均 2/1，进程峰值 RSS 109.1 → 109.2 MB，释放后堆增量 1.40 → 1.35 MB，屏幕引用归零。队列 20,000 帧 118 → 119 B/帧。完整回放受阻时一个活动写和一个意图，冲刷和中止后无帧引用。

## 复跑

独立子进程临时目录下执行 `npm run check`、`npm run build:offline`，再运行以下命令和[上一项](sp110-20-render-backoff.md)的帧、队列、回放、增长流与三组 CLI 命令。

```powershell
1..7 | ForEach-Object { node --expose-gc scripts/bench/tui-grammar-startup.ts }
node --expose-gc scripts/bench/tui-render-baseline.ts --group code --smoke
node --expose-gc --test --test-concurrency=1 tests/tui-grammar-startup.test.ts tests/syntax-highlight-multiline.test.ts tests/streaming-code-paint.test.ts tests/tui-async-owner-closeout.test.ts tests/alpha-stream-corpus.test.ts tests/alpha-raw-parallel.test.ts tests/alpha-raw-session.test.ts tests/source-invariants.test.ts
```
