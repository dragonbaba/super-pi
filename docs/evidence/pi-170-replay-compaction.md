# Pi 1.7 对照：工具回放和压缩边界

基线为 `17c1bd22f`。当前阶段覆盖完整请求回放、误触发压缩和压缩后恢复。后续依次处理支持模型的思考强度变更，以及 Codex SSE、RPC 和终端粘贴的分块扫描。Anthropic threads、自定义代理缓存键和付费保温分别涉及传输及成本策略，需独立评估。

- Responses 普通和自定义工具调用在回放时携带与服务端完成项一致的 `status: "completed"`，保留原有 ID、namespace、参数和结果配对。失败与中止消息遵循既有过滤。响应完成时只统计服务端实际报告的 reasoning removal，跳过正常的 `turn_boundary`，诊断中仅存前缀不匹配和其他原因的计数。普通 delta 沿用原路径。参考 [Pi 工具回放修复](https://github.com/earendil-works/pi/commit/69a69934)。
- 原分类器对 `plugin_request_too_large` 返回真。现在匹配完整错误码；离线 SDK 用例验证一次普通请求、零摘要、零压缩，保留真正超限的恢复路径。
- 原实现无法恢复压缩后的 150,000 项尾部。现在从当前分支末尾定位最近压缩点，循环追加条目，省去尾部数组副本和函数参数展开。回归核对 150,001 项的数量、顺序和对象身份。

## 验证

类型检查、离线构建和相关 113 项测试通过，包含分配源码约束、三个 Responses 适配器的回放、同模型与跨模型 ID、普通与自定义工具、完整响应与未完成调用。命令为 `node --import tsx --test tests/allocation-cleanup-hot-paths.test.ts tests/compaction-tail-policy.test.ts tests/overflow-provider-boundary.test.ts tests/provider-contract/upstream-v1-compatibility.contract.test.ts tests/provider-contract/responses-reasoning-replay.contract.test.ts tests/provider-contract/responses-terminal-tool-calls.contract.test.ts`。

同机 Windows Node 26.13.0 的 Responses 离线回放基准使用同一脚本分别加载前后构建的适配器。每组 32 次请求、每次 32 个 reasoning 项、74,821 个请求字节；每请求采样分配 373,285 → 379,497 字节，p50 0.562 → 0.580 ms，p95 0.865 → 0.883 ms，采样点堆 15,889,816 → 19,566,584 字节。主要分配位置是历史转换、夹具解析和 SDK 编码。两侧四次受控 GC 后均无被跟踪的上下文引用存活。运行 `node --expose-gc scripts/bench/responses-replay.ts` 可复测当前源码。这个普通请求基准没有模拟服务端缓存命中；回放字段与异常完成诊断由上面的定向回归覆盖。
