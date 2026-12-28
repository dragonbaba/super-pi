# 协调器与调查员的文件冲突

本文记录早期整批排队行为。当前对部分目标冲突的批次先返回[冲突清单](swarm-author-integration.md)，全部目标冲突时仍整批排队。

在 `2652e8918` 上，两个普通调查员的整轮读租约会阻挡独立文件修改。#630 只接通了单文件路径。在 `70c482c34` 上通过同一 CodeMode 入口对照，单文件编辑成功，四次读取后提交四项编辑的 `file_batch` 仍报两个读租约、零排队。该计数无法判断成员此刻在读哪个文件。

保留回合的回执提醒协调器核对成员范围、简报和追加任务，逐项检查源和目标。重叠或不确定就等交接并重读。实际调度仅使用已授权的原生调用绑定。编辑和写入批次共用一个排队位置，末项被两个读取占用时，最后一次释放才放行整批。其他文件仍可读取。混合批次、文件树和身份不明的目标按工具执行期串行。排队取消不推进版本，交还后只推进一次。盲审、验证和原有授权边界仍受保护。

`npm run check`、`npm run build:offline` 通过，确认 Bun AOT。下列回归 428 项通过、0 失败，跳过 5 项真实 MXC 测试及 1 项图片展示测试。使用合成模型、受控成员和会话原生文件服务，未调用在线模型。仅修改派工提示和工具调度，未修改进度或渲染热路径。

另将 `swarm-preview` 的四文件用例和辅助模块指向本次 `dist` 产物，连续三组各 8 轮全通过。每轮两个成员保持工作，依次完成四文件编辑、复制与创建、移动与删除。前两组各有一轮完整会话用时 1.87 秒、1.59 秒。第三组单独测量 24 次批量工具准入，平均 0.175 毫秒，最大 0.661 毫秒。准入时间不含文件预检与执行，无法据此判断前两组耗时波动的原因。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-preview.test.ts tests/swarm-worker.test.ts tests/native-file-service.test.ts tests/native-file-operations.test.ts tests/native-file-revisions.test.ts tests/codemode-session.test.ts tests/subagent-parent-execution.test.ts
```
