# Swarm 唤醒后的 Codex 压缩

## 中断原因

一次空闲唤醒后，Codex 在第 2 次请求记录了 `instructions` 变化。其后 23 次 WebSocket 请求沿用该前缀。第 25 次工具返回后达到压缩阈值，本地校验发现压缩预览与最近成功请求的指令不同，在发送压缩请求前以 `request_shape_drift` 停止。25 组调用都有结果，其中 1 组工具报错。会话不保存指令原文，无法由记录确定具体扩展。

用户回合结束时，`AgentSession` 释放临时提示词覆盖值。后台唤醒沿用会话生效的提示词，但原先工具续接会根据已清空的覆盖值切回基础提示词。现在首轮、工具续接和压缩预览都读取会话的有效提示词，下一条用户输入仍会重新应用扩展。只调整请求准备阶段的一次字段读取，无新增缓存、热路径分配或刷新。

## 离线验证

- 以 `70897f3a1` 的 `agent-session.ts` 为对照，使用已有压缩记录、模拟扩展、Astra WebSocket 和 25 次模拟工具调用，按观察到的用量序列触发阈值，第 10 次返回错误。旧实现重现第 2 次指令变化、23 次增量续接和压缩中断，发送压缩帧 0 次。
- 同样输入下，修复后源码和离线构建产物均保持指令一致。压缩帧只追加最后一条工具结果和 `compaction_trigger`。下一次请求携带一个新压缩项，未重复执行工具。
- 用新进程和编译产物打开旧版模拟中断会话，首次手动压缩通过 SSE 发送历史，25 组调用与结果顺序一致。下一条用户消息正常结束，工具执行 0 次。故意更改预览指令时，已有成功请求的会话仍拒绝发送，消除差异后可以重试。
- 固定回归使用两次工具调用，另覆盖实际 Swarm 唤醒入口、下一条用户输入和手动压缩。类型检查、离线构建和 5 个 Bun AOT 适配器检查通过。全量 562 个测试单元，7,521 项通过、137 项跳过、0 项失败或取消。没有调用线上模型或执行原会话工具。

## 复跑固定回归

完成离线构建后，在仓库根目录执行以下命令。

```powershell
node --expose-gc --experimental-strip-types --test --test-name-pattern="Astra keeps wake|Codex SSE preserves wake|idle team wake" tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/swarm-host.test.ts
```

已经中断的旧进程可以退出后用新版 `superpi --session <会话 ID>` 恢复原会话，先执行 `/compact`，成功后再继续。详见[恢复会话后手动压缩](codex-resumed-compaction-2026-11-16.md)。
