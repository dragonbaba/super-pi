# 流式代码块与活动行

本文记录 SP110-14 前的历史数据。当前 `--painted` 测流式 JS 单色行，最终颜色和冷启动另见 [SP110-14](sp110-14-code-paint.md)。

`AssistantMessageComponent.updateContent` 到 `Markdown.render` 仍完整解析代码，调用当前高亮器。原实现要求消息只有一个代码 token，加一句前言就没有任何代码行复用。现在仅保留最后一个顶层代码块的行检查点，允许正文、列表、其他代码块和后文。嵌套在列表或引用内的代码仍走完整渲染。令牌位置与宽度相同且无背景回调时，逐行验证已着色内容，复用首个不同或换行行之前的排版。保留现有 renderToken 自有数组的单行前缀，不持有高亮器数组。沿用每个组件 256 Ki 源码单元、8192 个令牌、4 Mi 渲染单元上限，替换检查点、切换普通文本、失效和释放时清除。仅新增一个索引，没有新增逐帧回调、Promise、AbortController、包装对象、数组构造或整帧复制，不引入对象池。

`RetainedItem` 仍比较可变数组，仅回写变化区间。超过 4096 行或 512 Ki 单元就清空快照。`RetainedContainer` 在视口裁剪时直接找活动图片，完成项沿用图片索引。终端帧队列及中止、失败、背压和关闭语义保持原样。

## 混排对照

基线 `25b7b93f5`。Windows、Node 26.13.0、5,000 条历史、同步终端替身。前言为 Here is the implementation 加空行。流式 TypeScript 使用产品的延迟着色路径，JavaScript 走主题高亮器。三轮 400 次交付取各轮 p95 的中位数，另用 200 次交付采样分配。

| 每次交付 | 基线 | 修改后 |
| --- | ---: | ---: |
| 正文加 TypeScript，p95 ms | 5.383 | 1.745 |
| 纯 TypeScript，p95 ms | 1.727 | 1.714 |
| 普通正文，p95 ms | 0.790 | 1.071 |
| 正文加 JavaScript，单轮 80 次，p95 ms | 78.691 | 76.340 |
| 正文加 TypeScript，采样 B | 1,352,640 | 713,431 |

普通正文首组变慢，交替重跑三对同源加载的版本，正文中位 p95 为 0.757 → 0.773 ms，纯代码 1.714 → 1.708 ms，混排 5.389 → 1.743 ms。没有证据说明普通正文或语法引擎加速。混排采样中 render 为 103.01 → 42.86 MB，renderToken 为 36.60 → 37.50 MB。每次交付均写帧，输出哈希同组一致，完成项重绘和待调度任务均为零。5 轮缩放峰值堆为 73.75 → 74.20 MB，GC 后为 22.67 → 22.68 MB，释放 5,000 个子项，预备行和 Kitty 行引用均归零。队列 2,000 帧全部写出，采样 230 → 222 B/帧，flush 后活动与等待帧均为零。

## 本地对照

以下是 #439 的历史记录，代码组只有单个裸代码块。

Windows，Node 26.13.0，基线 `a3a4a92e3`。5,000 条历史，20 次更新合并成一次交付。同步终端替身与固定行高亮器的离线对照不含真实终端和语法引擎耗时。

| 指标 | 基线 | 本次 |
| --- | ---: | ---: |
| 代码 200 / 400 次交付总耗时 P95，ms/次 | 3.461 / 6.804 | 0.815 / 1.664 |
| 代码 400 次渲染到同步写入 P95，ms/次 | 6.689 | 1.595 |
| 普通文本 400 次交付总耗时 P95，ms/次 | 0.788 | 0.774 |
| 代码 200 次采样分配 B/次 | 1,295,879 | 701,721 |
| 普通文本 200 次采样分配 B/次 | 477,464 | 478,089 |
| 5 轮生命周期 resize 堆峰值 / 末次 GC 后堆 B | 75,469,912 / 22,677,976 | 73,870,096 / 22,666,160 |

代码采样中 render 从 92.56 MB 降到 41.51 MB，captureActiveLineChanges 原占 54.47 MB，本次未列入前六。renderToken 仍约 37 MB。两种负载每次交付均写帧，最终哈希与哨兵一致，400 次交付合并 7,600 次更新，完成项重绘、内置监听器 Promise、待调度任务为零。新增逐帧对照覆盖重着色、中文、可变数组、缩短、改宽和失效。5,000 个子项均释放，预备行与 Kitty 行引用归零。2,000 个 64 KiB 预制帧队列采样从 218 到 220 B/帧，全部写出，flush 后活动与等待帧和字节均为零，队列四类构造及整帧复制均为零。

```powershell
npm run build:offline
node --test tests/tui-markdown-incremental-wrap.test.ts tests/tui-retained-transcript.test.ts tests/tui-retained-source-invariants.test.ts tests/tui-retained-lifecycle-benchmark.test.ts tests/tui-viewport.test.ts tests/tui-viewport-tail.test.ts tests/tui-viewport-boundaries.test.ts tests/tui-retained-tool-progress.test.ts tests/tui-retained-golden.test.ts tests/tui-real-hot-paths.test.ts tests/tui-hot-paths.test.ts tests/tui-frame-queue.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-complex-markdown.test.ts tests/tui-image-formats.test.ts
foreach ($n in 200,400) {
    node --expose-gc scripts/bench/tui-paced-real-leaf.ts --growing --timing-only --deliveries $n
}
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --growing --deliveries 200
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --painted --timing-only --deliveries 80
node --expose-gc scripts/bench/tui-retained-lifecycle.ts --items 5000 --cycles 5 --runs 1 --warmup 1
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts --frames 2000 --warmup 200
```
