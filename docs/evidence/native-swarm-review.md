# Native Swarm 设计复核与离线证据

2026-12-20，Windows x64，Node 26.13.0。复核对象为 `f5da723ef` 加后台显示、历史、渲染和搜索修复，生产代码对应 #560–563 合入后的 `4c74c2af0`。这里只测已有生产路径，`swarm` 和 `board_post` 是模拟工具名。[设计契约](../native-swarm-design.md)和[评测规程](../native-swarm-evaluation.md)描述目标。未启动产品实现、外部模型评测或两种 Worker 的性能比较。

## 四项结论

| 问题 | 本轮实测和源码依据 | 设计修订 |
| --- | --- | --- |
| 成功控制卡片能否自动隐藏 | [ToolExecutionComponent](../../packages/coding-agent/src/modes/interactive/components/tool-execution.ts) 在 120 列、默认呈现、后台启动参数和 `backgroundCount=1` 情况下，`tasks` 和 `subagent` 启动/成功均为 0 行，`swarm` 和 `board_post` 各为 9/10 行。四个名称的失败回执均可见。模拟 `swarm-completion` 未命中[完成类型](../../packages/coding-agent/src/core/tasks/managed-tasks.ts) | 宿主绑定真实定义和分发身份，成功控制与错误分流。私有弱表不能跨进程持久化，另存宿主裁决，覆盖实时、展开和恢复 |
| 两个不同目录可否并发 | [调度器](../../packages/coding-agent/src/core/tasks/scheduler.ts) 中父路由的两个同级目录读读允许、写读与写写均拒绝，串行接纳，释放后预留数为 0。父路由后台写入也被拒绝 | 加读写屏障。先失效再变更，按稳定输入、授权代次和工作区版本联合验收。单纯在回合结束加一不能覆盖外部编辑 |
| 消息转换是否足够 | [转换器](../../packages/ai/src/api/transform-messages.ts) 的合成样例中，同路由保留思考块和工具签名，改模型 ID 后移除。跨供应商目标清除文本、工具和推理签名相关字段。仅提供归一化回调时样例 ID 同步变化。缺失结果生成错误占位，单独输入的工具结果仍被保留 | 原始执行账本先行，不能用补齐后的历史证明工具完成。隔离每名成员的路由和远端状态，先撤销再等待清理。此项未做在线切模 |
| Ultra 能否与 Swarm 组合 | [请求构造](../../packages/ai/src/api/openai-codex-responses.ts) 的五种立即工具组合均为 `xhigh`。`subagent+subagent_tasks`、`swarm+subagent`、`subagent` 有本步提示，`swarm`、`swarm+subagent_tasks` 无提示。另有现成测试覆盖最终载荷可见性变化 | 复用当前推理行为。宿主仍需控制最终暴露、延迟发现、实际分派和恢复，不能仅凭保存工具名数组宣称无损切换 |

### 授权、生命周期与历史

- [授权预检](../../packages/coding-agent/src/core/files/native-delegation.ts) 对 `swarm` 未生成原生委派，现有父工具身份判定也不识别这个新名称。未知角色被现有批次预检拒绝。四种模式样例 `host-write / host-auto / read-only / sandbox-write` 下，`allowMutation=false` 时测试角色的 Bash、PowerShell 和写工具全部被过滤。
- 在既有[只读命令分类](../../packages/coding-agent/src/core/shell-policy/readonly-command.ts)中，`git log`、`git diff`、`git blame README.md` 通过，`npm test`、`npm run check`、`npm run build:offline` 不通过。本项仅调用分类器，未执行这些命令。
- [执行边界](../../packages/coding-agent/src/core/execution-boundary.ts) 在 `transition` 返回时旧信号已中止、旧代次不可用，服务回调尚未运行。下一个微任务开始撤销和排空，成功后才发布。注入排空失败后发布次数为 0，接纳保持关闭。[交互关闭路径](../../packages/coding-agent/src/modes/interactive/interactive-mode.ts) 在信号退出时可跳过 `session_before_shutdown` 确认。
- [现有检查点](../../packages/coding-agent/src/core/tasks/checkpoints.ts) 的合成输入只保存纯文本和工具调用字段，移除思考块和签名。[当前记账记录](../../packages/coding-agent/src/core/session-manager.ts) 有来源、provider、model、usage 和可选 note，缺少稳定成员 ID。
- 核对两个修复前 Git 树与五处历史源码。按评测规程分别从 H1 或 H2 重建五个独立对照，变动文件数依次为 12、1、19、5、14，均未带入未来测试和说明。原始复现见[后台显示](background-task-display.md)、[三项性能修复](history-render-search-performance.md)和[父端执行](subagent-permission-inheritance.md)。本轮未重新执行历史旧版全套夹具，未把既有测试结果计入本轮。

## 复测

在仓库根目录、已有匹配的离线构建上运行。为每批子进程把 `TMP`、`TEMP`、`TMPDIR` 指向当前任务独立的 `.task-tmp` 子目录，设 `SP_OFFLINE=1`。第一批 137/137，第二批 188 通过、5 跳过。两批共 20 个文件，330 项、325 通过、0 失败。跳过 1 个 POSIX 进程组用例及 4 个需显式启用的真实 MXC 场景。文档改动未触及生产热路径，本轮未重建、未重跑全仓或采样分配基准。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=3 tests/astra-ultra.test.ts tests/codex-request-body.test.ts tests/provider-contract/thinking-history.contract.test.ts tests/provider-contract/model-capability-authority.contract.test.ts tests/tui-tool-leaf-closeout.test.ts tests/compaction-request-epoch.test.ts tests/alpha-shutdown-deferred.test.ts tests/tool-selection.test.ts tests/tui-retained-transcript.test.ts tests/subagent-hot-paths.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=3 tests/astra-continuation.test.ts tests/compaction-request-boundary.test.ts tests/tool-result-presentation-ui.test.ts tests/custom-message-ordering.test.ts tests/tui-frame-hot-paths.test.ts tests/codemode-tree.test.ts tests/native-execution-policy.test.ts tests/subagent-parent-execution.test.ts tests/subagent-management.test.ts tests/grep-display-path.test.ts
```

以上为仓库回归。四项补充探针是内存调用，以下是可复查关键断言的最小示例。用同样的离线环境，把代码传给 `node --input-type=module --experimental-strip-types -`。不发送网络请求。

```js
import assert from "node:assert/strict";
import { Type } from "typebox";
import { InMemoryCredentialStore } from "./packages/ai/src/auth/credential-store.ts";
import { ModelRuntime } from "./packages/coding-agent/src/core/model-runtime.ts";
import { buildOpenAICodexRequestBody } from "./packages/ai/src/api/openai-codex-responses.ts";
import { transformMessages } from "./packages/ai/src/api/transform-messages.ts";
import { SubagentScheduler } from "./packages/coding-agent/src/core/tasks/scheduler.ts";
import { ToolExecutionComponent } from "./packages/coding-agent/src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "./packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme("dark");
for (const name of ["tasks", "subagent", "swarm", "board_post"]) {
  const row = new ToolExecutionComponent(name, "call", { action: "spawn", background: true },
    {}, undefined, { requestRender() {} }, process.cwd());
  const before = row.render(120).length;
  row.updateResult({ content: [{ type: "text", text: "fixture-receipt" }], details: { backgroundCount: 1 } });
  const after = row.render(120).length;
  assert.deepEqual([before, after], name === "tasks" || name === "subagent" ? [0, 0] : [9, 10]);
  console.log(name, before, after);
  row.updateResult({ content: [{ type: "text", text: "fixture-failure" }], isError: true }, false, true);
  assert.match(row.render(120).join("\n"), /fixture-failure/);
}
const scheduler = new SubagentScheduler({ maxConcurrent: 4, maxTasks: 10 });
const a = { sharedParentScope: true, canonicalCwd: process.cwd() + "/packages", allowMutation: true };
const b = { ...a, canonicalCwd: process.cwd() + "/scripts", allowMutation: false };
assert.throws(() => scheduler.reserve([a, b]), /overlapping/);
assert.throws(() => scheduler.reserve([a, { ...b, allowMutation: true }]), /overlapping/);
scheduler.reserve([{ ...a, allowMutation: false }, b]).release();
scheduler.reserve([a, b], "chain").release();
assert.equal(scheduler.reserved, 0);
scheduler.dispose();

const rt = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
const model = rt.getModel("openai-codex", "gpt-6.3-astra");
const call = { role: "assistant", api: "google-generative-ai", provider: "google", model: "fixture",
  timestamp: 1, stopReason: "toolUse", content: [{ type: "thinking", thinking: "fixture", thinkingSignature: "s" },
    { type: "toolCall", id: "c", name: "read", arguments: {}, thoughtSignature: "s" }] };
const [msg, missing] = transformMessages([call], model);
assert.equal(msg.content.length, 1);
assert.equal(msg.content[0].thoughtSignature, undefined);
assert.equal(missing.isError, true);
assert.equal(transformMessages([missing], model).length, 1);
for (const names of [["subagent", "subagent_tasks"], ["swarm"], ["swarm", "subagent_tasks"],
                     ["swarm", "subagent"], ["subagent"]]) {
  const tools = names.map(name => ({ name, description: "test", parameters: Type.Object({}) }));
  const body = buildOpenAICodexRequestBody(model, { systemPrompt: "stable", tools,
    messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { codexMode: "ultra" }, "fixture");
  assert.equal(body.reasoning.effort, "xhigh");
  assert.equal(JSON.stringify(body.input).includes("ultra_mode"), names.includes("subagent"));
}
await rt.dispose();
```
