# Super Pi 终端渲染与 Pi 1.10.0 调研

2026-12-16，Windows x64，Node 26.13.0。当前 `70b665900` 对照面板迁移前 `71ad1159d`。本机 superpi 指向本仓库。基线通过 git archive 隔离，单独编译 tui 和 coding-agent，使用同一套外部依赖。归档中的基准会读到外层仓库 HEAD，版本按归档来源区分。本次只做调研。

## 观察范围

[流式基准](../../scripts/bench/tui-paced-real-leaf.ts) 挂载真实助手组件、事件分发、保留式历史和备用屏幕。120×40、5,000 条已完成历史，同步接收帧，手动推进调度。每 20 个更新合并一次。四轮交替顺序，每轮普通和思考各 1,000 帧，增长场景各 150 帧。下表是每轮交付耗时 P95 的中位数，含事件处理。每组最终输出哈希匹配，已完成项重绘计数为零。增长场景另与全新渲染比对。

| 场景 | 改版前 ms | 当前 ms |
| --- | ---: | ---: |
| 短文本替换 | 0.054 | 0.054 |
| 思考替换 | 0.043 | 0.043 |
| 中英混排持续追加 | 0.532 | 0.522 |
| 代码块持续追加 | 0.654 | 0.639 |
| 正文后接代码块 | 0.656 | 0.671 |

另用[面板基准](../../scripts/bench/tui-secondary-panels.ts)测当前 10,000 项通用菜单。连续 1,500 次滚动和 1,500 次筛选均产生等量写入和相应状态变化，P95 分别为 0.234 和 0.383 ms，峰值 9.27 和 9.33 ms，选择器均释放。双服务器 MCP 菜单每步写入由 270 增至 342 字节，布局不同，未做等量工作提速推断。

使用 [ConPTY 测试](../../scripts/bench/tui-secondary-conpty.cjs)的隔离离线 CLI、80×24 和 headless xterm。每次输入后等屏幕文字或选中标记更新，再等 15 ms。匹配两版各自的选中符号。两版各两轮，每轮中英文输入 30 次、面板切换 40 次，P95 均约 16–17 ms，子进程正常退出。早期探测当前版出现一次 1,560 ms 输入延迟，基线一轮首键 1,644 ms，后续未稳定重现。不能排除启动阻塞。未测实际桌面绘制、中文输入法组合、用户扩展或在线模型。

## 慢帧复现

以下扩展场景在临时副本中调整输入，时间仅计 renderNow 到同步接收帧，每版每形态一轮。两版帧数和最终渲染哈希匹配。单位为 UTF-16 代码单元。

| 单条回答形态 | 最终长度 | 帧 | 改版前 P95 ms | 当前 P95 ms | 当前超过 16 ms 的帧 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 默认 growing-prose | 283,390 | 775 | 104.02 | 104.76 | 56 |
| 中文加粗和行内代码，每次追加后换行 | 114,090 | 180 | 331.26 | 336.70 | 146 |
| 双列中文表格 | 37,316 | 80 | 24.54 | 24.25 | 27 |
| 中文单段，每五句一次加粗 | 12,070 | 300 | 4.55 | 4.57 | 0 |
| 同上，每五句空行分段 | 12,130 | 300 | 0.53 | 0.54 | 0 |
| 同上，每句一个列表项 | 12,670 | 300 | 2.19 | 2.27 | 0 |

末三项每帧一句。密集格式压力样本每帧 20 行，每行包含加粗中文、行内代码包裹的 assistant 序号及说明。它放大了同一 Markdown 块不断增长的代价。

- [Markdown](../../packages/tui/src/components/markdown.ts) 的纯文本增量路径在 256 × 1024 处退出。默认中英混排第 676–700 帧中位数 0.98 ms，第 726–750 帧 105.27 ms。复杂格式会更早走全文词法解析和 token 签名比较，持续变化的大块需要重新排版。800 帧三种增长负载合并的独立 CPU 采样中，visibleWidth 自耗时占选定调用栈约 27%，graphemeWidth 约 8%，splitIntoTokensWithAnsi 约 7%。列表独立采样中 getTokenSignature 约 12%。采样与计时分开。
- 在相同渲染器中装入 5,000 条带序号的中文 Text，向上逐行滚动 250 次，当前 P95 0.073 ms，已完成项重绘为零。随后宽度在 80 和 120 间交替 10 次，[历史高度索引](../../packages/tui/src/components/retained-item.ts)重新测量 50,000 项，改版前与当前中位数分别为 132.23 和 132.60 ms。当前 1,000 项时为 24.47 ms。缩放与固定宽度滚动应分开评估。

## 上游取舍

[v1.9.1](https://github.com/earendil-works/pi/releases/tag/v1.9.1) 和 [v1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0) 覆盖上次审计后的稳定版本。GitHub 与 npm 的 @earendil-works/pi-coding-agent 均指向 1.10.0。

1. 优先验证 [#12883](https://github.com/earendil-works/pi/pull/12883) 和 [#12990](https://github.com/earendil-works/pi/pull/12990)。以校验过 npm 完整性的 pi-tui 1.10.0 替换临时 Text 副本的文字函数依赖，按本地、上游、上游、本地顺序复测。5,000 条改宽中位数 130.71、84.73、82.07、135.16 ms。每轮均测量 50,000 项，完整帧序列 SHA-256 相同。固定宽度滚动收益不明显。单独用 2,048 个不同输入、预热后五轮取中位，中文测宽 14.00 → 1.14 微秒，80 列换行 23.37 → 9.29 微秒。但混合家庭 emoji、组合音标、旗帜和肤色时换行 25.85 → 58.99 微秒。保留复杂字素回退和本地有界缓存，逐项验证宽度、ANSI、链接、选区与光标。上述替换仅为实验。
2. 本地另需优化增长中 Markdown 的稳定前缀和尾部失效范围，保持引用定义、跨段样式、代码高亮与完整重排一致，保留内存边界。[#12991](https://github.com/earendil-works/pi/pull/12991) 面向普通屏幕，Super Pi 已移除该渲染器。
3. Windows 上调用 loadProjectContextFiles，cwd 为 Demo，agentDir 为 Demo 时同一测试规则出现一次，改为 demo 后出现两次。建议按 [#13027](https://github.com/earendil-works/pi/pull/13027) 修复上下文路径去重。本地文件写队列已处理 Windows 大小写。
4. MCP 模拟一个 200 ms 连接。waitForDiscovery 已就绪服务限定查询约 0.16 ms，无限定查询约 207 ms。可借鉴按命名空间等待和展示连接状态，保持现有工具发现与调用协议。llama.cpp 注入声明 low、medium、xhigh 的模拟模型后只得到 off，[本地映射](../../packages/coding-agent/src/extensions/llama/provider.ts) 固定关闭推理。建议补模板能力发现、休眠及卸载恢复测试。
5. Qwen Token Plan 在 streamSimple 的 onPayload 截止。qwen3.8-max 与 deepseek-v4-pro 的 off 均生成 enable_thinking=false。qwen3.7-max 的 high 缺少 thinking_budget，现有通用字段名为 thinking_token_budget。仅跟进预算字段并验证网关。Astra 双路目录和 HTML 导出多来源用量统计已有实现。模型身份提示可独立评估，需验证模型切换与扩展读取一致性。以上无真实提供商请求。

## 补充核验与优先级

同机同版本。上游固定在 [main 5247176a](https://github.com/earendil-works/pi/tree/5247176afaea721d3de0caa93a088fc489505bc8)，截至 2026-12-16 12:52 UTC。[#12982](https://github.com/earendil-works/pi/pull/12982) 的提交 f42e28a0 已是 v1.9.1 的祖先。v1.10.0 以后的 [TUI 提交](https://github.com/earendil-works/pi/compare/v1.10.0...5247176afaea721d3de0caa93a088fc489505bc8) 需与正式版分开评估。以下测试使用本地 dist 和合成内容，组件时间不含终端绘制，压力样本不代表实际出现频率。

### 中文快速路径取决于标点分布

前文 14.00 → 1.14 微秒的输入是纯汉字。改宽实验的文本包含全角逗号和两个句号，37% 的收益仅适用于该样本。上游 v1.10.0 和本次 main 都不把 U+3000..303F 视为独立字素。一个句号即可触发生成器，但只有复杂字符附近的区段进入 Intl.Segmenter。U+FF0C 的全角逗号仍走快速路径。

| 样本 | 本地测宽 μs | 上游测宽 μs | 本地换行 μs | 上游换行 μs |
| --- | ---: | ---: | ---: | ---: |
| 无标点 | 12.25 | 0.90 | 20.54 | 8.53 |
| 一个句号 | 12.70 | 4.05 | 21.10 | 15.60 |
| 64 字中 7 个句号 | 12.09 | 17.17 | 20.71 | 37.77 |
| 64 字中 10 个句号 | 12.39 | 24.14 | 20.61 | 47.65 |
| 【报告】《调研》。、「你好」重复混排 | 11.61 | 8.29 | 19.33 | 19.85 |

每组 1,024 或 1,536 条输入，中间插入不同序号，80 列，预热后五轮取中位。所有比较的宽度与换行结果匹配。只在末尾加序号会命中本地 Unicode 核心缓存，不能用作冷测宽对照。

建议扩展[现有测宽实现](../../packages/tui/src/utils.ts)。本地已有 ASCII、制表符、终端控制序列与 U+2500..257F 框线快速路径，尚缺块元素和常用中日韩字符。排除 U+302A..302F 后，剩余 58 个标点两两组合 3,364 组均为两个字素。用本地 graphemeWidth 初始化的 64 KiB 只读查表原型，纯中文与单句号分别为 0.16、0.13 微秒。原型遇未知字符整串回退，未验证原位跳过 ANSI 或完整换行收益。仍需覆盖组合符、ZWJ、变体选择符、跨 ANSI 字素、OSC 链接、无效序列和缓存释放。updateTrackerFromText 可先跳过无 ESC 的部分。不要直接引入生成器或把宽度缓存从 512 扩到 4,096。

### 首批性能任务

1. **可见 Thinking 与 Markdown**。[助手组件](../../packages/coding-agent/src/modes/interactive/components/assistant-message.ts) 以流式模式逐帧追加同样的中文，120 列，默认显示思考。前 250 帧共 15,890 单位，正文完整回退 1 次，P95 0.11 ms，首组峰值 11.14 ms。思考块因样式回退 250 次，P95 6.88 ms。增长至 31,890 单位时共回退 500 次，P95 44.27 ms，峰值 89.00 ms。先保持斜体、配色和最终输出一致，再扩展增量路径。整条消息跨过 256 × 1024 的情况需另测。
2. **编辑器与撤销**。[#13054](https://github.com/earendil-works/pi/pull/13054) 的共用布局适合本地。120 列下，展开的 1,000 行、138,779 单位混排文本，每次上键重建 3 次行映射并做 1 次布局。预热后每轮 25 次，按旧、新、新、旧运行，上键含渲染 P50 依次为 152.87、146.33、148.62、153.59 ms。当前两轮输入字符 P50 为 78.11、71.54 ms。较短的 45,779 单位样本上键约 26 ms。正常括号粘贴 1,000 行会折叠成 22 个单位，展开校验等于原文，上键约 0.01 ms。要分测历史恢复、直接 setText 和粘贴。UndoStack 接受 1,100 次快照未淘汰，[#13059](https://github.com/earendil-works/pi/pull/13059) 的 1,000 步只约束次数，仍须验证大文本、粘贴引用和清空后的内存。
3. **语法高亮和改宽**。[MessageCodePaint](../../packages/coding-agent/src/modes/interactive/components/typescript-paint.ts) 只延迟 ts、tsx、typescript。120 帧每次加 5 行至 600 行，TS 同步主题高亮 0 次，P95 0.31 ms。JS、Python、Rust、Bash 各 120 次，P95 分别为 10.72、2.98、5.33、4.19 ms。300 条助手历史各含标题、加粗、列表与 4 行 JS，100↔120 列切换 12 次，中位 45.98 ms，3,600 次高亮，平均每次改宽高亮约 20.14 ms。保持宽度后未增加高亮。优先让解析和着色跨宽度复用，验证主题、语言加载和异步结果过期失效。
4. **减少重复解析**。实际拦截 LaTeX 块起点正则，100、200、400 段无公式文档累计传入约 27、108、432 万个代码单元，截到下一空行的等价搜索范围约 0.50、1.01、2.03 万。建议吸收 #12982，同时验证引用定义改变和跨段语法。JSON 签名只在满足增量条件的非纯文本分支使用，代码块有专门签名。两列表格每个单元格确实执行两次行内渲染。10、100、400 行样本按整表归一的实际 segment 调用为每格 0–2.5 次，缓存会影响次数。
5. **调度和次要开销**。[#13053](https://github.com/earendil-works/pi/pull/13053) 使用最近五帧成本中位数的两倍，限制在 16–100 ms。保留本地键盘即时渲染和写入背压，实测重负载下输入与最后一帧到达时间。退避无法中断已执行的长帧。六个新 Node 进程加载语法从 20 种增至 191 种，1 ms 定时器实际 37.9–42.4 ms 执行，首轮 42.4 ms。没有证据归因 1.6 秒异常或 Windows Defender。

### 适用范围和其他吸收项

- 5,000 项内存分支下，内置 Footer 渲染 P50 0.097 ms，独立 getBranch 为 0.073 ms。仓库配置启用的 [statusline](../../packages/statusline/src/statusline.ts) 会在 TUI 中替换内置 Footer，绘制使用事件更新的 contextUsage。不能把内置开销计入每个会话。283,390 单位单文本事件的快照 P95 0.137 ms。500 次 Box 缓存命中仍采样 500 次背景。[#13061](https://github.com/earendil-works/pi/pull/13061) 需配套主题失效。[#13060](https://github.com/earendil-works/pi/pull/13060) 的 Spacer 和工具自绘可以单测。[#13064](https://github.com/earendil-works/pi/pull/13064) 与 [#13078](https://github.com/earendil-works/pi/pull/13078) 先量实际容器调用及缓存命中和驻留。
- 同一扩展文件名仅大小写不同，公开 discoverAndLoadExtensions 执行工厂两次，DefaultResourceLoader 常规与 noExtensions 加显式路径均仅一次。后两者已有 canonicalizePath。优先修上下文和公开发现入口。另建同目录 `@paper.txt` 与 `paper.txt`，同步和异步读取路径解析器收到前者都选中后者。建议将 [#13028](https://github.com/earendil-works/pi/pull/13028)、[触发器清理](https://github.com/earendil-works/pi/commit/9a8fec8ade29e12c7c2fb6c0ed0e383a33f20596) 和[路径原文优先](https://github.com/earendil-works/pi/commit/74be1a0143b2104a41b6a80ec3cca51bf283f8cd) 联合验证，核对 CLI 附件、读写、权限预览和实际路径一致。另评估[终端链接](https://github.com/earendil-works/pi/commit/119d5c9e15f699bd17629f4d6e9dd666fffbd7b5)。
- [#13085](https://github.com/earendil-works/pi/pull/13085) 与 [#13088](https://github.com/earendil-works/pi/pull/13088) 应合并评估。模拟切换会话后旧目录刷新返回 aborted，刷新回调会在新会话提示超时。未验证真实退出时刷新丢失。包检查仅设 GIT_TERMINAL_PROMPT，建议验证 [#13081](https://github.com/earendil-works/pi/pull/13081) 的无人值守行为。按 [#13102](https://github.com/earendil-works/pi/pull/13102) 对比 pwsh 子进程，首轮默认 161.3 ms、关闭遥测 160.1 ms，随后交替各 12 次中位数 156.4、156.7 ms。未测完整工具和 MXC，不能承诺节省 23 ms。
- Mermaid 已有关键字短路，Windows Bash 发现不用 where，CacheOverlapCursor 不生成切模型归因。保留这些本地行为。另发现 [CodeMode 错误引导](https://github.com/earendil-works/pi/commit/c97567e53d3e830e6ac56f58bf06f77370065674) 和 [models.json 非聊天模型支持](https://github.com/earendil-works/pi/pull/13224)，列为独立候选。上游新增能力需先验证本地入口。

## 基本复跑

在对应版本完成离线构建后，使用独立任务临时目录，按顺序运行。下列原始基准可复现默认流式负载、长文本拐点和菜单滚动。自定义样本、逐帧耗时分组和 ConPTY 延迟需要按上文调整探针。

```powershell
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --deliveries 1000
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 775
node --expose-gc scripts/bench/tui-secondary-panels.ts --timing-only --menu --scroll --runs 1500
```
