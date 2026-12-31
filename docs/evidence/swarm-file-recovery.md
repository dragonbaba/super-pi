# Swarm 成员文件操作中断后的分支恢复

用户问过进度后，主控已经答复，两个成员才开始写文件。原有回放清除了派工关联。分别截在两名作者的写入意图、提交、结果和完成记录之后，8 次均无文件提示。长父调用编号在执行端已缩短，回放拼接原编号也会错过记录。另有一个收尾缺口，成员都结束时活跃数为零，显式停止未写入标记。

[会话重建](../../packages/coding-agent/src/modes/interactive/interactive-mode.ts)保留当前分支最近一次可配对的派工，和后续答复分开处理。[恢复核对](../../packages/coding-agent/src/core/swarm/delivery-history.ts)复用[委派编号](../../packages/coding-agent/src/core/files/file-result-protocol.ts)，核对文件操作身份、项目、意图、前一条编号和摘要。缺少结果、部分写入、结果未知或配对异常时提示副作用待查。只有配对结果确认变化且晚于最近一次输入或答复时提示已有变更。提示无原文、文件名或执行权。显式停止已派过工或登记过条件的团队会记录停止，空团队不写入。

## 验证

```powershell
npm run check
npm run build:offline
node --experimental-strip-types --test --test-concurrency=1 tests/swarm-preview.test.ts
node --expose-gc --experimental-strip-types --test tests/tui-transcript-selection-reset.test.ts
node --experimental-strip-types --test --test-concurrency=1 tests/file-result-v3.test.ts tests/file-result-owner-v3.test.ts
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="an implementer pages|native control|matching failed|error details|same-name|aborted assistant|idle team wake|native review coverage|policy approval" tests/swarm-host.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-session-event-allocations.ts
```

类型检查、构建、交互 72、会话重建与选择 7、文件记录 18、相关宿主 11 和热路径 141 项通过。复用已有四成员并发用例，父编号长 132 个字符。会话重建用例补齐跳过构造函数时缺少的运行时，验证一条压缩摘要、无重复尾部和旧提示释放。另用两名成员的实际日志交错回放，覆盖未配对、跨调用拼接、损坏摘要、无关派工和意图后答复。

在 Windows 上用本地回环模型、编译后的成员、持久会话和真实工作区重做四成员用例。候选文件对象为 `delivery-history.ts` 的 `b187436ab` 和 `interactive-mode.ts` 的 `12fce9589`。首个操作经 `SessionManager._persist` 在指定记录前后由主进程对自身发送 `SIGKILL`。每组用新进程以只读权限重开原会话。

| 强制退出点 | 已出现的文件数 | 分支提示 |
| --- | ---: | --- |
| 写入意图已存 | 0 | 副作用待查 |
| 已落盘，提交记录写入前 | 1 | 副作用待查 |
| 提交记录写入后 | 1 | 副作用待查 |
| 单项结果写入后 | 1 | 已有文件变更记录 |
| 本次调用完成记录写入后 | 1 | 已有文件变更记录 |

各组重开时均无活动团队、0 次模型请求，输入 `/swarm 继续` 后各 1 次离线请求，主控收到同一提示，文件内容保持不变。只覆盖最近一次能配对的派工和原生 v3 文件日志。未验证更早派工、任意命令写入、掉电、当前文件是否仍匹配、验收或交付。

## 同机对照

Windows，Node 26.13.0。临时探针用模块加载钩子对照基线 `3096b1fb8`。沿用四成员用例的两次实际写入，文件日志共 12 条。分别用无进度询问、写入后另有答复、先答进度后写入、截断到首次提交的分支，在清空聊天区后调用 `renderSessionEntries`。每组预热 20 次，再重建 400 次。下表取三轮中位数，堆峰值每 20 次采样，分配来自 V8 进程总分配计数的差值。

| 分支 | 两侧提示次数 | 耗时 ms | CPU ms | 每次分配 B | 堆峰值 MiB | GC 后增量 MiB |
| --- | --- | --- | --- | --- | --- | --- |
| 两次变更，待答复 | 400 / 400 | 12.21 / 22.87 | 16 / 47 | 44,110 / 61,851 | 70.91 / 75.31 | 0.25 / 0.27 |
| 写入后已答复 | 0 / 0 | 5.41 / 23.69 | 0 / 94 | 38,790 / 63,548 | 69.96 / 78.66 | 0.11 / 0.11 |
| 进度答复后写入 | 0 / 400 | 3.38 / 24.09 | 0 / 16 | 32,246 / 56,854 | 68.25 / 76.92 | 0 / 0 |
| 缺写入结果 | 0 / 400 | 3.15 / 11.27 | 0 / 31 | 30,326 / 40,733 | 67.59 / 71.29 | 0 / 0.05 |

前两组输出覆盖一致。已答复分支每次重建多约 46 µs，仍须查找没有结果的意图。候选首轮为 24.43 ms，CPU 三轮 94、16、94 ms，基线截断组第二轮 CPU 78 ms，计时粒度和并行回收使短测波动明显。后两组补回遗漏提示，不能直接比较吞吐。

额外开销来自日志摘要校验、解码和未结意图表。只在重建时查询最近一次派工的日志区间，按调用前缀筛选。表容量复用文件回执上限，超过时提示待查，结果配对后删除，退出函数即释放。临时探针重复两份日志 1,000 次并追加一条未结意图，12,001 条记录单次核对耗时 42.25 ms，CPU 32 ms，分配 21,375,552 B。受控 GC 后末条意图的弱引用已释放。该探针重复使用编号，只测核对函数的线性处理开销。

面板稳定 20,000 帧零刷新和替换，5,000 次选择切换耗时 78.33 ms，CPU 79 ms，采样 7,206 B 每帧。消息与工具各 100,000 次更新，内置监听器每次新增 Promise 为零。未改逐帧路径，未测真实终端吞吐。
