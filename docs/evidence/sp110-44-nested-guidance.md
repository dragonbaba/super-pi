# SP110-44 嵌套工具的直接调用提示

对照 `c97567e5` 和 `9ea237faa`，Super Pi 已在 `prepareToolCall` 按活动工具的 `modelExposure` 拒绝直接误调。未就绪、停用和重新加载中的名字均返回普通未找到。独立 Agent 只装入嵌套工具时，原提示仍建议使用未提供的 CodeMode。

仅在顶层误调的失败分支检查当轮是否声明可直接调用的 CodeMode 编排入口。存在时给出带 `await` 的准确属性名示例，缺席时仅提示选择当轮工具。不查询隐藏注册表，不引入通用扩展错误回调。参见[调用说明](../codemode.md)。

真实 AgentSession 配合离线模型依次直接调用加载中、激活、停用、重载中、重新激活的同名工具。五次调用均零执行，三次未找到，两次给出提示，未暴露描述。随后明确执行脚本只调用一次。独立 Agent 未声明入口时不再出现 CodeMode 建议。Windows 类型检查和 12 包离线构建通过，348 个测试通过，实时媒体用例跳过。只改误调诊断，未改事件、进度或渲染热路径，跳过分配基准。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/pending-namespaces.test.ts tests/codemode-session.test.ts tests/codemode-hot-paths.test.ts tests/codemode-guardrails.test.ts tests/incremental-tool-arguments.test.ts tests/nested-tool-dispatch.test.ts tests/mcp-background-activation.test.ts tests/mcp-host-*.test.ts tests/extension-delivery.test.ts tests/bundled-extensions.test.ts tests/source-invariants.test.ts
```
