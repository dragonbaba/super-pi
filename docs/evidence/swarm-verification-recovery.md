# Swarm 验证命令中断恢复

交互会话在验证命令可能已经运行、原始回执尚未入库时中断，过去重开分支无法区分已尝试执行和未派发。现在[验证通道](../../packages/coding-agent/src/core/swarm/verification.ts)在输入检查后、整批第一条命令前同步通知[原生宿主](../../packages/coding-agent/src/core/swarm/host.ts)保存一次操作身份。持久会话先复用 [Shell 任务历史](../../packages/coding-agent/src/core/tasks/task-history.ts)的单写者，核对存储身份与持有者。若空会话打开后其他进程创建了历史，要求重新加载。没有新增任务行或独立数据库类型。写入权无法确认或启动记录写失败时不运行命令，返回 `history_unavailable`。重查同一请求复用原结果。

启动记录只保存宿主生成的验证编号、助手消息编号、任务编号、修订和工作区代次。已有工具结果在同一次写入中附带对应验证编号。只有原生宿主核实的首次终态才可配对。工具返回错误仍保留原有错误展示。无法核实、缺结果或记录损坏时保留副作用待查提示。只读回放沿分支按顺序核对，独占验证不并发。后一个批次不能清除前一批的缺口。启动记录不进入聊天渲染列表或模型请求。

## 复现

在 Windows、Node 26.13.0 上执行以下检查。定向用例复用现有混合退出验证，包含真实文件、Shell、离线模型和模拟成员。

```powershell
node --experimental-strip-types --test --test-name-pattern="verification reports one stability gap" tests/swarm-preview.test.ts
npm run check
npm run build:offline
node --experimental-strip-types --test --test-concurrency=1 tests/swarm-preview.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts tests/session-append-consistency.test.ts tests/session-append-hot-paths.test.ts tests/session-first-user-persistence.test.ts
node --experimental-strip-types --test --test-concurrency=1 tests/task-history.test.ts tests/task-history-hot-paths.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --criteria --context
node --expose-gc --experimental-strip-types scripts/bench/session-append.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
```

首次四批共四次 Shell 执行和四组完整配对。第五批注入写失败，首次调用和重复查询均报告未运行，执行痕迹仍为四次。重开真实会话，切到第一条启动记录、去掉第一条回执均显示副作用待查，完整分支无提示。类型检查、离线构建、交互 72、团队 182、相关宿主 10、会话 24、任务历史及分配约束 20、热路径 141 项通过。

Windows 上针对候选代码（Git 文件对象 `host.ts` 为 `9033c4820`，`task-history.ts` 为 `d3548c22e`）做三组独立进程实测。沿用上述用例，首条命令写入文件并以 3 退出，在 `SessionManager._persist` 写首条验证终态之前或之后让测试进程对自身发送 `SIGKILL`。新进程以只读权限打开原会话并初始化交互模式。前者有 1 条启动记录、0 条终态、1 次副作用提示。后者为 1 条启动、1 条终态、0 次提示。两组各保留 1 次文件效果，重开均为 0 模型请求、0 次重跑、无活动团队。

第三组将命令替换为本地 Node 子进程。它写一次文件和自己的 PID，1.5 秒后才写结束标志。主进程确认该 PID 存活且尚无结束标志后立即对自身发送 `SIGKILL`。独立观察进程确认子进程已退出，结束标志不存在。只读重开时有 1 条启动、0 条终态、1 次副作用提示，保留一次文件效果，0 模型请求、0 次重跑、无活动团队。未验证其他进程树、实际掉电或在线模型。

双进程复现使用同一持久会话。进程一创建 Shell 任务并保持写入权，进程二通过原生宿主尝试一次验证。`df3904d11` 仍执行一次并修改文件。候选的启动、终态和文件效果均为 0，返回 `history_unavailable`。进程一正常完成原任务并释放，重新打开会话后首次验证有 1 次启动、1 个终态和 1 次文件效果。检查仅约束共用同一任务历史的执行端，不保证不同会话间的工作区隔离。此记录不证明命令语义正确，也不授予自动重试权限。

## 同机对照

基线 `c5545204a`，候选为本次实现。三轮取中位数。临时探针对上述混合验证基准增加真实会话写入。每批在调用前写一条助手工具消息，完成后写一条工具结果，重复查询同一请求一次，候选在首条命令前核对同一 Shell 写入者并多写一条启动记录。使用真实团队、会话和文件系统，命令通道与宿主接线由夹具模拟。两侧均完成 10,000 次执行、10,000 次回执与释放、20,000 页和 10,000 次覆盖核对。

| 启用磁盘会话 | 基线 | 候选 |
| --- | --- | --- |
| 消息与记录总数 | 20,000 | 30,000 |
| 会话文件字节 | 14,590,984 | 18,219,874 |
| 总耗时 / CPU | 2,670 / 2,922 ms | 4,412 / 4,828 ms |
| 采样分配每批 | 42,694 B | 50,560 B |
| 堆峰值 / GC 后增量 | 64.80 / 0.48 MiB | 66.64 / 0.51 MiB |
| 弱引用目标释放 | 20/20 | 20/20 |

会话文件每批增加约 363 B。首次创建的空 Shell 历史库在本机另占 20 KiB。单批增量约 174 µs，合成工作负载耗时增加约 65%。候选首轮 4,412 ms，后两轮 4,518 和 4,394 ms。仅加启动记录的中间候选曾测得约 69 µs，但无法阻止并发执行。最终实现每批还核对文件、目录身份和 SQLite 持有者。额外采样分配包括文件状态、编号、序列化和写入。没有为每条命令、采样、轮询或屏幕帧增加写入。关闭后释放会话，宿主在回合结束清空回执表。

无会话夹具中验证耗时 573 / 593 ms，CPU 781 / 796 ms，基线首轮 673 ms。两侧 16 个弱引用目标全部释放。普通会话有万条历史时追加 4,096 次仍为 4,096 次序列化和写入、零历史读取、零残留句柄。面板稳定两万帧零刷新和替换，五千次选择切换耗时 78.15 / 76.13 ms，CPU 均为 78 ms，采样 7,306 / 7,250 B 每帧。面板结果只反映未修改的组件路径，未测终端吞吐或完整会话打开耗时。
