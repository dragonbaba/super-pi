# Swarm 明确续做

重开会话时用户能看到未核对的验证结果，主控却仍按新任务收到先派工的指引。现在[交互回放](../../packages/coding-agent/src/modes/interactive/interactive-mode.ts)复用已有提示，保存本次会话、分支末端和上下文代次。[接纳输入](../../packages/coding-agent/src/core/agent-session.ts)时消费一次。仅在当前分支、原始用户输入和明确续做同时满足时，[主控提示](../../packages/coding-agent/src/core/swarm/host.ts)要求先核对现场与最新指令，跳过新任务的派工提醒。切树后即使返回原末端，也不能复用切换前的缓存。

只缓存宿主格式化的短提示和身份，不保留原消息、成员、命令或原始输出。正常工具续轮沿用同一请求提示，下一次用户请求重新选择策略。排队的输入只在实际接纳时移除恢复提示，保留模型和扩展前缀。进入新回合时同步更新正在运行的循环和会话提示。每个交互团队注册一次回调，停止时解除。切换会话、重新渲染、明确停止和释放会话会清除或替换提示。没有自动派工、历史授权恢复或交付确认。

## 验证

```powershell
npm run check
npm run build:offline
node --experimental-strip-types --test --test-concurrency=1 tests/swarm-preview.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/custom-message-ordering.test.ts tests/agent-settled-aborted.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-session-event-allocations.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts
node --expose-gc --experimental-strip-types scripts/bench/swarm-verifications.ts --mixed --criteria --context
```

类型检查、离线构建、交互 72、相关宿主 10、消息顺序和会话收尾 33、热路径 141 项通过。沿用原有分支回放用例，覆盖首轮显式输入、工具结果续轮、新任务、切树再返回和消息历史无注入。

在 Windows 对本批候选重复[强制退出实验](swarm-verification-recovery.md)的前两组。首条本地命令已写文件并退出，分别在回执写入前后结束主进程。新进程以只读权限重开。初始化时各 0 次请求，输入 `/swarm 继续` 后各 1 次离线模型请求。回执缺失的一组主控看到副作用待查，完整的一组没有这条提醒。两组文件效果均只有 1 次，系统提示中无原命令和文件名。另以菜单开启后输入“继续”对照，两条入口均得到相同结果。排队新任务复现覆盖恢复期间排入后续输入、工具续轮仍使用原提示、新任务恢复常规策略。另实测 `Agent.continue()` 直接消费 `steer` 和 `followUp` 时，新请求均未携带旧摘要。未验证真实模型的决策或在线传输。

## 同机对照

基线 `326dd4d06`，Node 26.13.0，三轮中位数。临时探针沿用同一真实会话，分支选在登记条件后的首次答复。预热 20 次后以相同入口重建聊天区 400 次，截取警告并核对数量和内容。该工作发生在历史重建时，没有新增逐帧查找。

| 400 次重建 | 基线 | 候选 |
| --- | --- | --- |
| 警告数量 | 400 | 400 |
| 耗时 | 9.64 ms | 10.08 ms |
| 每次采样分配 | 13,459 B | 14,091 B |
| 堆峰值 / GC 后增量 | 63.71 / 1.71 MiB | 62.52 / 1.69 MiB |

新增分配点为每次有提示的历史重建保存一份分支提示，三个进程均确认停止并重建后其弱引用已释放。进程 CPU 三轮分别为 47、0、0 ms 和 16、0、47 ms，计时粒度不足以判断 CPU 趋势。基线用加载钩子替换源文件，峰值差异不代表节省。

面板 20,000 稳定帧两侧均零刷新和替换，5,000 次选择切换耗时 76.13 / 78.86 ms，CPU 78 / 78 ms，每帧采样 7,250 / 7,260 B。10,000 次混合验证核对耗时 593 / 573 ms，CPU 796 / 829 ms。两侧均有 20,000 页、3,237,972 B 上下文摘要及 16 个弱引用目标释放。这两组基准验证未改变的路径，不代表真实终端吞吐。

会话事件夹具对消息和工具各投递 100,000 次更新。内置监听器每次新增 Promise 均为 0，所有末次结果正确。消息和工具的 P95 从 20.4、144.2 ns 变为 21.8、145.8 ns，采样从 0.73、0.52 B 变为 0.75、0.52 B。独立的观察者夹具两侧均将 100,000 次更新合并交付 1 次，原始更新每次采样 155.45 / 154.97 B，GC 后堆增量 876,232 / 880,848 B。该夹具不执行终端实际写入。
