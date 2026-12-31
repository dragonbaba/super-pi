# Swarm 后台命令通知归属

## 复现和修复

在 `edddd30d7` 上，交互主控通过 CodeMode 启动一个后台命令，读租约暂时阻止执行。主控两次请求后暂停团队并登记一次交接。释放租约，真实命令输出 74321、退出 0。暂停期间模型请求从 2 增至 3。原先 Shell 完成直接请求 `triggerTurn`，绕过了团队暂停。

现在仅在交互团队接纳命令时绑定通知通道。原任务管理器保存结果并发出终态事件。团队仅接收任务编号、调用编号预览、分支、要求版本、工作区代次和终态事实，不引用命令或输出。暂停和接纳失败不会改走普通通道。待办使用原快照身份确认，切换任务和撤权移除旧通知。停止等待排队及执行中的命令清理完成。每个团队共用一个授权撤销监听，停止或切换时解除。运行中的命令按次登记和释放，无逐输出块或逐帧操作。

## 本地回归

- 同一真实命令在暂停时仍为 2 次模型请求。原任务编号能查到输出和退出码。恢复后合并交接与完成，仅增加一次请求。另两组真实命令分别改变和保持待编辑文件，读取、启动、编辑及后续响应共 4 次请求。私有通知位于编辑结果之后。
- Windows、Node 26.13.0，类型检查与离线构建通过。团队 179 项，宿主 8 项，交互 3 项，普通后台及消息顺序 8 项，压缩 2 项，工具配对 1 项，热路径 141 项。常驻工具说明为 1,798 字符，详细查询提示按完成事件附加。使用本地进程和离线模型。压缩测试覆盖既有提示与重放，不代表在线服务、MXC、两小时持续观测或所有事件交错已经验收。

## 性能与回收

同机各三次取中位数。基准使用真实调度器、管理器、任务记录与忙时快照，命令和会话接收端为桩。每次 10,000 批均收到 10,000 个终态事件，释放 10,000 次，交接与快照后同键更新共确认 20,000 份快照。原入口另发 10,000 次普通通知，候选全部转交团队，无独立触发。此处计数为通知调用，不能折算成节省的模型请求数。

| 测量 | 基线 | 候选 |
| --- | ---: | ---: |
| 10,000 批 CPU / 耗时（ms） | 171 / 114.4 | 125 / 107.9 |
| 采样分配（B/批） | 13,878 | 12,679 |
| 采样堆峰值 / 释放后堆（MiB） | 55.70 / 23.39 | 58.88 / 23.26 |
| 峰值 RSS（MiB） | 148.36 | 152.46 |
| 面板切换 5,000 次 CPU / 耗时（ms） | 109 / 77.3 | 94 / 77.3 |
| 面板切换采样分配（B/帧） | 7,276 | 7,301 |
| 面板切换前堆 / 峰值 RSS（MiB） | 24.72 / 132.72 | 24.73 / 133.93 |

不同路由的通知内容不同。基线生成普通报告与摘录，候选由团队摘要指向同一任务结果。这里只测到入队和确认，未计模型序列化或后续查询。主要分配点有驱动、任务等待、集合操作，基线另有报告格式化。峰值堆增加 3.18 MiB，RSS 增加 4.10 MiB。另用同一加载方式每 2,500 批强制 GC，堆从基线 22.17、22.22、22.23、22.27 MiB 变为 22.17、22.21、22.23、22.25 MiB。首条任务及快照在运行中即可回收，预热与主测的 8 个弱引用最终全部释放。

面板 20,000 次稳定读取均为零重绘请求和零行数组替换，切换均为 5,000 次请求与替换。分配主要来自成员展示、填充和换行。首轮通知 CPU 为 235 和 94 ms，面板进程 CPU 范围分别为 78–141 和 78–157 ms，波动较大，不据此推断加速。

## 复跑

```powershell
npm run check
npm run build:offline
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="background shell|Swarm foreground|CodeMode edit waits|native review coverage" tests/swarm-host.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts
node --experimental-strip-types --test --test-name-pattern="Swarm TUI commands maintain|idle Swarm wake|interruption holds a coalesced wake|wake after tool result" tests/swarm-preview.test.ts
node --experimental-strip-types --test --test-name-pattern="Swarm yields a paired result" tests/codex-request-body.test.ts
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="task reports join|idle custom-message drain|terminal background evidence|old task completion|session tree and permission|permission invalidation and shutdown|background nonzero completion" tests/background-shell-tasks.test.ts tests/custom-message-ordering.test.ts
node --experimental-strip-types --test --test-name-pattern="wake instructions" tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/swarm-shell-wakes.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-shell-wakes.ts --retention
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
```

基线在改动前运行同一驱动，校验普通触发与团队通知合计等于完成数。候选另要求普通触发为零。保留量对照使用相同 Node 加载钩子切换两份源码并分别核对对应路由。
