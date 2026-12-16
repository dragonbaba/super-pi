# SP110-15 · 已完成消息跨宽度复用解析和着色

Windows x64，Node 26.13.0，同机对照 `02c6cebe9`。终端改宽触发备用屏重排，RetainedContainer 重测每项，RetainedItem 宽度失配后重新调用助手正文和思考的 Markdown。过去这一过程还会重新解析和高亮。现在仅已完成的前四个 Markdown 段可复用，每段最多一棵树，正规化源码上限 16 Ki UTF-16 单位，递归计数上限 512，着色行按长度加一累计至 64 Ki 单位。保留组件自己生成的无折行代码行，不持有高亮器的数组。每次改宽仍检查转换器，变换后的不同文本、未完成着色、超限和渲染异常均不发布新树。setText、主题或语法失效、工作线程回调及最终释放均会丢弃旧树。列表、引用、表格及外层边距仍按当前宽度计算。流式检查点独立。没有新增逐帧回调、控制器、Promise 和任务包装。

- 300 条含中文、列表、标题、4 行 JS 的历史，100↔120 列 12 次，测量均 3,600 项。视口行、总高和滚动哈希一致。首帧 22.89→4.11 ms，P50 15.99→3.66 ms，P95 22.99→4.11 ms，超过 16 ms 的帧 6→0，CPU 359→79 ms。250 次同宽滚动零高亮，P95 0.0062→0.0067 ms。
- GC 15→4 次，堆采样峰值 60.87→41.14 MB，受控 GC 后本阶段增量 272→227 kB。单独采样每次改宽 24.09→5.17 MB，首位 `exec`→`repeat`。
- 独立 ABBA 探针逐轮比对 300 条完整输出，哈希均 `79467c5e471156c8`，解析和高亮各 3,600→0。首次建立历史 46.67–47.29→47.09–48.53 ms。受控 GC 后历史驻留增量 3.94–3.95→5.00 MB。最终释放及清空后存活引用 0/900→0/1,500，含组件、末帧、树和代码行。另以强制彩色随机对照旧实现 16,000 次，含嵌套、部分围栏、转换、失效及替换，输出一致。两项为本地补充探针。
- 纯 Text 未改动。5,000 条 P50 5.29→6.11 ms，50,000 条 P95 308.70→312.43 ms，仍需 SP110-19。三个 150 帧流式用例哈希相同，P95 0.222/0.535/0.499→0.230/0.541/0.533 ms。备用屏 2,000 帧采样 10,883→11,091 B/帧，20,000 写队列 117→125 B/帧。刷新后活动和待写字节为零，慢写门控引用 1/0/1，刷新和取消后归零。

类型检查、12 包离线构建及 390 项定向测试通过。未测桌面窗口绘制或真实提供商。可复跑的仓库用例如下。

```sh
npm run build:offline
node --expose-gc --test tests/tui-markdown-incremental-wrap.test.ts tests/streaming-code-paint.test.ts tests/tui-render-baseline.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group resize
node --expose-gc scripts/bench/tui-render-baseline.ts --group resize --sample
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
