# Swarm 跨任务重交

[SV-02](../native-swarm-verification-plan.md#6-实施顺序与阶段出口)的请求归属验证。基线 `82e98c49a`。范围是仍存活的同一团队，包括工作区代次变化、任务切换、模式变化和回执轮换。会话停止后只验证已落盘历史。崩溃恢复由 SV-08 覆盖。

## 复现与处理

- 原版在 Build 接纳作者与审查员后切到 Explore，原请求重交会被当前模式拒绝。两个同编号请求同时进入宿主时，后到者可能报成员名重复。回执窗口封存后，未知编号还会被重名错误遮蔽。三者都未观察到重复启动。
- [成员解析](../../packages/coding-agent/src/core/swarm/members.ts)继续校验字段、角色和依赖，保留提交顺序。[预检](../../packages/coding-agent/src/core/swarm/admission.ts)先查原编号，再对新派工执行当前模式限制。每次异步工作区检查返回后复查回执。已接纳的请求不会再分配新身份或占用名额。
- [宿主](../../packages/coding-agent/src/core/swarm/host.ts)在提交前核对同一团队的最新回执与原内容摘要。相同请求返回原批次，修改成员顺序报冲突，过期编号明确提示本次没有启动工作。沿用原有回执窗口和撤销边界。没有新增历史扫描、持久化索引或逐请求回调。

## 验证

[内存会话](../../tests/swarm-host.test.ts)用不同工具调用 ID 同时重交，只有一份新派工。随后复用原来的 1,024 人轮换测试，覆盖迟到的授权、未知编号与名称冲突、旧地址、已接纳的组名和新工作。发帖回执另测未确认页与失效范围。[预检测试](../../tests/swarm-admission.test.ts)核对仅查回执的请求没有派工权。

持久会话使用模拟模型和 Worker。停止团队后用 `SessionManager.open` 重开真实临时日志，检查绑定到当前分支的工具结果。第一组从 Build 切到 Explore，重交取回原两个成员 ID，换序报冲突，新编号仍受当前模式限制。含先前的单名审查员共启动三人。[第二组](../../tests/swarm-preview.test.ts)中派工、发帖和首个验证共用编号。三份不同验证各向临时文件追加一行，换任务后再查和重交仍只有三行，原始事实保留，当前适用性为 `stale`。便笺投递一次，验证者共运行四轮。未测付费模型或跨进程续跑。

## 派工开销

本轮未改 TUI、帧生成或增量事件热路径。Windows x64、Node 26.13.0，使用[原生宿主与模拟成员](../../scripts/bench/swarm-members.ts)。两版各三轮，每轮 1,024 次派工、1 字节交卷、读取、同键重试和关闭。进程内按 8 KiB 间隔采样分配，每 64 人观察堆，停止后受控 GC 四次。除 CPU 外列中位数。

| 版本 | CPU 三轮，ms | 墙钟，ms | 采样分配，B/人 | 堆峰值 / 回收后，MiB | 峰值 RSS，MiB |
| --- | --- | ---: | ---: | ---: | ---: |
| 基线 | 391、345、375 | 294.6 | 77,677 | 80.50 / 55.18 | 209.80 |
| 候选 | 421、360、359 | 301.8 | 77,584 | 80.65 / 55.26 | 210.02 |

两版首轮较慢，主要分配点为排序、迭代和工具执行。候选 CPU 中位数减少 15 ms，墙钟中位数增加 7.2 ms，回收后堆增加 0.08 MiB。短样本无法确定稳定速度差异。

候选另跑 10,000 次盲组与共享成员混合交接，成功正文 4 KiB。接纳、启动、读取、重试、关闭各 10,000 次，名单保留 1,024 人，活动和驻留均归零。每 2,500 人检查首份提交的弱引用已释放，四次 GC 后堆为 56.20、56.31、56.34 和 56.41 MiB。CPU 3,719 ms，采样分配 79,477 B/人，峰值堆 94.35 MiB，结束后 55.90 MiB，峰值 RSS 241.63 MiB。

## 复验

为子进程设置独占临时目录。类型检查、离线构建、19 项预检和 25 项相关回归通过。

```powershell
npm run check
npm run build:offline
node --experimental-strip-types --test tests/swarm-admission.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=1 --test-name-pattern="member turnover preserves|persisted Build retry|coordinator post receipts|native control delivers exact|a live boundary retains|direct disposal with a live team|only an unmatched archived|idle plain request|controls explain|spawn accepts requestId|notes support call-scoped|verify keeps the coordinator|verification reports one stability gap|Swarm TUI commands maintain|verification batch isolation|verification evidence across epochs|verification recycling" tests/swarm-host.test.ts tests/swarm-preview.test.ts tests/swarm-team.test.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --prefix --short
node --expose-gc --experimental-strip-types scripts/bench/swarm-members.ts --mixed
```
