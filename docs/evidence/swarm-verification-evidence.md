# Swarm 验证身份与执行事实

[长期验证计划 R4](../native-swarm-verification-plan.md#31-本次离线复现)。Windows x64、Node 26.13.0。基线 `3e2b381e6`。候选文件 SHA-256 前缀为 [board.ts](../../packages/coding-agent/src/core/swarm/board.ts) `eea0f5f26028`、[team.ts](../../packages/coding-agent/src/core/swarm/team.ts) `6a053017be88` 和 [verification-evidence.ts](../../packages/coding-agent/src/core/swarm/verification-evidence.ts) `1087cfe7cfa9`。

## 行为

- 原来先后运行 A、B 两批可能写入的命令，即使申报文件前后摘要相同，代次仍从 0 到 1 再到 2。重查 A 时，当前状态和诊断遮住原判定。现在 `read(requestId)` 保留回填判定、诊断及逐条事实，同时解释当前适用性。相同声明输入可关联，检查方法变更有独立版本。共享工作区仍不能证明全程稳定。
- 离线团队夹具中，分批的 A、B 对应两个执行 ID。A 当前过期，原判定仍为 `unverified`。只读跟进不推进代次，合批只推进一次。三项中第二项退出 3 时第三项未运行。新任务不接收旧申请，执行中切换任务保留第一项、停止余项，释放一次通道。
- 真实宿主、模拟模型和成员的回归中，三次命令写入三行，提示一次。重查 B、读取 A 均未追加写入。Node 与 Bun AOT 成员分别通过回环服务的回执轮换。Windows MXC 单独通过真实沙箱 PowerShell 命令与回执检查。未调用在线模型。
- 旧容量复现中的退回循环与已有退回、回执占满及编译成员轮换用例重叠。保留退回后不执行和未运行标记，日常验证只越过回执窗口两次。万次压力仅由独立基准承担。

## 成本

[验证基准](../../scripts/bench/swarm-verifications.ts)经过真实团队、两端收件确认和交接，模拟成员与执行通道。每份回执都重查一次，万次组核对 10,000 次执行和释放、20,000 页、10,001 个回合。三次独立进程中位数，CPU 含分配采样。峰值堆每 64 项取样，保留堆在四轮 GC 后读取。

| 路径 | CPU ms | 墙钟 ms | 采样 B/次 | 峰值堆 B | 保留堆 B | 峰值 RSS KiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 32 队各 64 份，基线 | 172 | 87.2 | 32,760 | 35,217,760 | 21,584,536 | 118,508 |
| 同前缀，候选 | 109 | 82.4 | 33,019 | 35,515,040 | 21,615,992 | 118,868 |
| 单队一万份，基线 | 626 | 437.2 | 31,322 | 50,682,168 | 21,509,824 | 162,328 |
| 同输入，候选 | 594 | 447.2 | 31,715 | 50,234,952 | 21,565,768 | 162,952 |
| 每份另查证据 | 656 | 475.5 | 32,639 | 49,407,624 | 21,583,008 | 165,548 |
| 一万组不同输入 | 719 | 429.6 | 31,718 | 50,844,712 | 21,548,984 | 164,160 |

同输入每队一次提示，不同输入零次。回执索引随回收及团队销毁清理。每 2,500 次检查首份结果与申请弱引用，回收后均不可达。结束后短组 105 个、长组各 12 个弱引用全部释放。旧分配热点含 `Board.read`，现在只在 `prepareDelivery` 序列化一次，按同一字符串计字节和组页。确认收件或成员结束即释放队列记录。身份与事实增加了消息长度，万次组较基线多约 393 B/次和 10 ms 墙钟。CPU 三次分别为基线 626、718、579 ms，候选 594、782、593 ms。显式查询另算条件版本，常规收件、重放和渲染均不计算。不能据此认定提速。

## 渲染

稳定面板 20,000 次和底栏 100,000 次均无渲染请求。各 5,000 次成员切换与状态变化均完成 5,000 次更新。复用序列化前后，面板采样 7,281 → 7,242 B/帧，CPU 78 → 78 ms，底栏 4,371 → 4,393 B/次，CPU 32 → 31 ms。每次万条发帖与确认，中间重绘为零。与基线交替运行三对万条发帖，CPU 中位 125 → 156 ms，墙钟 116.8 → 115.3 ms，采样 8,679 → 8,459 B/条，峰值堆 89,161,040 → 89,311,864 B，保留堆 56,904,560 → 56,914,832 B。短组 CPU 三对为 125/156、141/172、125/141 ms。仅把同一基准的轮数改为 10，单进程累计十万条复核一对，CPU 986 → 844 ms，墙钟 807 → 780 ms，采样 7,365 → 7,280 B/条。短组 CPU 有回退，长组未复现，不能推断固定幅度。

帧队列与生产渲染各 20,000 帧，分别为 116.8 和 9,364.5 B/帧。队列刷完无在途或待写帧，生产渲染销毁后来源、行和屏幕引用归零。会话消息与工具更新分别采样 0.652 和 0.530 B/次。

## 定向复验

使用已构建的离线包。按所改路径选择命令。Windows MXC 在具备对应环境的子进程设置 `SUPERPI_MXC_LIVE=1`。压力及分配基准只在相关路径变化时单独运行。

```sh
node --experimental-strip-types --test --test-name-pattern="verification|declining a check|board delivers escaped" tests/swarm-team.test.ts
node --experimental-strip-types --test --test-name-pattern="verification reports one|compiled verifier reads|interactive verifier hands off once and keeps chat clean: live MXC" tests/swarm-preview.test.ts
node --experimental-strip-types --test tests/tui-frame-hot-paths.test.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts
```

基准附加 `--prefix`、`--evidence` 或 `--distinct` 分别测短组、逐份查询和不同输入。面板、底栏和发帖用相同 Node 参数运行 [tui-swarm-panel](../../scripts/bench/tui-swarm-panel.ts)、[tui-worker-dock](../../scripts/bench/tui-worker-dock.ts)、[swarm-posts](../../scripts/bench/swarm-posts.ts) 加 `--panel`。
