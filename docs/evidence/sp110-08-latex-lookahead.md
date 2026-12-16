# SP110-08 · 限制 LaTeX 块预查

Windows、Node 26.13.0，对照 `d1bef79be`。[上游 #12982](https://github.com/earendil-works/pi/pull/12982) 已在 v1.9.1 出现。本项处理块起点预查，行内词法复用另见计划 09。

## 复现和边界

AssistantMessageComponent / Markdown.render → 制表符展开 → lexMarkdown → marked.blockTokens → latexBlock.start。marked 对每个候选段落传入从第二个字符开始的剩余正文。只查找下一空行之前、行首至多三个空格后的 `$$` 或 `\[`，返回含缩进的行起点。保留首字符被跳过的情形。只改段落能否被打断的提示，完整块的 tokenizer 仍能跨空行查找闭合符。

按固定种子 11008 混合段落、公式、缩进、围栏、标题、列表、引用和链接定义，对照两版编译后 lexMarkdown 的 token 和 links。直接将制表符视为空行时，20,000 组未展开输入有 68 组差异。当前 marked 的段落规则只认普通空格，渲染入口先将制表符展开为三个空格。对齐后直接输入 20,000 组和展开后 80,000 组均无差异。单测覆盖空行、制表符、单字符首行、缩进、段内和跨空行数学、未闭合输入。

## 同机对照

重复 99 个 ASCII 字母加两个 LF。对每段第二字符起的后缀调用真实扩展 start，跨度按无命中旧后缀长度及新逻辑到第二个 LF 含该字符计算，单位为 UTF-16 码元，未计同一位置的多次读取。预热五轮，预查取 21 轮中位，完整 lex 取 11 轮中位。下表为旧新新旧首对，单位 ms。

| 段落 | 累计跨度 前 → 后 | 预查 前 → 后 | 完整词法 前 → 后 |
| --- | --- | --- | --- |
| 100 | 509950 → 10000 | 0.116 → 0.008 | 0.303 → 0.190 |
| 200 | 2029900 → 20000 | 0.450 → 0.011 | 0.829 → 0.387 |
| 400 | 8099800 → 40000 | 1.785 → 0.021 | 2.566 → 0.780 |
| 800 | 32359600 → 80000 | 7.084 → 0.037 | 8.712 → 1.538 |

- 800 段反向一对完整词法 1.534 / 8.598 ms。仅对空行分隔场景确认预查跨度线性。无空行时仍可能查到文末。
- 8 组组件与三组 150 帧增长场景哈希一致。300 帧 paragraphs 首帧 0.111 → 0.124 ms、P95 0.432 → 0.361 ms、最大 0.766 → 0.521 ms，CPU 110 → 156 ms。另按旧新新旧复测 P95 0.446 / 0.375 / 0.386 / 0.436 ms，CPU 79 / 94 / 63 / 62 ms，未确认 CPU 收益。GC 各 4 次，峰值堆 39.34 → 39.32 MB，强制 GC 后增量 504 → 507 kB，分配采样 228344 → 222176 B/帧，首位仍是 getTokenSignature。math P95 0.661 → 0.625 ms，增长场景第二组 0.594 → 0.633 ms。
- 用模块函数替代原有回调。扫描只用局部数字和字符串查询，无切片、匹配数组、每段回调、Promise、控制器、包装、缓存、池或整帧复制。原有词法树和恢复 lexer 的 finally 不变。备用屏幕 2,000 帧 10843 → 10960 B/帧，主要为 layoutComponent，销毁后 GC 增量 1.31 → 1.34 MB。队列 20,000 帧约 117 B/帧，flush 后活动及待写字节归零。回放阻塞时活动、待写、重绘意图引用 1、0、1，flush、abort 后对应引用清空。
- 本地类型检查、离线构建及 318 项测试通过，另复跑扩展后的 AST 约束。

## 复跑

```powershell
node --test tests/tui-complex-markdown.test.ts tests/tui-markdown-incremental-wrap.test.ts tests/allocation-cleanup-hot-paths.test.ts tests/tui-frame-queue.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown
node --expose-gc scripts/bench/tui-render-baseline.ts --group markdown --sample
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
