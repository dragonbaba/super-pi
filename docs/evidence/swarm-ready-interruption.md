# Swarm 交接后的请求中断

本地回环中，共享成员发出带 `wait:true` 的协调者备注后，下一次请求遭遇连接重置或 HTTP 503。原实现将成员判为失败，交接备注仍保留在收件箱。现在只接受与最后一条工具结果匹配的成功交接，保留工具配对，移除中断输出，交由协调者决定。成员面板同时展示诊断、待办和跳过的审核。验收作者不会代替补审。

Windows 隔离副本通过类型检查、离线构建和五种适配器启动检查。以下定向测试通过 321 项，真实 MXC 跳过 1 项。Bun AOT 和 Node 分别通过 5 项回环检查。恢复前 2 次请求，显式恢复后才出现第 3 次，成员只启动一次，备注只送达一次。另测首次请求、其他工具、未决阻塞、历史容量与 HTTP 400、429、500、502、503、504。未使用线上模型，无法确定外部断线的来源。

## 面板与生命周期

审查范围从 Worker 结算、团队状态、面板选中行和分页直到终端帧释放。交接调用 ID 仅保留本轮最后一次成功备注，随下一次发布或回合结束清除。错误阶段只在请求失败时生成。面板只在选中行变化时拼接诊断字符串，稳定帧复用原数组。普通帧和进度无新增闭包、Promise、中止控制器、对象包装、数组或整帧复制。未引入对象池。

相同工作负载下，改动前后各一次采样。20,000 稳定帧都无重绘或替换，采样 0.86 / 1.19 B 每帧。5,000 次切换都生成 5,000 帧，采样 7,222 / 7,189 B 每帧，主要在成员布局、填充与换行。切换墙时 77.6 / 79.9 ms，CPU 94 / 126 ms，峰值 RSS 136,004 / 136,036 KiB。单次 CPU 较高，不据此推断性能改善。32 次面板开关后受控 GC 追踪的 64 个面板及帧引用均释放。

独立队列写入 20,000 帧，采样 119 B 每帧，刷新后活动和待写帧均为零。生产覆盖层采样约 13,558 B 每帧，峰值 RSS 178,348,032 B，销毁后受控堆较测前增加 14,238,112 B，三次生命周期检查追踪的残留引用均为零。该堆差包含采样环境。

```sh
npm run check
npm run build:offline
node --expose-gc --test tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-admission.test.ts tests/worker-dock.test.ts tests/swarm-panel.test.ts tests/swarm-runtime.test.ts tests/swarm-worker.test.ts tests/swarm-preview.test.ts tests/tui-frame-hot-paths.test.ts tests/stream-hot-paths.test.ts
node --expose-gc scripts/bench/tui-swarm-panel.ts
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-frame-allocations.ts --alt-control overlay --lifecycle-cycles 3
```
