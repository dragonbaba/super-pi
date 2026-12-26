# 成员脚本并发读取

成员脚本曾将全部工具标为串行。现在父端只为允许并发的宿主机原生查询提供读路径，沿用 CodeMode 的调度器与上限。每次调用都有独立的授权、工作区租约和取消作用域。一次 IPC 请求结束后释放关联，普通子代理通道仍串行。

同机 Windows 本地探针使用 `alphaSession` 的 host-write 调查成员，真实 `SwarmWorkspace` 和 8 个不同的小文本文件。在原生 `read.execute` 前分别加 20 ms 定时器和不加延迟，校验每份内容。基线为 #625，候选基于 #626。每组首轮单列，其余 5 轮取中位数，每次都完成 8/8。

| 每次附加延迟 | 峰值并发 | 首轮耗时 ms | 后续耗时 ms 与范围 | 进程 CPU 中位数 ms |
|---|---|---|---|---|
| 20 ms | 1 → 4 | 316 → 137 | 258 (237–264) → 64 (61–78) | 94 → 31 |
| 无 | 1 → 4 | 19 → 13 | 18 (16–23) → 12 (11–18) | 31 → 16 |

两组结束时采样的最高进程 RSS 约 241 → 244 MiB。CPU 采样粒度较粗，首轮含脚本初始化。这里测量父端调用，未测线上模型吞吐。变更在脚本派工与释放阶段，不涉及逐事件、进度或帧处理。

回归要求 4 个查询同时进入，全部前置查询完成后才写入。另一次让首个查询先返回，补位后取消其余 4 个，再验证通道复用。两轮派工测试用本地服务等待同组两个请求都到达才回复。一次用户请求产生两轮并行、4 份结果，主模型脚本只派工、读回和汇总。该测试不预估线上模型的自主分工概率。

离线构建后执行 `node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="Swarm batch overlaps|a read name alone|one user request can delegate|parent task channel" tests/swarm-host.test.ts tests/subagent-parent-channel.test.ts tests/swarm-preview.test.ts`。
