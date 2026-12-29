# Swarm 读取权限、断连交接与成员重名

## 复现和处理

Windows 本地候选基于 `9210d4f34`。使用合成文件、编译后的成员进程与本地 HTTP 回环。未调用付费模型、替换本机安装或执行真实项目命令。

- 基线宿主机完全权限下，父端和成员均能读取工作区外的普通文件、`AGENTS.md` 与 `SKILL.md`。成员可能自行跳过参考资料，验证申请也会提前拒绝外部输入。现明确说明任务范围，传递父策略的附加目录。宿主机验证按原生读取权限对外部输入取摘要。交互验证用例覆盖 50 KiB 以上文本和显式拒绝，拒绝时执行命令数为零。命令工作目录与沙箱边界保持原样。
- 基线中，工具返回后连接重置会结束成员。现在具备完整可保留历史的共享成员可交给协调者恢复。Codex SSE 回环在 Bun AOT 和 Node 上各测响应头前断开、半途中断、恢复请求再次断开。六组均只启动一个成员、发布一条消息。恢复前恰好两次请求，明确恢复后才发第三次，保留原工具结果并排除残缺输出。前两种场景完成，恢复后再次断开且没有新工具结果时按失败处理。两名同时中断的成员各自保留决定。回环无法确定外部连接被重置的具体原因。
- 旧共享成员完成后再次使用原名会拒绝整批。新成员现取得唯一后缀，原地址保留旧报告。测试覆盖同批名字预留、依赖更新、活跃后继、盲组、接纳前竞争以及相同请求编号只返回原回执。

## 验证

隔离副本通过类型检查、11 个包的离线构建和 5 个适配器启动检查。Bun 报可选 `supports-color` 警告。首轮 18 个测试文件通过 448 项，跳过 Linux procfs 和 5 个真实 MXC 用例。补充接纳竞争和后继保护回归后，重建并复测相关 10 个文件，通过 301 项，跳过 1 个真实 MXC 用例。Node 补测 6 项和热路径检查 140 项均通过。

新增处理位于成员启动、接纳、请求失败和交接处。进度增量、布局和终端写入逻辑保持原样。最终底栏基准在 100,000 次稳定更新中新增帧和渲染请求均为零，5,000 次状态切换产生 5,000 帧和 5,000 次请求。CPU 分别为 15 和 32 ms，采样约 0.18 和 4,504 B/次。主要分配来自宽度裁剪、迭代和渲染。峰值 RSS 为 115,036 KiB，回收后堆 20,390,296 B，帧和行引用释放 2/2。单轮数据用于检查覆盖和回收，不推断提速。

## 复跑

在已安装依赖的隔离副本内依次执行。额外的 Codex 回环使用合成 SSE 事件，仓库用例分别覆盖 Codex 适配器、实际套接字断开及恢复后的下一次请求。

```powershell
$env:SP_SWARM_RUNTIME = 'bun-aot'
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-admission.test.ts tests/swarm-host.test.ts tests/swarm-preview.test.ts tests/swarm-panel.test.ts tests/swarm-team.test.ts tests/swarm-runtime.test.ts tests/swarm-worker.test.ts tests/worker-dock.test.ts tests/native-swarm-bench.test.ts tests/native-swarm-evaluation.test.ts tests/session-execution-profile.test.ts tests/session-permission-modes.test.ts tests/native-execution-policy.test.ts tests/host-file-permissions.test.ts tests/subagent-parent-channel.test.ts tests/subagent-parent-execution.test.ts tests/codex-disconnect.test.ts tests/read-windowing.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts --slow
$env:SP_SWARM_RUNTIME = 'node'
node --expose-gc --experimental-strip-types --test --test-concurrency=2 --test-name-pattern="disconnected members|socket reset|slow requests|outage after|Codex SSE" tests/swarm-runtime.test.ts tests/swarm-worker.test.ts tests/swarm-team.test.ts
```
