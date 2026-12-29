# 验证回填与审查交接

一次会话中，四条代跑命令均以 0 退出。协调器随后在同一段 CodeMode 脚本里读取并编辑文件，读取成功，编辑收到 `Review or blind read leases require a stable snapshot`。同一验证者在 553 毫秒后交接。协调器读取报告、重读文件后编辑成功。

在 `b7eb99f13` 上，离线用例暂停验证者读取回填结果后的最后一次响应。协调器在第 4 次请求调用 `verify` 后继续推理，普通与拒绝输入场景到了第 6 次，Build 场景到了第 9 次。首次回填原本只安排稍后的通知，协调器仍可提前发出编辑。

现在首次回填后使用现有的非阻塞回合交还机制。已有待办或无法唤醒时保留当前回合。重复查询不会再申请交还或执行命令。正常回执给出交还状态，已回填的阻断结果保留错误。稳定审查期间的用户插话和事件带有只读提醒。写入保护仍覆盖后端清理，不在审查期间挂起编辑或自动重放脚本。

修复后，受控审查期间协调器停在第 4 次请求。Build 交接后读取报告，同一段 CodeMode 脚本的 `read` 和 `edit` 都成功，文件内容更新，旧验证结果变为 `stale`。重复查询未增加执行次数。测试使用合成协调器、本机模拟模型服务、编译后的成员、真实临时文件和本地命令，未请求在线模型。

本机类型检查通过，离线构建完成 11 个包和 5 个 AOT 适配器。Bun 提示 `debug` 的可选依赖 `supports-color` 未解析。以下 9 个文件通过 483 项，跳过真实 MXC 和图片展示各 1 项。热路径检查通过 140 项。变更只涉及控制调用、交接和用户消息准备，未改动逐事件、增量或渲染热路径，未跑分配基准。

另将 `swarm-preview.test.ts` 和四份辅助模块的 coding-agent、ai、tui 源码导入改指本机构建的 `dist`，在临时副本执行普通验证、拒绝输入、Build 读写、待办优先、无唤醒通道和盲审清理，5 轮共 30 项通过。

```powershell
$env:SP_SWARM_RUNTIME = 'bun-aot'
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-admission.test.ts tests/swarm-host.test.ts tests/swarm-preview.test.ts tests/swarm-team.test.ts tests/swarm-runtime.test.ts tests/swarm-worker.test.ts tests/codemode-session.test.ts tests/custom-message-ordering.test.ts tests/agent-settled-aborted.test.ts
npm run test:hot
```
