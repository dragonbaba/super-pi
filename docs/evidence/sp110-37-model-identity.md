# SP110-37 会话模型身份

`76d6f4013` 的 `setModel`、两条轮换路径和注册表更新已重建提示，但构造器缺少模型信息。离线 SDK 复现命令上下文的 `getSystemPromptOptions().model` 为 `undefined`。对照 [#12969](https://github.com/earendil-works/pi/pull/12969) 和 [ab248388](https://github.com/earendil-works/pi/commit/ab248388)。

会话只传入所选模型的 `id`、`name` 和 `provider` 快照。原生默认和自定义提示在工作目录前加入 `<model>`，名称等于 ID 时省略重复字段。对目录元数据中的 XML 字符转义，控制符和换行合并为空格。不传模型的独立构造器维持原字节。动态指令沿用 v1 五段协议，模型身份随 cwd 保留。

扩展可从 `before_agent_start.systemPromptOptions.model` 或命令上下文读取。模型切换后重新获取选项，已发出的事件保留其快照。扩展在回调内选择模型时，后续处理器和请求使用新身份。对保留完整原生模型和目录段的扩展附加文本，只在切换时替换唯一命中的原生段。完全替换、手工改写或重复原生段由扩展自行维护，宿主不猜测归属，不重放回调。

Windows、Node 26.13.0 通过类型检查、12 包离线构建、458 项定向测试，另 1 项真实媒体测试未启用。离线 SDK 验证切换、轮换、回调内和最后一个处理器切换，回到原模型时发送的完整前缀逐字恢复。真实动态指令入口验证相同模型连续两轮复用同一构造结果，前缀可复现。仅改提示重建、请求准备和模型切换，不改逐事件、逐帧热路径。未验证线上缓存命中率或 Qwen 推理质量。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/prefix-*.test.ts tests/tool-prefix-*.test.ts tests/prompt-composition.test.ts tests/dynamic-instructions.test.ts tests/model-capability-context.test.ts tests/codemode-session.test.ts tests/pi087-request-history.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/auto-compaction-percentage.test.ts tests/github-review-regressions.test.ts tests/source-invariants.test.ts
```
