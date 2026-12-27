# Swarm 阻塞与验证申请

## 问题和修复

共享成员发出 `blocked` 后，继续报告进度不会更新本轮的阻塞标志。验证者交回命令申请后，协调器用便笺退回错误方案也不会消费请求或释放预留回执。底栏又把等待验证的成员计入警告。已交接的工作因此可能长期显示阻塞，持续编排也会等待无关的决定。

[协调器操作](../native-swarm-design.md#53-coordinator-唤醒与合并p0-c-内核p0-d-接入父会话)按当前事项编号退回或接管。普通成员可以在本轮明确报告自行解决。未执行的拒绝回执保留空检查列表，既有审批、盲组、写入屏障和验证通道仍然生效。用户在成员面板纠偏时会看到是否将退回验证申请。

## 离线回归

- 用合成成员重现工作中、待命和休眠时的决定。覆盖旧编号迟到、重复提交、只交还部分工作、工作区版本变化、两个验证申请同时存在、超长回执失败后重试，以及下一轮独立派工。
- 只增加显式动作时，两条按现场时序构造的回归均失败。确认消息后才交还租约、先交还租约再确认消息，两种顺序都曾留下永久阻塞。补齐双向交接后，两条回归通过。两轮作者交回、第三轮独立调查结束时，执行过三轮成员任务，未自动补跑。两项未完成工作及跳过的审查在空收件箱和模拟压缩后仍可定位。处理两个编号并完成重新派发的任务后，未完成计数归零。
- 交互会话使用本地模拟服务。退回验证后成员读到修订范围，接管后成员请求数维持在两次。两条路径再次调用原验证请求均未写入命令标记文件。底栏复现两名执行、一名排队和一名待验证的情况，同时出现普通阻塞时仅统计该阻塞。
- 成员在同一轮两次报告阻塞时，第一次恢复指令尚未被读取，曾导致第二次阻塞直接重启。现在按新问题出现时的工作序号隔离旧指令，新问题只有收到后续派工才恢复。
- 协调器提前接管后，阻塞编号已失效，原先依赖该编号的审查提示会丢失。现在按实际取消记录审查与作者。验证了取消前无误报、交还后面板和压缩提醒可查、作者重新派工仍可追溯、新任务不携带旧任务提醒。
- Windows 上 `npm run check` 通过。离线构建完成 11 个包并检查 5 个适配器，默认选择 `bun-aot`。构建器提示 `debug` 的可选依赖 `supports-color` 缺失。构建后 254 项定向测试通过，真实 MXC 用例按配置跳过。140 项热路径检查和两项 Astra 离线压缩契约通过。交互用例使用本地模拟服务，未请求线上模型，不测模型主动选择动作的概率。

## 热路径

Windows x64，Node 26.13.0。基线 `092a4ea2`，同机工作树各一次。普通阻塞出现时保留至多 192 字节的摘要，解除、重新排队或退出时清理。底栏只在状态改变时筛选阻塞成员，稳定帧和计时刷新不重新遍历。决定、回执与提醒在协作板或模型回合边界创建。

| 工作量 | 基线 | 修改后 |
| --- | ---: | ---: |
| 100,000 次稳定读取的新增帧 / 刷新请求 | 0 / 0 | 0 / 0 |
| 5,000 次切换的帧 / 刷新请求 | 5,000 / 5,000 | 5,000 / 5,000 |
| 切换 CPU 毫秒 / 采样字节每次 | 47 / 4,391 | 32 / 4,417 |
| 峰值 RSS KiB / GC 后堆字节 | 117,892 / 20,278,768 | 116,480 / 20,272,280 |
| 已释放引用 | 2 | 2 |

事件基准三种负载各 100,000 次。消息、工具和合并观察者路径的 CPU 中位数分别从 16.4、29.8、95.0 ns 变为 10.6、30.0、92.2 ns，采样分配从 0.680、0.644、153.086 B 变为 0.678、0.372、153.621 B。受控 GC 后的堆增量从 76,352、24,192、860,320 B 变为 74,720、23,232、864,904 B。最终状态均正确，内置更新未创建 Promise，合并观察者只交付一个快照。主要采样点为宽度截断、迭代器、渲染和观察者调度。切换和观察者采样分配略增，单次数据不支持加速结论。

## 复验

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-admission.test.ts tests/swarm-host.test.ts tests/swarm-panel.test.ts tests/swarm-preview.test.ts tests/swarm-runtime.test.ts tests/swarm-team.test.ts tests/swarm-worker.test.ts tests/worker-dock.test.ts
node --expose-gc --experimental-strip-types --test --test-name-pattern 'Astra keeps wake instructions|Astra resumes the Swarm goal' tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-session-event-allocations.ts
```
