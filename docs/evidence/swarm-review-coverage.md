# 共享审查取消后的补审与失效

## 问题与判定

作者被中断，依赖他的共享审查员没有启动。恢复作者、完成工作并确认通知后，调度可以空闲，失败数可以为零。原有提醒只记两个人名。同范围的新审查员交卷和候选再次变化后，提醒仍完全相同。

[宿主](../../packages/coding-agent/src/core/swarm/host.ts)接受主控的 `record_review`。[调度器](../../packages/coding-agent/src/core/swarm/team.ts)用原审查编号查当前任务，核对独立验证者的实际开工顺序、职责范围、报告序号、工作区版本和任务修订。只接受[协作板](../../packages/coding-agent/src/core/swarm/board.ts)已连续给出全文的报告。主控判断覆盖内容与发现处置。原取消记录保留。见[使用方法](../native-swarm-design.md#在交互式会话中使用)。

- 原回归扩展覆盖待补审、登记、再次修改和重交。观察员、部分范围、交接前的报告、盲组未揭示、漏页和截短均无法登记。登记不产生唤醒。
- 批次接纳时固定任务编号。休眠成员跨任务复用时，未开工的审查按新批次登记。给旧队列追加新消息不转移旧批次的取消。作者停止前的提前审查不能补记，之后取得的新报告可以登记。
- 原生工具入口拒绝伪造版本。明确修订使依据过期，切换任务后旧编号不可用。轮换场景沿用原有 1,024 个成员，验证报告迁出、改用另一份独立证据、清空任务。
- 每个任务首次取消才创建记录表。每条记录只留范围、身份、交接顺序和最近登记的依据，不持有成员对象、完整报告或工作授权。同一作者的交接只更新一次顺序。沿用协作板容量和原归档容量。任务切换或撤销时释放依据和范围。
- [成员面板](../../packages/coding-agent/src/modes/interactive/components/swarm-panel.ts)仅为选中的取消记录查询状态。选中行或状态改变时更新详情，版本取自补审报告。稳定帧沿用原数组，没有新增逐帧回调、Promise 或包装对象。任务切换、旧报告回收和窗口关闭仍可释放旧引用。

## 同机验证

Windows，Node v26.13.0。基线 `d39da5269` 与本次候选使用相同脚本。原生宿主每轮启动并关闭 1,024 个离线成员，读完 1,024 份单字节报告，核对 1,024 次派工重试。下表列出全部 CPU 读数，分配为采样中位数，堆为峰值和 GC 后数值，内存单位 MiB。

| 场景 | CPU 毫秒 | 采样字节 | 堆峰值 / GC 后 | RSS 峰值 |
| --- | --- | --- | --- | --- |
| 宿主基线 | 344、406、312 | 77,691 / 人 | 80.96 / 55.21–55.35 | 210.13 |
| 宿主候选 | 359、312、312 | 77,245 / 人 | 80.79 / 54.92–55.30 | 210.66 |
| 普通面板基线，切换 5,000 次 | 94 | 7,256 / 帧 | 切换前 24.65 | 132.64 |
| 普通面板候选，切换 5,000 次 | 78、78、78 | 7,317 / 帧 | 切换前 24.66–24.67 | 132.55 |

宿主采样分配低约 0.6%，普通面板高约 0.8%。主要采样点仍为排序、迭代、宿主执行、成员排版和换行。早期候选首次宿主运行耗时 1,963 毫秒，CPU 719 毫秒，GC 后 55.52 MiB。其后四轮耗时 297–326 毫秒。最终候选三轮为 286–302 毫秒。异常原因未确定，不据此推断提速。

普通面板每轮稳定读取 20,000 次，刷新请求和帧替换均为零。切换每轮均为 5,000 次请求和 5,000 个新帧。另用同一面板脚本的临时夹具模拟作者失败、主控恢复、取消审查和独立补审。选中补审行稳定读取 20,000 次耗时 0.96 毫秒，同样零刷新、零替换。切换 5,000 次含补审版本及姓名的详情，CPU 94 毫秒，采样 8,024 字节/帧，RSS 峰值 132.25 MiB。修改候选后显示过期，关闭并排空后查不到该记录，GC 后堆 24.72 MiB。该夹具输出更多内容，不与普通行直接比较。

## 复验

类型检查、离线构建、团队与面板 176 项、宿主与控制入口 3 项、热路径 141 项通过。仅验证本地原生宿主、模拟成员和面板组件。真实模型决策、终端写入、进程重启和稳定快照另行验证。没有自动判定发现已解决或整体验收通过。

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts tests/swarm-panel.test.ts
node --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="native review coverage|member turnover preserves|controls explain" tests/swarm-host.test.ts tests/swarm-preview.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --prefix --short
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
```
