# Swarm 失败归因与复验历史

## 复现与修复

在 `fe6eca33f` 上，验证者用不同申请编号对同一输入运行同一检查。首次退出 3，随后退出 0。最新结果无法追溯这次失败，旧回执轮换后主控无法复查。环境、观测和权限问题也可能都显示为受阻。

- 宿主按实际通道和结构化执行事实生成 `failureKind`。已观察到非零退出但来源或输出未确认时，保留退出码，不据此派发返修。主控用 `classify_failure` 单独登记依据。相同参数重交不启动命令，不改写验收。
- 每个任务按来源、判据、方法、依赖和声明输入匹配，先失败后成功和先成功后失败都会关联。首次失败留命令序号、退出码、副作用、截断标识及至多 192 字节节选，两次观察保留申请和执行编号与代次。只比较整批，不能推断环境相同、工作区稳定或自动归因。混合结果和非实现归因会拦下同方法、同候选的 `checkId` 返修。
- 完整回执窗口仍是 64 条。协作板分别按首次接纳顺序保留至多 1,024 组仅成功索引和 1,024 组失败摘要。纯成功流不会挤掉失败组。摘要随任务切换和团队释放清空，无重放能力。超过窗口的历史不保证可追溯。没有增加验证轮次和时长限制。

## 验证

Windows、Node 26.13.0，同机对照上述基线与本次候选。类型检查和离线构建成功，团队 178 项、宿主定向 2 项、热路径 141 项通过。宿主使用离线模型、真实 Bash 和磁盘会话，四次执行留下四行，重复提交、查询和归因没有附加执行。另一项检查编译后验证者跨回执窗口运行。没有使用在线模型或实机 MXC。

每次基准都走调度、回填、读取、确认和相同编号重交，模拟成员及执行通道。常规组取三次中位数，其余验证组各一次。CPU 和耗时单位为毫秒，分配为采样字节每次，内存为 MiB。堆峰值按每 64 次采样，释放后强制 GC。

| 工作量 | CPU | 耗时 | 采样分配 | 堆峰值 | 释放后堆 | 峰值 RSS |
| --- | --- | --- | --- | --- | --- | --- |
| 同输入 10,000 次 | 781 → 672 | 454.5 → 442.9 | 31,996 → 31,889 | 48.01 → 48.28 | 20.76 → 20.83 | 160.87 → 160.96 |
| 同时读取证据 10,000 次 | 828 → 812 | 484.7 → 483.8 | 32,912 → 33,177 | 47.47 → 47.80 | 20.79 → 20.88 | 162.15 → 163.19 |
| 32 组各 64 个不同输入 | 125 → 94 | 91.2 → 92.6 | 33,288 → 34,349 | 34.08 → 34.43 | 20.82 → 20.91 | 116.58 → 117.84 |
| 同输入交替成败并读证据 10,000 次 | 734 | 482.2 | 33,148 | 48.13 | 20.86 | 162.56 |
| 5,000 对不同输入各失败和成功一次 | 735 | 485.4 | 33,252 | 49.09 | 20.92 | 162.69 |

每万次均为 10,000 次执行、回填和通道释放，20,000 页、10,001 个成员回合。常规组仅一次稳定性缺口提示。混合组轮换 3,976 组，保留 1,024 组。每 2,500 次 GC 后堆为 21.81、21.85、21.87、21.92 MiB。各长组 12 个弱引用、短组 105 个均释放，首个请求和结果在团队存活期间即可回收。主要分配点包括驱动、UUID、投递序列化和输入摘要。不同输入需要新建比较摘要与索引，每次多约 1,061 字节。同输入复用回执中的比较键。常规 CPU 基线范围 687–813，候选 626–766，不据此宣称加速。

面板 20,000 次稳定读取始终零请求、零行数组替换。5,000 次切换均为 5,000 次请求和替换。初测进程 CPU 从 79 到 140 毫秒，候选另有 156 毫秒样本。最终用相同 Node 加载钩子交替载入基线及候选源码，各八次，额外采集 `process.threadCpuUsage`。切换中位数的渲染线程 CPU 均为 78 毫秒，进程 CPU 从 93.5 到 78 毫秒，耗时从 75.91 到 76.08 毫秒，采样从 7,298 到 7,247 字节每帧，峰值 RSS 从 133.47 到 132.85 MiB。主要分配点仍为成员展示、填充与换行。此处测量组件，不覆盖终端写入。

## 复跑

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="verification reports one|compiled verifier reads" tests/swarm-preview.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --evidence
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --prefix --distinct
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --evidence
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --distinct
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
```
