# Swarm 答复与验收记录

用户追问进度或主控给出部分答复后，旧会话可能不再提醒之前的团队派工。已登记的条件是否有缺项、当前分支是否留有答复，原先都无法单独核对。

交互团队首次成功登记条件时创建[记录对象](../../packages/coding-agent/src/core/swarm/delivery-history.ts)。复用原消息的一次写入，只有条件或工作区代次变化、真实修订和终态才附加记录。登记和普通轮询不扫描条件。终态重新计算覆盖，当前任务变化或团队撤销后释放记录对象。记录只带会话与目录摘要、任务及版本、上一条记录编号、阶段和计数。消息正文和模型上下文不增加字段。

重开会话时沿现有分支遍历保留最近一条记录，检查前序、会话与工作区归属、字段和答复类型。中断、生成期间状态变化和记录损坏均不能确认交付。只提示历史事实，不恢复进程、权限或模型请求。未登记任务保留原有派工提示。显式停止后结束本轮提示。

## 复现与范围

```powershell
npm run check
npm run build:offline
node --experimental-strip-types --test --test-concurrency=1 tests/swarm-preview.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts tests/session-append-consistency.test.ts tests/session-append-hot-paths.test.ts tests/session-first-user-persistence.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/session-append.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --criteria --context
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
```

类型检查、离线构建和交互 72、团队 182、会话 24、热路径 141 项通过。真实会话文件配合离线模型覆盖进度追问、修订、切树、停止、跨会话与断链。内存会话模拟持久化失败并核对下一次写入的前序，覆盖生成期间工作区变化。没有模拟掉电或实际磁盘耗尽。跨进程执行对账、最终交付确认、在线模型和两小时演练尚未验收。

## 同机性能

Windows，Node 26.13.0。基线为 `fc3fc4006` 同树的 `2d0357838`，候选为本次实现。三次独立运行取中位数。采样分配包含基准自身，短时 CPU 有约 16 ms 的计时粒度。

| 工作量 | 基线 | 候选 |
| --- | --- | --- |
| 一万次混合验证，耗时 / CPU | 559 / 875 ms | 573 / 781 ms |
| 每次验证采样分配，堆峰值 / GC 后增量 | 36,065 B，49.56 / 0.39 MiB | 35,891 B，49.62 / 0.38 MiB |
| 面板稳定两万帧，刷新 / 替换 | 0 / 0 | 0 / 0 |
| 切换五千帧，耗时 / CPU / 每帧采样 | 77.05 / 78 ms / 7,280 B | 78.15 / 78 ms / 7,306 B |

两侧均完成一万次执行、回执、核对和释放，共两万页，摘要 3,237,972 B，16 个弱引用目标全部释放。候选首轮验证 673 ms、CPU 1,031 ms，后两次 573 和 556 ms。面板首轮切换 82 ms、CPU 111 ms，仍完成五千次替换。稳定帧全程低于 1 ms。未观察到稳定提速。

普通落盘分别预置 0、1,000 和 10,000 条历史，每组追加 4,096 次，对应 4,096 次序列化和写入，零历史读取和残留句柄。首轮分组测量中万条历史 P95 从 52.2 升至 66.4 µs。随后以相同驱动交替加载两版 SessionManager，按 AB、BA、AB、BA 复测，万条历史 P95 中位数为 50.0 / 51.7 µs，CPU 均为 34.4 µs/次，未重现初测差距。写失败和清空后大消息均释放。

另用临时探针在内存会话追加一万条工具结果、400 次进度查询和 100 次修订及对应答复，共 11,000 条，同一模型上下文摘要。候选仅 201 条附加记录，记录对象合计 48,864 B，不含外层字段名。耗时 20.1 / 22.1 ms，CPU 16 / 32 ms，每条采样 1,746 / 1,782 B，堆峰值 32.31 / 28.34 MiB，GC 后增量 0.45 / 0.48 MiB。新增分配来自记录及终态覆盖汇总。每轮会话、团队、末条消息和候选的记录对象均可回收。探针采用进程内基线源文件替换，堆峰值差异不能解释为运行时节省。
