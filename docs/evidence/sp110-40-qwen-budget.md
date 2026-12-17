# SP110-40 Token Plan 推理预算

`6bac15157` 对三个 Token Plan 目录的推理开关已有支持，但仅支持开关的 Qwen 3.7 Max 选 medium 后没有发预算，Qwen 3.8 Flash 套用了 high 和 max。核对 [Pi #13023](https://github.com/earendil-works/pi/pull/13023)、[Token Plan FAQ](https://www.alibabacloud.com/help/en/model-studio/token-plan-faq)、[OpenAI 兼容请求参数](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions) 及 2026-12-17 的 [models.dev](https://models.dev/api.json) 两区域 reasoning_options。

- 生成器优先采用显式 effort 档位。支持开关的 Qwen 3.8 和 DeepSeek V4 可独立关闭，GLM 5.2、5.3 无开关时不显示 off。没有 effort 且预算有明确范围的 Qwen 3.6、3.7 使用 `thinking_budget`，不向范围未知的 Kimi 自动发送。三个内置目录共 49 条，调整推理映射 29 条，其中 11 条启用预算。逐条比较 ID、网关、价格、上下文和其他非推理字段均未变。
- OpenAI 兼容模型可在 `compat.thinkingTokenBudgetField` 指定 `thinking_budget` 或 `thinking_token_budget`。显式字段优先，原 `supportsThinkingTokenBudget` 仍用于 vLLM。使用 Qwen 格式的 vLLM 也可同时发送 effort 和 `thinking_token_budget`，下一次关闭推理两者均省略。Token Plan 不并发发送 effort 和预算。普通采样参数不能覆盖这一组字段，调用者的最终 `onPayload` 保留原有权限。
- 通过模拟 HTTP 发送边界核对 49 个条目和生成器夹具，medium 默认 8,192，响应上限 3,072 时最多 2,048，最多 1,024 时省略预算。覆盖自定义预算、关闭、互斥及无范围情形。Windows、Node 26.13.0 目录校验、类型检查、12 包离线构建、264 项定向测试通过。只改目录生成与请求准备，不改逐事件和渲染热路径。没有调用付费网关，未实测服务端计费或执行效果。

```sh
node packages/ai/scripts/check-model-data.ts
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/bedrock-*.test.ts tests/anthropic-*.test.ts tests/qwen-token-plan.test.ts tests/llama-template.test.ts tests/deepseek-thinking-history.test.ts tests/model-catalog-pricing*.test.ts tests/opencode-default-selection.test.ts tests/provider-contract/thinking-history.contract.test.ts tests/model-resolution-compat.test.ts tests/bundled-extensions.test.ts tests/model-catalog-merge.test.ts tests/model-profile.test.ts tests/model-capability-context.test.ts tests/provider-contract/model-capability-*.test.ts tests/sampling-params.test.ts tests/source-invariants.test.ts
```
