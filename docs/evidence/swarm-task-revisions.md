# Swarm 用户修订与验证依赖

[SV-04](../native-swarm-verification-plan.md#6-实施顺序与阶段出口) 基线 `33d82e006`。Windows x64、Node 26.13.0。候选文件 SHA-256 前缀为 [revisions.ts](../../packages/coding-agent/src/core/swarm/revisions.ts) `b476c3954f0a`、[team.ts](../../packages/coding-agent/src/core/swarm/team.ts) `76caa8037bf8`、[agent-session.ts](../../packages/coding-agent/src/core/agent-session.ts) `d951fbfcaa61`。

## 复现与结果

- 原先协调提示只保留目标和最后一次补充的摘录。新实现把已接收消息与会话条目绑定。十次输入覆盖原文分页、追加、进度、扩展代发、澄清、替换、冲突、撤回和继续，共七条来源。排队的引导与跟进各在实际送达后计一次。撤销排队后，同文扩展消息不能改写限制。
- 来源号在团队中单调递增，索引使用现有协作板记录容量。跨窗口后保留当前根要求，暴露历史不完整状态。撤回窗口最早的未决冲突时，回收与解决合计减一次。随即再次引用已失效编号，状态与协调提示的未决计数均为 1。控制 GC 探针中，已接收和未送达的消息对象均可释放，任务重置后会话读取引用也释放，旧编号无法查询。
- 成员派工检查在接纳前列出环、缺失和前向依赖。验证只能引用已有回执，按请求保存去重的祖先编号集合，随回执淘汰。读到失效来源时，关联检查与直接、间接下游均过期。独立文档检查保留原判定，未知工作区变动后也过期。执行中修订要求，原批次只运行第一项，后两项未运行，通道释放一次。
- 普通文字保留供主控解释。只有原始用户输入且明确指定编号的修订或撤回才替换旧记录。无自动语义判定、权限授予或严格通过。使用本地模型夹具、进程和模拟通道，未向在线模型发送任务，未实跑新的 MXC 命令。

## 性能

常规路径采用基线与 `6135430cc` 的同机对照。其后仅在用户明确解决冲突时校正计数，不进入以下测量路径。真实宿主调度与板面，模拟验证通道。每侧 10,000 次检查、等量重查与释放、20,000 页、10,001 回合、一次连续失效提示。十二个弱引用全部释放。此组测量未指定依赖时的常规路径，依赖传播另做确定性回归。

| 指标 | 基线 | 候选 |
| --- | ---: | ---: |
| CPU / 墙钟 ms | 735 / 428.9 | 687 / 443.6 |
| 采样 B/次 | 31,594 | 31,829 |
| 每 64 次取样的峰值堆 B | 49,928,512 | 50,338,672 |
| GC 后保留堆 B | 21,575,208 | 21,699,032 |
| 峰值 RSS KiB | 165,960 | 164,400 |

采样主要在夹具、UUID、投递序列化和验证通道。每次分配约增加 0.74%，墙钟约增加 3.4%。不据单次 CPU 样本推断提速。来源索引只在接收用户指令时更新。两侧各 100,000 次消息更新和 100,000 次工具更新，内置监听新增 Promise 均为零，末次内容正确。采样分别为 0.760 → 0.641 和 0.443 → 0.481 B/次。

各 20,000 次稳定面板读取均未请求重绘。三组各 5,000 次选中项切换均产出 5,000 帧。基线进程 CPU 为 63、79、78 ms，候选 172、78、141 ms，末组候选墙钟达到 136.9 ms。预热 5,000 帧后再测一次 20,000 次切换，主线程 CPU 250 → 266 ms，墙钟 247.8 → 257.8 ms，采样 6,058 → 6,043 B/帧。渲染循环不读来源与依赖，短测波动仍应保留观察。

## 定向复验

类型检查和离线构建通过。团队及派工 193 项、宿主与交互定向 12 项、热路径 141 项通过。日常修改按路径选取，编译成员测试需先有离线构建。

```sh
node --experimental-strip-types --test --test-name-pattern="rolling user sources|verification dependencies|verification batch isolation|ordered queue" tests/swarm-team.test.ts tests/swarm-admission.test.ts
node --experimental-strip-types --test --test-name-pattern="ten idle prompts|queued Swarm inputs|explain action-specific fields" tests/swarm-preview.test.ts
node --experimental-strip-types --test tests/tui-frame-hot-paths.test.ts
```

按需运行 [验证](../../scripts/bench/swarm-verifications.ts)、[面板](../../scripts/bench/tui-swarm-panel.ts) 或 [会话事件](../../scripts/bench/tui-session-event-allocations.ts) 基准，命令为 `node --expose-gc --experimental-strip-types scripts/bench/<文件名>.ts`。面板长组仅调整相应的预热和切换次数，另采集 `process.threadCpuUsage()`。
