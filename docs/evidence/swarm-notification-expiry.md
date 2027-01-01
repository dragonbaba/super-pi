# Swarm 通知与历史驱逐

基线 `d3f249cd3`，Windows x64，Node 26.13。主控繁忙期间收到 approval 和 dispute，确认收件并分派工作，完成后仍可收到原升级通知。用 64 条历史连续完成 65 和 257 个任务，普通通知分别包含 1 和 192 个已过期编号。

团队按原决定编号撤销已答复的待办。备注、收件和其他成员的答复不撤销。编号不进入普通阻塞决定接口。后台管理器完成任务时将唤醒所有者的弱引用与任务关联，实际驱逐时撤销旧项，合并轮换提示。旧快照不能确认新提示。已被接纳的通知不能撤回。

复验 64、65、257 个完成记录均无过期编号。后两组各保留 64 条可查记录及一个轮换提示。自定义容量 2 覆盖非团队命令驱逐、旧回执与撤销授权。成员、交互及后台测试 284 项通过、1 项需显式启用的 MXC 跳过。类型检查、离线构建和 141 项热路径检查通过。

同机后台管理器 → 终态记录 → 唤醒队列 → 快照确认及释放，每版三轮各 10,000 次。模拟执行器，结果、通知和释放各 10,000，8 个弱引用均释放。CPU 187 / 172 / 140 → 171 / 140 / 204 ms，采样分配中位数 12,555 → 12,782 B/次，首位为基准及任务执行的 run。最高采样堆 62.00 → 63.56 MB，GC 后最高 24.53 → 24.58 MB。每个 Gate 一个弱引用，弱映射仅在完成时登记，随驱逐、换代或释放失效。常规逐增量与逐帧路径无改动。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts tests/background-shell-tasks.test.ts tests/swarm-preview.test.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-shell-wakes.ts
```
