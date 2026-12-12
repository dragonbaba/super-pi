# GPT-6.3 Astra 订阅目录验证

离线解析 `openai-codex/gpt-6.3-astra` 时，旧目录进入未知模型回退，工具调用和续接关闭，上下文仅 32,768。新增回归在修复前因模型缺失失败。

按官方 Codex 目录的默认上下文 272,000 更新生成器与离线分片。输出上限与分层价格参考 [OpenAI 模型资料](https://developers.openai.com/api/docs/models/gpt-6.3-astra)。编译后重新加载已有旧快照，显式选择成功，文本与图片、工具、推理、隐式缓存、WebSocket 续接及远程压缩能力均已声明。默认仍为 6.2 Sol。没有改动请求或流式热路径。

类型检查、12 个包的离线构建和 143 项定向测试通过。后续[订阅在线合成对照与长会话离线回归](codex-cacheable-instructions.md)单独验证指令缓存、压缩和续接。

```powershell
npm run build:offline
node --test tests/model-resolution-compat.test.ts tests/model-catalog-merge.test.ts tests/model-catalog-pricing.test.ts tests/model-profile.test.ts tests/provider-catalog-profile.test.ts tests/provider-contract/openai-service-tier-pricing.contract.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts tests/provider-contract/mid-conversation-effort.contract.test.ts
```
