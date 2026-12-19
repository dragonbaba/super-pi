# 后台任务显示与性能验证

下文的三项性能发现记录的是当时的基线。后续处理和对照数据见[压缩历史、工具渲染和搜索的性能复测](history-render-search-performance.md)。

在 Windows x64、Node 26.13.0 上对比 `f5da723ef` 与该版本上的本地修复。近期 PR 检查覆盖东京时间 2026-12-19 至 20 日合入的 #549–559。使用同机离线样例、本机子进程和只读历史回放。没有重放原命令、修改原会话或请求线上模型。

## 复现和修复

- 在 120 列下，原会话的 4 条子代理报告和 11 条 Shell 报告占 341 行，51 次任务查询占 636 行。修复后这两组各 0 行，另有 14 次纯启动回执也为 0 行。提取这些调用及对应结果，用启用子代理扩展的交互会话重建，工具卡片、待处理项和挂接的结果展示均为 0。展开时仅增加通用的展开提示及空行。原有助手文字保持原样。
- 后台终态仅送达模型。执行中的报告在当前工具批次结束后一起进入下一次请求，保留用户的排队模式和指令顺序。空闲会话仍可唤醒。状态栏用计数汇总，下一批或切换分支时清零。`/tasks` 可查详情。旧记录的 `display:true` 也适用。调用错误、混合批次中的前台工作和显式自定义渲染器保留。
- 原会话首个脚本只列工具。新提示要求从实际操作开始，按需在同一脚本中检查具体工具。混合批次中 Shell 和两次小文件读取均已成功，脚本访问缺失的 `details.shellExecution` 才抛出运行时异常。脚本桥为缺省字段提供独立空对象，原始结果不变。真实工作线程复现相同调用结构并验证各结果互相隔离。
- 仅隐藏卡片时，1,000 次子代理启动仍留下 1,000 个工具组件，受控 GC 后堆增量 3,245,488 B。终态移除组件并跳过展示注册后，同样负载为 0 个和 508,912 B。常见末尾删除直接扣减高度，非末尾删除仍会重建高度块。常规新工具挂载不再扫描全部子项。

## 渲染、分配和释放

下表为同一负载的单次采样，左侧为基线，右侧为最终候选。P95 单位为毫秒，分配为每帧或每次更新的采样字节。事件测试使用接收端桩，工具组件与完整渲染另测。小幅波动不能证明整体提速。

| 负载 | P95 | 分配 B | 结构与生命周期 |
| --- | --- | --- | --- |
| 64 KiB 队列，5,000 帧 | 0.0014 → 0.0014 | 218 → 209 | 写完 5,000 帧，活动和等待字节均 0，GC 后堆增量 166,152 → 165,288 B |
| 5,000 项稳定视口，2,000 帧 | 0.0474 → 0.0422 | 10,986 → 11,017 | 每帧 1 个 183 B 字符串，整屏数组复制 0。主要分配在 layoutComponent 和 renderComponentsViewport，采样下销毁后堆增量 1,287,328 → 1,297,096 B |
| 通用、内置、自定义、图片各 3,000 次 | 0.0027/0.0020/0.0022/0.0033 → 0.0028/0.0021/0.0024/0.0036 | 1,004/947/1,346/1,645 → 1,044/1,004/1,269/1,543 | 四组最终内容正确，内置 Promise 和调度残留均 0。短样本耗时均略升 |
| 消息、工具事件各 5,000 次 | 0.000227/0.000220 → 0.000215/0.000232 | 5.63/0.62 → 4.04/1.06 | 内置监听器每次更新 0 个 Promise。候选扩大至各 100,000 次时 P95 为 0.000019/0.000149 |

- 混合选区和浮层，120×40、5,000 项、5,000 帧。每帧访问 32 项，重绘完成项、回退全历史均为 0。每帧生成 1 个 197 B 字符串，队列峰值 1。采样 P95 0.0981 ms、31,378 B/帧，主要来自 highlightTerminalColumns、sliceColumns 和布局。进程 RSS 峰值 152,039,424 B。采样器仍持有分析结果时销毁后堆增量 8,384,528 B。关闭采样后 P95 0.0428 ms，销毁后增量 31,216 B，8 个周期受测残留引用均为 0。
- 独立的 5,000 项历史缩放测试中，堆峰值 66,167,016 B，受控 GC 前后基准为 23,383,560 和 23,423,488 B。释放后缓存行、视口记录和高度块均为 0。子代理进度测试没有快照或整条消息序列化，344 个任务及结果引用和 768 个前台引用均已释放。
- 固定宽度预热后，在 5,000 项上执行查询、启动、启动、查询四组各 1,000 次，每次通过 `alphaSession` 发送报告和工具开始、结束事件，再调用 `renderViewportTail(120,40)`。每次最多访问 40 项，历史重测 0，四组 P95 为 0.0108/0.0181/0.0070/0.0034 ms。抽查 200 个弱引用，回收后存活 0，采样堆峰值 63,168,768 B。跨渲染器初始化或宽度变化仍可能整批重测。
- **已有分配开销**。内置和自定义工具的 `ToolExecutionComponent.updateDisplay` 每次向渲染器传递两个包装对象。基线与候选各 3,000 次均计 6,000 个，候选各 20,000 次均计 40,000 个。此计数未包含渲染上下文。扩展可能保留参数，本次未复用可变对象。

## 近期 PR 检查

| 范围 | 检查结果 |
| --- | --- |
| #549 子代理 | 路径检查发生于父侧工具调用。1,000 次委派约 1,093 B/次，释放后作用域 0，抽查 16 个任务引用均已释放。 |
| #550–551 路径与忽略规则 | 原生搜索 524,312 B 文件，6 条 JSON 记录保留 3 行共 74 B，整文件读取和拆行均 0。自定义读取后端仍可能整文件拆行。 |
| #552–554 进程和管道 | Windows 本机 18 次搜索，首次普通搜索 87.54 ms，后续普通、短文件和密集匹配中位 7.14/6.26/6.26 ms。未确认清理、Job 和进程句柄均 0。故障样例管道已销毁，取消监听器 0，8 个目标弱引用均已释放。持续大量 stderr 仍会累积字符串。 |
| #555、#558 回放与续传 | 序列化和前缀校验随输入量增加。32 次离线请求中保留推理签名时为 74,821 B/请求，采样 382,615 B/请求，P95 1.077 ms，4 次 GC 后受测持有者 0。关闭回放的 5,401 B 请求缺少签名，不能作为等价性能基线。 |
| #556、#558 用量与重复压缩 | 普通、检查点、待确认三组各 1,000 帧，分支复制 0，每帧查找 0/1/2 次，P95 0.0122/0.0083/0.0111 ms。2,048 次请求预算查询中历史序列化 0，约 10,862 B/次，主要在 filter、query、map，峰值堆 70,519,304 B，释放后 48,098,424 B。 |
| #557 摘要 | 独立请求只在压缩时构建。覆盖路由隔离、取消、重复压缩和拒绝过期提交。没有测量线上摘要延迟。 |
| #559 上下文过滤 | 选中 Responses 压缩历史时，`selectResponsesSuffix` 调用 `getBranch()` 重建祖先数组。向内存会话分别写入 500/5,000/20,000 条旧消息，再提交保留尾为空的检查点，追加一条新消息。预热 100 次，各测 500 次，逐次核对后缀。每次访问 502/5,002/20,002 项，P95 0.0116/0.0820/0.3864 ms。最大组采样堆较起点高 24,556,968 B，GC 后高 17,400 B。该成本发生在请求边界，未改动历史校验。 |

## 复测

将子进程的 `TMP`、`TEMP`、`TMPDIR` 指向本次独立的 `.task-tmp` 子目录。先运行 `npm run check` 和 `npm run build:offline`，再运行测试。最终构建 12/12 个包。53 个相关测试文件共 1,079 项，1,060 项通过、19 项跳过、0 失败。另用 `--expose-gc` 补跑其中两项，均通过。未覆盖其他平台、本机不支持的管道场景和需显式启用的真实媒体、MXC 用例。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=3 tests/codemode-tree.test.ts tests/codemode-session.test.ts tests/background-shell-tasks.test.ts tests/custom-message-ordering.test.ts tests/subagent-management.test.ts tests/subagent-parent-channel.test.ts tests/agent-settled-aborted.test.ts tests/tui-retained-transcript.test.ts tests/tui-viewport-boundaries.test.ts tests/tui-retained-source-invariants.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-real-hot-paths.test.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --frames 5000 --warmup 500 --lifecycle-cycles 5 --alt-control mixed
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --frames 5000 --warmup 500 --lifecycle-cycles 8 --alt-control mixed --timing-only
node --expose-gc --experimental-strip-types scripts/bench/tui-retained-lifecycle.ts --items 5000 --cycles 3 --warmup 1 --runs 2
node --expose-gc --experimental-strip-types scripts/bench/tui-tool-leaf-allocations.ts --updates 20000 --warmup 5000
node --expose-gc --experimental-strip-types scripts/bench/tui-session-event-allocations.ts --updates 100000 --warmup 10000
node --expose-gc --experimental-strip-types scripts/bench/tui-context-usage.ts --sample
```
