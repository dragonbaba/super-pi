# Responses 压缩后上下文钩子验证

## 故障与修复

在基线 `5c2db232c` 上，检查点已提交，紧接着的请求在本地报
`Responses compaction context prefix was changed by a hook`。内置 Plan Mode
扩展默认加载，关闭计划模式时会过滤空助手消息。保留尾部包含旧的空错误回复时，
钩子改变消息数量，随后对照原始检查点的逐项验证就会失败。

宿主现在先确定请求身份。匹配时在钩子之前严格验证并移除本地摘要及已被远端覆盖的
尾部。普通请求和带认证的预览都只让钩子处理选中的消息。账户不匹配时保留完整
可移植历史。钩子执行后仍拒绝重复摘要或已失效的检查点。

## 2026-12-20 离线结果

- 用内置 Plan Mode 和模拟传输复现，关闭计划模式时 Codex 与直连 OpenAI 在修复前均失败。
  修复后两条路径通过首次续接、重启、预览、新上下文插入、重复边界拒绝和跨账户回退。
  另用 64,000 窗口和 55,000 输入模拟完整工具轮。只执行一次合成工具，自动压缩一次，
  紧接着钩子收到零条新消息，下一轮继续成功。
- 将已有检查点和后续错误记录只读加载到内存，使用构建后的 SDK、内置 Goal 和 Plan Mode、
  模拟身份与本地 SSE 响应。原顺序把 55 条消息过滤为 54 条，失败位置为第 5 条。
  新顺序在检查点处预览成功，恢复后的两次请求各携带一个压缩项，均未再请求压缩。
  未改写原记录，未访问真实供应商，未重跑原任务工具。
- 内置目录 1,671 项中，9 项 Codex 和 48 项 OpenAI 符合宿主内置派发条件。
  这是路由筛选，实际复用还需要匹配的检查点。其余 1,614 项含 47 项 Azure
  和 99 项其他 Responses 路由，均不经过此私有历史选择。
- Windows 类型检查和 12 包离线构建通过，相关测试 427 项通过。变更位于每请求准备阶段。
  用量基准的 256 次查询没有序列化历史，释放后会话、设置和状态栏持有者均为零。

## 复跑

```powershell
npm run check
npm run build:offline
node --test --test-name-pattern='checkpoint isolates' tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
node --expose-gc --test --test-concurrency=2 tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/compaction-request-epoch.test.ts tests/compaction-request-boundary.test.ts tests/auto-compaction-save-recovery.test.ts tests/compaction-usage-epoch.test.ts tests/compaction-usage-epoch-hot-paths.test.ts tests/auto-compaction-hot-paths.test.ts tests/compaction-policy-epoch.test.ts tests/compaction-tail-policy.test.ts tests/provider-contract/openai-remote-compaction-fallback.contract.test.ts tests/codex-request-body.test.ts tests/provider-aware-policy-config.test.ts tests/image-review-boundaries.test.ts tests/request-image-budget-session.test.ts tests/audio-history.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts tests/provider-contract/model-capability-authority.contract.test.ts tests/source-invariants.test.ts tests/bundled-extensions.test.ts
node --expose-gc scripts/bench/compaction-usage-epoch.ts
```
