# SP110-14 · 正文和思考里的代码着色

Windows x64，Node 26.13.0，对照 `a0de40710`。在同机使用同一批 120 帧、每帧 5 行的已注册语法输入。对照也先加载完整语法库，使用相同的 C、可见文本和完成帧检查。表中时间为流式帧 P95，单位 ms。每组最后一帧可见行及完成后全部彩色行与全新渲染相符，计时与采样分开。等待期间不再发送语法颜色，ANSI 字节不同。

| 指标 | TS | JS | Python | Rust | Bash | JSON | C | 未知 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 原值 | 0.11 | 4.05 | 1.55 | 2.39 | 1.61 | 5.03 | 2.86 | 0.17 |
| 当前 | 0.11 | 0.12 | 0.12 | 0.11 | 0.11 | 0.11 | 0.12 | 0.16 |

JS 至 C 的同步高亮每组 120→0 次。TS 仍为零，未知语言仍走主题回退 120 次。JS 首帧 2.97→0.13 ms，最大 5.10→0.14 ms，流式 CPU 266→16 ms，堆采样峰值 73.84→36.05 MB，GC 25→0 次，受控 GC 后增量 497→60 kB。采样分配每帧 4,531,979→86,102 B，首位从 `exec` 变为 `push`。TS 首帧 1.54→1.64 ms。5,000 条历史加 80 次 JS 增量，均写 80 帧，活动项渲染 80 次。P95 76.54→0.339 ms，CPU 2,390→15 ms，峰值堆 88→81 MB，minor GC 8→0 次，采样每次 3.54 MB→336 kB。

完成时单独计时。JS 首次文字 7.11→0.79 ms，包含新工作线程和完整语法库的首次彩色结果 7.11→71.75 ms，TS 28.25→76.87 ms。另做 ABBA 对照，每个会话 24 条 JS 消息，每条 20 帧到 400 行，逐条和同步结果比对。两轮新实现均收到 24 次回调，首次颜色 78.7–81.2 ms，后续中位 3.99–4.08 ms（原 3.13–3.14），文字中位 0.32–0.33 ms。进程 RSS 采样峰值 175→176–188 MB，含同步对照。关闭后主线程 GC 堆增量 2.32→2.20 MB，组件、行及着色数组弱引用存活 0/72→0/144。该补充探针仅在本机运行。

InteractiveMode 的消息更新经 AssistantMessageComponent、Markdown、保留视口、备用屏与写队列。流式每帧不新增任务、回调、Promise 或控制器。每个着色实例固定一个回调，完成时按语言和源码去重。每会话一个懒加载线程，最多一个执行中和一个最新等待批次。每批至多 128 块，源码加语言 256 Ki、返回 HTML 4 Mi，单位均为 UTF-16。超限或工作线程失败保留单色，等待被替换的消息可在后续重新布局时收集。主题、语法就绪、内容和挂载变更按代失效。取消清空本地任务源码，线程中已克隆的工作仍可结束。错误及取消不重排着色任务。关闭时终止线程。

生产备用屏 2,000 帧采样 10,888→10,883 B/帧，20,000 次队列写 112→116 B/帧，刷新后活动及待写字节均为零。慢写回放门控引用 1/0/1，刷新和取消后归零。三个 150 帧增长用例输出哈希一致。离线构建、类型检查和 387 项定向测试通过。未测桌面终端和真实提供商。

```sh
npm run build:offline
node --expose-gc --test tests/streaming-code-paint.test.ts tests/tui-render-baseline.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group code
node --expose-gc scripts/bench/tui-render-baseline.ts --group code --sample
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --painted --deliveries 80
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --painted --deliveries 80
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
```
