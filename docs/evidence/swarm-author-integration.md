# 共享作者工作时的协调器编辑

在 `d5f21bafd` 的本机 AOT 会话中，8 名共享作者、1 名调查员和 1 名验证者接单后，追加消息让协调器在作者交接前恢复工作。CodeMode 调用三项编辑的 `file_batch` 预检时收到 `Authors are working`，该脚本未发起正式写入。离线复现表明，即使作者没有占用任何文件，原调度也会按整轮租约拒绝预检。仅有调查员时，成功的原生预检还会推进工作区版本。修复前三项调度回归均失败。

协调器使用原生授权绑定的文件与预检标识。组批前先排除已分配和归属不明的文件。旧逻辑下，部分目标被占用时整批进入队列。现在只有原本要排队的纯编辑或写入批次才额外检查每一项。部分目标冲突时，在执行前列出序号、目标文件和占用类型。清单过长时提示省略数量。单文件和全部目标冲突的批次仍排队。

排队中的审查员不会挡住独立操作。最后一名作者先交接时，审查继续等批次释放。预检、部分冲突和排队取消不推进版本，正式写入释放时推进一次。追加消息送达时根据在途分工生成隐藏提醒，交接后不再追加，系统提示不变。详见[共享工作区读写屏障](../native-swarm-design.md#42-共享工作区读写屏障)。

本地候选在隔离目录完成类型检查和离线构建，11 个包全部成功。下列回归通过 652 项，失败 0 项，跳过 5 项真实 MXC 测试和 1 项图片展示测试。热路径检查通过 140 项。修改限于用户消息入模前的准备和工具准入，未改动逐事件、增量或渲染路径，未做分配基准测试。

使用合成模型与受控成员，原生文件服务实际读写临时文件。将三项新增会话用例及其辅助模块指向隔离构建的 `dist`，各重复 8 轮，24 次均通过。未调用在线模型，未更新本机 AOT。

- 三文件批次只有第 2 项被占用时，预检和正式写入都返回 `SWARM_BATCH_CONFLICT` 并指出第 2 项，三个目标均未创建。单独提交第 1、3 项成功，作者仍持有第 2 项。
- 独立三文件预检和提交总共推进一次版本。
- 同文件用例在排队期间写入新版本且保留待替换的原文，旧编辑被拒绝，作者的新内容保持不变。

```powershell
npm run check
$env:SP_SWARM_RUNTIME = 'node'
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/swarm-admission.test.ts tests/swarm-host.test.ts tests/swarm-panel.test.ts tests/swarm-preview.test.ts tests/swarm-runtime.test.ts tests/swarm-team.test.ts tests/swarm-worker.test.ts tests/worker-dock.test.ts tests/native-file-service.test.ts tests/native-file-operations.test.ts tests/native-file-revisions.test.ts tests/codemode-session.test.ts tests/subagent-parent-execution.test.ts tests/custom-message-ordering.test.ts tests/agent-settled-aborted.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
npm run test:hot
```
