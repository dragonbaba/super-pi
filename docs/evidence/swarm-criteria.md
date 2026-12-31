# Swarm 验收条件与缺项

在 `05e4550d2` 上，主控可以分别查验证、补审和观测回执。交接后即使有多条要求，也没有按用户来源核对它们的清单。现在[交互用法](../native-swarm-design.md#53-coordinator-唤醒与合并p0-c-内核p0-d-接入父会话)中的 `track` 只登记明确的验收条件。运行状态与已登记条件的覆盖分开判断。缺最终报告、完整语义覆盖、人工签收与稳定快照仍不能从这些事实推断。

## 验证

Windows，Node 26.13.0。类型检查、离线构建、团队 182 项、宿主 9 项、交互 3 项、热路径 141 项通过。离线模型，真实 RSS，验证命令使用桩。沿用原有回归并增加一项团队测试。

- 仅在持有实际执行编号、全部命令有成功退出和完整输出、且回执仍适用时认可命令正常退出。未消费通知仍阻止确认全部覆盖。主控读取、排队及从独占命令接手的读取都沿用工作区排空计数，最后一份租约释放后才恢复空闲。相同证据读回不重复执行、不推进版本。进度查询不使条件失效，新增要求恢复缺项。
- 测试涵盖跨来源拒绝、依赖变更、补审失效、命令时成时败、回执过期、未约定 RSS 判据、改换取样方法和旧版本重交。变更工作区后重新查询即可看到失效原因，不触发重跑。空清单不通过。
- 条件由当前团队任务持有，按来源和名称定位，最多沿用协作板记录数。满时优先清除已失效来源，仍满则拒绝新登记并提示缺口。任务切换和停止清空。只保存短字段、方法指纹和回执编号。不可变请求的两项指纹由原回执按需计算和释放。摘要在显式查询与交接时生成，不进入逐帧或逐样本路径。

## 性能

同机各三次中位数。每轮 10,000 次执行、10,000 次重交与详情读取、20,000 页确认、10,000 次释放。所有组的 12 个弱引用目标均已回收。登记组另做 10,000 次关联和 10,000 次覆盖核对，同输入成功与失败交替，未误判覆盖。原路径和登记路径分别比较。

| 负载 | CPU ms | 墙钟 ms | 采样 B/次 | 峰值堆 MiB | 回收后堆 MiB | 峰值 RSS MiB |
| --- | --- | --- | --- | --- | --- | --- |
| 原路径基线 | 688 | 486.3 | 33,574 | 48.49 | 20.90 | 157.43 |
| 原路径候选 | 719 | 479.4 | 33,671 | 49.13 | 20.96 | 161.32 |
| 登记后重复计算指纹 | 812 | 539.2 | 35,617 | 48.31 | 20.94 | 164.03 |
| 登记后复用回执指纹 | 749 | 513.1 | 34,795 | 49.89 | 20.96 | 163.81 |

验证分配主要来自驱动 `run`、`randomUUID` 和 `prepareDelivery`。原路径 CPU 和峰值 RSS 有增加，首轮 CPU 分别为 641 和 719 ms，基线第三轮为 780 ms。登记路径复用指纹减少重复哈希，峰值堆增加 1.58 MiB，不能推断所有负载均提速。纳入主控读租约后另跑相同登记负载，10,000 次核对与 12 个弱引用释放均完整，CPU 812 ms、墙钟 519.5 ms、每次采样 34,702 B。

面板稳定读取 20,000 次均无渲染请求或帧替换，切换 5,000 次均有 5,000 次请求和替换。主要分配点为 `members`，每帧采样 7,260 → 7,270 B，墙钟 77.6 → 75.7 ms，峰值 RSS 134.51 → 132.70 MiB。CPU 三轮分别为 125、94、63 ms 和 125、125、78 ms，中位数上升，未观测到额外渲染或稳定的耗时增长。未验证真实在线模型、MXC 或重启恢复。

## 复跑

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="continuous RSS|background shell|Swarm foreground|CodeMode edit waits|native review coverage" tests/swarm-host.test.ts
node --experimental-strip-types --test --test-name-pattern="Swarm TUI commands maintain|idle Swarm wake|interruption holds a coalesced wake|wake after tool result" tests/swarm-preview.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --evidence
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --evidence --criteria
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
```
