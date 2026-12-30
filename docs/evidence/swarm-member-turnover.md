# Swarm 成员轮换与派工重试

[长期验证计划 R5](../native-swarm-verification-plan.md#31-本次离线复现)的记录容量部分。基线 `6a89117d1` 已支持[共享报告的字节回收](swarm-report-retention.md)。逐名派工、返回成功、主控读完并确认唤醒，第 1,025 名仍因旧成员记录占满被拒绝。当前协议见[实际派工](../native-swarm-design.md)。

## 记录归属

以下为共享成员阶段的记录。盲组、失败、取消和接管成员的后续行为见[盲组与接管链归档](swarm-terminal-archives.md)。

- [协作板](../../packages/coding-agent/src/core/swarm/board.ts)在完整返回、无在途引用的共享成功成员中按顺序选取。每封未确认的外发信和未结束的 `after` 依赖都保留原身份。只有实际需要记录的提交才能移出成员。未读报告、仍在翻页的报告、盲组、失败、终止和接管成员保留。板面仍为 1 MiB 和 1,024 条。
- [团队](../../packages/coding-agent/src/core/swarm/team.ts)在同一同步操作内移除调度、协调、进度和面板索引。面板用最后一行填补空位，修正选中行，清空已移出成员的详情。保留累计完成和已移出数。地址只分配一次，首次移出后用宿主编号区分新地址。重写批内依赖，盲组地址不混入共享提示。
- [预检](../../packages/coding-agent/src/core/swarm/admission.ts)直接查询当前地址，授权与执行各自检查，不再为四次视图读取复制整份成员名单。首次移出前同名成员从上次成功接纳的后缀继续查找。任务切换不重置名称。初始和重新验证的工作区、路由与工具检查保留。
- [宿主](../../packages/coding-agent/src/core/swarm/host.ts)按回执包含的成员数保留至多 1,024 个地址。只有新批次真正接纳后才逐批淘汰。首次占满后新编号由宿主发放，已授权但迟到的旧调用无法重启任务。不带编号的旧式派工继续可用。用量仍按路由累计，委派关联仍按执行键释放。
- 每个团队一次建立地址视图和回收回调。新增集合受收件箱数量限制，按页确认增量释放。终止时清空。没有新增逐帧闭包、Promise、定时器、整表扫描或帧复制。

## 同机测量

Windows x64、Node 26.13.0。使用[真实原生宿主与内存会话](../../scripts/bench/swarm-members.ts)，模拟 Worker，每 401 轮换任务。两版逐项核对正文和身份，分别执行 1,024 次派工、读取、相同请求重试和关闭。三轮数据含分配采样开销，峰值堆每 64 次采样，结束后做四次受控 GC。

| 场景 | CPU 三轮，ms | 墙钟中位数，ms | 每人采样分配中位数，B | 堆峰值 / 回收后堆中位数，MiB | 峰值 RSS 中位数，MiB |
| --- | --- | ---: | ---: | ---: | ---: |
| 不同名基线 | 515、515、562 | 454 | 253,985 | 87.51 / 56.30 | 218.84 |
| 不同名候选 | 375、359、375 | 321 | 85,953 | 82.37 / 55.27 | 211.93 |
| 同名基线 | 547、641、625 | 551 | 361,604 | 84.76 / 57.06 | 223.01 |
| 同名候选 | 344、405、344 | 331 | 87,778 | 84.09 / 55.35 | 212.69 |

基线主要采样点为成员名单、集合插入及同名检索。候选主要为排序、迭代、测试调用和报告序列化。跨旧边界后，不同名和同名分别覆盖 4 KiB 和 1 字节，各 10,000 次。四组共 40,000 次启动、读取、重试和关闭，无重复启动。每组最终保留 1,024 个名字。每 2,500 次检查首份原提交的弱引用已释放。四组 CPU 分别为 4,702、4,765、4,937、4,843 ms，单组四个观察点的保留堆增幅为 0.2 至 0.3 MiB。该结果不能证明更长时间零增长。

面板稳定读取 20,000 次和进度栏 100,000 次无新增帧，切换各 5,000 次恰好更新各 5,000 帧。10,000 条不可见便笺没有重绘。面板 CPU 中位数从 77 到 79 ms，首轮 110 ms。进度栏短样本从 31 到 47 ms，扩大到交替执行五轮各 50,000 次后，基线与候选中位数为 282 和 266 ms，范围均为 250 至 297 ms，每帧采样分配中位数为 3,136 和 3,136 B。另测组件稳定、切换、时间线滚动和重开各 25,000 次，抽查的 251 个关闭实例全部释放。未测物理终端写入。

## 复验

按仓库约定为子进程设置独占临时目录。对照旧版时在基线生产源码上运行同一基准的两种 `--prefix` 负载。原版无法完成 10,000 人，长序列独立记录。

```powershell
npm run check
npm run build:offline
npm run test:hot
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-*.test.ts tests/worker-dock.test.ts tests/background-shell-tasks.test.ts tests/native-swarm-bench.test.ts tests/native-swarm-evaluation.test.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --prefix
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --prefix --repeat
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --repeat
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --short
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --short --repeat
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-posts.ts --panel
```

类型检查、离线构建、140 项热路径检查、368 项相关测试通过。默认跳过的 Windows MXC 用例按[前轮方法](swarm-post-receipts.md#复验)以真实沙箱和模拟提供商另验通过。没有使用付费模型，未覆盖持久化恢复和盲组或接管链归档。
