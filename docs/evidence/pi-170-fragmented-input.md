# 流式分隔符扫描

基线 `947c5345a` 在每个分块到达时重新搜索整个未完成的行或粘贴。Codex SSE 和 RPC JSONL 现在只搜索新解码的文本。终端粘贴最多携带结束标记长度减一的尾部。普通 SSE 行直接使用块内偏移。没有引入数据量上限或命令预检。上游对照见 [Pi 的分块扫描修复](https://github.com/earendil-works/pi/commit/da7e26cc)。

同机 Windows / Node 26.13.0，1 KiB 分块，128 KiB 完整输出，每条路径预热 4 次、测量 16 次。Codex 的文本出现在三个 SSE 事件中。扫描量按实际调用 `indexOf` 的 UTF-16 区间计数；计时及分配采样时恢复原生方法。采样包含解码、消费和验证完整结果的开销。

| 路径 | 分隔符扫描字符 | 采样分配 B/次 | 观察堆峰值 MB | GC 后堆 MB | p50 / p95 毫秒，前 → 后 |
| --- | ---: | ---: | ---: | ---: | --- |
| Codex SSE | 25,663,316 → 393,812 | 26,987,124 → 1,700,984 | 37.30 → 30.87 | 16.51 → 16.02 | 3.56 / 4.27 → 1.27 / 1.58 |
| RPC JSONL | 8,585,218 → 131,074 | 8,601,417 → 145,993 | 34.27 → 18.55 | 16.24 → 15.98 | 0.85 / 0.95 → 0.03 / 0.08 |
| 终端粘贴 | 8,585,222 → 131,718 | 8,593,824 → 286,877 | 50.74 → 20.59 | 16.26 → 16.02 | 0.94 / 2.66 → 0.07 / 0.12 |

三条基线路径最大的采样分配点均是累积字符串的 `indexOf`。修改后主要分配在 SSE 解码与成行、JSONL 行尾检查以及粘贴分块搜索和输出核对。16 轮进程 CPU 合计分别为 63 → 32、0 → 0、16 → 0 毫秒；Windows 的计数粒度限制了短操作的比较。前后各四次受控 GC 后，跟踪的响应、RPC 流和终端输入对象存活数均为零。

Codex 普通响应和远端压缩共用解析器，终止、协议错误和中止都会释放 reader。RPC 客户端和服务端共用读行器，回调前释放完整记录，detach 时释放残留。终端先清空粘贴状态再派发完整内容，clear 和 destroy 也清空尾部。三条路径均未新增逐分块回调、Promise、包装对象或全文副本用于计量。

复测分配和扫描量用 `node --import tsx --expose-gc scripts/bench/fragmented-input.mjs`。63 项定向回归覆盖分块、UTF-8、EOF、异常、取消、粘贴标记的所有切点和源码分配约束。运行 `node --import tsx --test tests/fragmented-input.test.ts tests/provider-contract/codex-sse-framing.contract.test.ts tests/tui-frame-hot-paths.test.ts tests/rpc-client-dispatch.test.ts tests/allocation-cleanup-hot-paths.test.ts`。
