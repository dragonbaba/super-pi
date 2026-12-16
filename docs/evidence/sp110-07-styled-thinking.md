# SP110-07 · 复用带样式的思考段落

Windows、Node 26.13.0，对照 `7299562be`。流式消息经 InteractiveMode → AssistantMessageComponent.updateContent 合并连续 Thinking，trim 后交给同一槽位的 Markdown。默认颜色和斜体使纯段落每次命中 styled-content 回退。单段中文增长 500 次，31,890 个输入码元，末尾空格移除后 31,889 个码元，旧版全部重新解析。

## 改动与反例

内置 Thinking 在使用内置斜体函数时声明 stableAnsi。仅对固定 ANSI 包裹的单段启用，由 Markdown 验证样式前后缀并沿用标题的换行样式续接。末行从后缀定位原文，避免把颜色参数中的数字当作正文。每次追加重新验证样式和变更区，改宽、替换、语法转换、样式变化、非固定主题或背景走完整排版。没有改变普通正文、折叠、正文切换和完成态的展示要求。

- 4 列时从 `中文 ab` 增长为 `中文 abcde`，旧的末行检查会漏掉长词前的纯样式行。此时连同前一空格重排。组合声调符和全角空格也能改变断行或行尾修剪，带样式的非独立单元及 U+3000 保留完整回退。
- 真实消息隐藏、恢复、转正文和完成态逐帧对照新组件。单独覆盖固定颜色与斜体、改色、窄列、数字、主题失效、语法和替换。临时固定种子 11317，用 2–39 列、每段 24 次追加，对照全新 Markdown。混合输入 18,000 次、普通中英日混排等 96,000 次、含全角空格和框线 144,000 次均一致。
- 复用 Markdown 原有检查点，每组件最多 262,144 源码元、4,096 尾部码元和 4 Mi 渲染字符。保留当前输出行数组，仍逐行复制稳定行引用，尾部按原包装和补齐流程重建。样式函数为模块函数，新增布尔状态，无新增每帧回调、Promise、控制器、数组、包装对象、池或全帧复制。invalidate 和释放路径清除行、源码和样式检查点，隐藏及完成时清空对应槽位。主题和转换器替换沿用现有失效机制。

## 同机验证

- 给 dist 中实际 Thinking 槽位挂接现有计数器，500 次的完整帧序列哈希在默认与强制彩色环境中分别与原版一致。全量 500 → 1 次，增量 0 → 499 次，解析计量 7,965,495 → 31,889 码元，重排 7,965,495 → 47,268，复用 130,771 行次，尾部重建 1,023 行次。末帧缓存 526 行。
- 250 帧 Thinking P95 1.62 → 0.058 ms。500 帧首帧 0.148 → 0.303 ms，P50 1.70 → 0.049 ms，P95 3.19 → 0.070 ms，最慢 5.19 → 0.385 ms。总 CPU 860 → 15 ms，GC 38 → 4 次，观测堆峰值 72.93 → 30.28 MB，强制 GC 后增量 521 → 264 kB。单独采样 1,765,596 → 72,137 B/帧，最大分配点从 splitIntoTokensWithAnsi 转为 trim。
- 强制彩色，在相同构建上只关闭或打开内置 stableAnsi 声明，关开开关 P95 分别 3.20 / 0.069 / 0.073 / 3.32 ms，CPU 859 / 47 / 62 / 890 ms。Windows 进程 CPU 计数粒度较粗。8 组 Markdown 哈希一致，含加粗的长单段 P95 1.218 → 1.268 ms。三种 150 帧增长场景均完整交付且哈希一致，P95 分别 0.291 → 0.267、0.636 → 0.598、0.620 → 0.616 ms。组件收益不能直接换算成终端输入延迟。
- 生产备用屏幕 2,000 帧 10883 → 10930 B/帧，主要为 renderComponentsViewport，销毁后 GC 增量 1.32 → 1.33 MB。独立队列 20,000 帧 118 → 121 B/帧，活动和待写字节归零。全量回放阻塞时活动、待写和意图引用各 1、0、1，flush 和 abort 后相关引用清空。类型检查、12 包离线构建及 301 项本地测试通过，含 AST、失败和销毁。

## 复跑

```powershell
node --test tests/tui-markdown-incremental-wrap.test.ts tests/tui-real-hot-paths.test.ts tests/tui-retained-golden.test.ts tests/tui-frame-queue.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown --sample
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
