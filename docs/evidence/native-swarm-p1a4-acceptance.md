# P1-A.4 · Boost 与 Build 自主验收

2026-12-21，Windows x64、Node 26.13.0，主线 `484d34e091cc3e9f3c61a31a2b519437b1ef8eff`（[PR #581](https://github.com/dragonbaba/super-pi/pull/581)）。**Boost 完成了跨模型盲测。Build 交付了两份文件，在验证者启动前耗尽请求。两场默认聊天视图均出现了内部标记。** 单次样本无法估计稳定通过率或异构净收益。

## 条件与用量

每场独立的临时模型池、测试终端和禁网 MXC 工作区，模型网络走宿主。官方 DeepSeek Flash high 担任协调者。池中 `deepseek-flash` 与 `gpt-6.3-astra` 都只开放 high，分别走 OpenAI Completions 和 OpenAI Codex Responses。使用生产 Worker、SSE 和 WakeGate。每场只提交一次合成任务，模型自主选路、组队、等待和收尾。驱动负责计量、观察、执行上限与最后的 `/swarm stop`。没有追加提示、代投工具结果或重跑收费场次。

| 场次 | 协调者 + 成员请求 | token（含缓存） | 估算美元 | 自动唤醒 | 停止前 → 停止后驻留 |
| --- | --- | ---: | ---: | ---: | --- |
| Boost | 4 + 1 + 1 | 35,097 | ≤ 0.0578411 | 1 | 0 → 0 |
| Build | 8 + 8 + 4 | 129,915 | 0.017071884 | 2 | 1 → 0 |
| 合计 | 26 | 165,012 | ≤ 0.074912984 | 3 | 4 个 Worker 均已退出 |

- 每场限 20 次，合计预算 1.50 美元。按本机目录价估算，未核对账单。Flash 每百万输入、缓存读、输出分别为 0.30、0.006、1.20 美元，Astra 分别为 8、0.40、40 美元。
- **计量偏差**　Boost 的发送前拦截只覆盖两名成员，计 0.0215243 美元。父端 4 条有效响应只留有 token 总数（30,264），无法据此精确拆账。按最高单价补计 0.0363168 美元并占用后续预算。该场请求数按响应核算，无法独立证明父端 HTTP 尝试数。Build 补上父端分发前预留、显式传输计量和用量核对，20 次 HTTP 200 对应 20 条用量，之后两次尝试均在发送前拒绝。

## 真实结果

**Boost**（题面 SHA-256 前 16 位 `c7f3ead3858641f0`）。16 位毫秒计数器回绕，真实间隔小于 65,536，TTL 在 1 到 32,768 之间。要求审查 `Math.abs(now - seen) < ttl` 能否解释新数据被丢弃和旧数据被接收。协调者依次调用 `models → spawn → reveal`，同组两名观察者各来自一个家族。任务书没有暗示根因或答案，分工方法相同。两份中文报告分别为 334 和 325 字节。约 4.92 秒让出回合，17.46 秒两人均已提交并退出，18.33 秒揭示，30.21 秒产出正文。未尝试提前揭示，门禁拒绝由离线回归覆盖。

协调者用 TTL 为 2、当前刻度为 0 的两例裁决。上一刻度 65,535 时实际过去 1 毫秒，原式误丢。上一刻度 1 时实际过去 65,535 毫秒，原式误收。修正为 `((now - seen) & 65535) < ttl`，保留时间顺序和间隔限制。独立枚举 起点 `{0,1,2,32767,32768,65534,65535}`、全部 65,536 种间隔和 TTL `{1,2,3,63,1000,32767,32768}`，3,211,264 例中原式误丢 133,188、误收 266,405，修正后 0 错。枚举由验收方执行。

**Build**（题面摘要 `882057e817a77796`）。要求两位作者分别实现 CommonJS 标识符规范化与按首见顺序汇总，另由异构验证者依据只读测试直接返修并请求父端代跑。协调者查过策略，但分别派出两名 Flash 作者。前置探索有 3 次 CodeMode，其中一次调用未提供的 Bash 失败。作者一执行了 5 次 PowerShell，33.15 秒进入等待，中文总结 1,234 字节。协调者自动醒后额外调用一次返回 `waiting:false` 的 `wait`，读信后派出作者二。作者二写出文件后用完第 20 次请求。下一次请求被拦，作者二失败。51.90 秒再次唤醒协调者，后续推理也被拦。未启动异构验证者，没有真实返修、复查、代跑或最终汇总。失败与 4 KiB 上限无关。

- 两场均无 `status` 轮询或重复空读，未观察到静默失联。三个成功提交的中文成员回合均未触及 4,096 字节。等待作者占用一个热槽，停止后两场均清空状态栏、恢复原工具次序，无子进程残留。
- 120 和 65 列下，成功 Swarm 回执均隐藏。Boost 无工具卡片，最终正文无内部字段。Build 有 3 张 CodeMode 卡片，没有最终正文。两场默认聊天视图均命中路由或盲组等标记，停止后仍可见。Build 在内存中仅折叠思考块并刷新后，两种宽度的标记均消失。独立合成渲染也复现了该差异。Boost 未保留折叠前后的同场对照，不能直接归因。

## 离线复核与尚未通过的边界

- 真实 Build 合成目录缺少本地 `package.json`。独立复跑 `node check.cjs` 时 Node 向上查找包配置，MXC 拒绝读取工作区外的文件，退出 1。仅在复核副本加入 `{"private":true,"type":"commonjs"}` 后，原断言与额外 4,096 组顺序、特殊键、零和、Unicode 等检查均通过。检查文件未变。三个文件 SHA-256 前缀依次为 `check.cjs 3a3a6c5e13ddf64e`、`key.cjs 7b010afd9e972957`、`totals.cjs 588ab39d862a1661`。真实场次未采集每条工作区命令的输出，不能把所有额外调用都归因于配置。
- 另用本地模拟 SSE、真实编译 Worker 和 MXC，在副本中分别移除 NFC 和零和保留。同批发两项返修和一次升级，观察到两条配对的 `REPAIR_BUSY`。经两轮串行修复，原验证者收到两次 `recheck` 及一次 `verification_result`。未补调 `wait` 也收到两次自动唤醒。两名作者停留在等待，停止后驻留归零。此项有脚本编排，仅证明机制可达。
- **MXC 代跑仍有缺口**　最终 PowerShell 检查退出 0，完整输出、无工具错误，epoch 4 → 5，输入摘要相同，但结果为 `blocked`，未达到 [§4.3](../native-swarm-design.md#43-宿主代跑验证协议p0-d) 的预期。[沙箱](../../packages/coding-agent/src/core/sandbox/workspace-tools.ts)生成的执行来源是 `agent`，[成功判定](../../packages/coding-agent/src/core/tools/shell-execution.ts)只接受 `local-shell`，[代跑逻辑](../../packages/coding-agent/src/core/swarm/verification.ts)因而无法进入 `unverified`。应单独核实原生沙箱来源并保留对未知来源、截断、取消、清理失败和输入变化的拒绝。

## 可重复的离线门禁

后续 P1-A.5 已对上述 MXC 来源差异增加专用判定。原记录描述 `484d34e09`。在具备 MXC 的 Windows 上，可单独复查已编译 Worker、真实沙箱 PowerShell、输入摘要、重复验证及唤醒。测试使用本地 SSE，不调用外部模型。

```powershell
npm run build:offline
$env:SUPERPI_MXC_LIVE = "1"
node --experimental-strip-types --test --test-name-pattern="MXC|host verification preserves" tests/swarm-preview.test.ts tests/swarm-team.test.ts
```

合入后构建 12/12，以下交接、失效撤回、唤醒与驻留测试 13/13。它们没有覆盖上述真实 MXC 来源差异。真实验收使用一次性夹具，以下命令不发起收费调用。

```powershell
npm run build:offline
node --experimental-strip-types --expose-gc --test --test-name-pattern='build without wait|workers hand off under build|Build wakes once|a rejected second repair|repair fails closed|withdrawal leaves|busy, in-flight|full set of sleepers' tests/swarm-preview.test.ts tests/swarm-team.test.ts
```
