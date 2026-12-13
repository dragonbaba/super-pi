# GPT-6.3 Astra 订阅与 API 目录验证

离线解析 `openai-codex/gpt-6.3-astra` 时，旧目录进入未知模型回退，工具调用和续接关闭，上下文仅 32,768。新增回归在修复前因模型缺失失败。

按官方 Codex 目录的默认上下文 272,000 更新生成器与离线分片。输出上限与分层价格参考 [OpenAI 模型资料](https://developers.openai.com/api/docs/models/gpt-6.3-astra)。编译后重新加载已有旧快照，显式选择成功，文本与图片、工具、推理、隐式缓存、WebSocket 续接及远程压缩能力均已声明。默认仍为 6.2 Sol。没有改动请求或流式热路径。

原订阅目录通过 143 项定向测试。[订阅合成对照与长会话离线回归](codex-cacheable-instructions.md)单独记录指令缓存、压缩和续接。

补测发现离线目录缺少 `openai/gpt-6.3-astra`，订阅目录也未记录[可配置上限](https://learn.chatgpt.com/docs/models?surface=cli)。现将订阅的 272,000 默认值与 872,000 上限分列，独立提供 1,050,000 上下文的 API 目录项。两条路由共用标准价和超过 272,000 输入后整次请求适用的长上下文价。按每百万 token 的美元价格，输入、输出、缓存读取及 30 分钟写入分别为 8/40/0.4/10 和 16/60/0.8/20。订阅侧数字仅用于估算。

[Codex 目录](https://github.com/openai/codex/blob/48056df0e4609ead93c7224c0a0d15f8aa107ecb/codex-rs/models-manager/models.json)和 API 公布的音频输入保留在 `publishedLimits` 中。本次目录验证时消息结构只支持文本和图片，未用 API 密钥发送请求，未实测满窗口或音频。后续的[音频请求验证](astra-audio-requests.md)单独记录发送能力与 RPC 限制。

新增的两项回归在修复前失败。更新目录后，目录完整性、类型检查、12 个包的离线构建和 190 项定向测试通过，覆盖双登录歧义、单登录选择、显式窗口覆盖、模式边界、缓存标志与分层费率。

```powershell
npm run check:model-data --workspace @super-pi/ai
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=2 tests/model-resolution-compat.test.ts tests/model-catalog-merge.test.ts tests/model-catalog-pricing.test.ts tests/model-catalog-pricing-runtime.test.ts tests/model-profile.test.ts tests/provider-catalog-profile.test.ts tests/provider-contract/openai-service-tier-pricing.contract.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts tests/provider-contract/mid-conversation-effort.contract.test.ts tests/codex-request-body.test.ts
```
