# Swarm 失败恢复

## 问题与复现

成员执行过一次工具后，下一次模型请求失败，协作板只剩 `transient`。协调器在普通消息里扩大职责范围时，成员仍按最初的文件边界工作。接手人交卷后，原成员的不可变失败结果持续触发当前任务警告。

用本地模拟服务重现工具回执后的 HTTP 502，用合成成员重现运行中恢复、待命、休眠、再次失败和取消。修复前的套接字回归能读到故障类别，读不到 `ECONNRESET`。修复后只传递结构化状态、已识别的错误码和成员请求配置。现场缺失的旧错误码无法反推。

## 结果

- [协调器操作](../native-swarm-design.md#共享成员失败后的接管)按显式指派追踪剩余工作。接手排队、执行和交回待命均不冒充正常交卷。失败链可重新接管，协调器本地验收可补记依据。新任务清除底栏旧终态，旧报告仍可读。
- 五种适配器的编译成员覆盖 12 个 HTTP 或流错误，另测工具回执后收到 502。一次派工中只有两次模型请求，协作板工具只执行一次。未识别的错误码和响应正文未出现在结果中。盲组揭示前不显示诊断。
- 三种成员状态都能收到独立的职责范围。伪造字段、过期编号、空范围和超长消息均不能改写任务。退回验证后，模拟模型读到新范围，原命令未执行。重复派工请求只启动一个接手人。
- Windows x64，Node 26.13.0。独立副本的类型检查和 11 个包的离线构建通过。Bun AOT 成员为 94,345,216 字节，通过 5 个适配器的启动检查。定向测试通过 304 项，真实 MXC 用例按配置跳过。热路径检查通过 140 项，Astra 唤醒和压缩离线契约通过 2 项。未调用线上模型，未测模型主动选择接管操作的概率。
- 四组并行任务各连续失败十次，最后各有一名接手人交卷。40 份原始报告保持不变，未处理数归零。原目录重新构建后，默认选中 Bun AOT，5 种适配器通过启动检查。构建器提示 `debug` 的可选依赖 `supports-color` 缺失。原目录全量测试通过 7,649 项，跳过 137 项，无失败。分离测试目录时观察到长路径放大 LSP 夹具采样及两份 TUI 模块的缓存标识不一致，统一目录后通过，未调整门槛。

## 分配与生命周期

基线 `22fceede8` 与修改后在同机各测一次。审查覆盖成员结果、协作板封存、团队状态迁移、活动计数、底栏选行与帧缓存、面板详情更新，以及代理事件到交互监听器。故障诊断只在错误结算时创建。关联的成员编号总数受团队记录数约束，失败链复用同一份状态，验收摘要至多 192 字节，团队释放时清空。职责调整只在受理时复制任务书，成员结束后释放。普通增量和稳定帧未新增闭包、Promise、中止控制器、包装对象、数组或整帧复制。

| 底栏负载 | 基线 | 修改后 |
| --- | ---: | ---: |
| 稳定读取 100,000 次的新增帧 / 刷新 | 0 / 0 | 0 / 0 |
| 5,000 次切换的新增帧 / 刷新 | 5,000 / 5,000 | 5,000 / 5,000 |
| 切换 CPU 毫秒 / 每次采样字节 | 31 / 4,360 | 31 / 4,385 |
| 峰值 RSS KiB / GC 后堆字节 | 107,860 / 20,264,968 | 101,356 / 20,271,800 |
| 释放的引用数 | 2 | 2 |

消息、工具和合并观察者各 100,000 次。CPU 中位数从 16.4、30.2、92.2 ns 变为 12.0、30.6、91.2 ns，p95 从 20.2、151.2、600.2 ns 变为 21.6、165.8、567.0 ns。每次采样分配从 0.786、0.513、150.598 B 变为 0.682、0.515、151.622 B。受控 GC 后堆增量从 81,328、26,224、865,512 B 变为 79,144、27,816、854,248 B。内置更新未创建 Promise，合并观察者仅交付一个快照，最终状态均正确。主要采样点为宽度截断、迭代器、渲染和观察者调度。工具 p95 和部分采样分配上升，单次数据不支持加速结论。基准测常规切换，失败转换由功能回归覆盖。

## 离线复验

```powershell
npm run check
npm run build:offline
npm test
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-admission.test.ts tests/swarm-host.test.ts tests/swarm-panel.test.ts tests/swarm-preview.test.ts tests/swarm-runtime.test.ts tests/swarm-team.test.ts tests/swarm-worker.test.ts tests/worker-dock.test.ts tests/provider-disconnect.test.ts tests/provider-retry-policy.test.ts
node --expose-gc --experimental-strip-types --test --test-name-pattern 'Astra keeps wake instructions|Astra resumes the Swarm goal' tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-session-event-allocations.ts
```
