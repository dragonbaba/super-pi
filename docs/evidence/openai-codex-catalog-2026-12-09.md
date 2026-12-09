# OpenAI Codex 订阅模型目录

Super Pi 离线包仍列出四个已从 ChatGPT 登录版 Codex 退役的模型。原内置数据和模型恢复默认项引用了旧 ID，远端快照合并后它们依然可见。Spark 于 2026-09-14 退役，GPT-5.4 和 GPT-5.4 mini 于 2026-08-31 退役，GPT-5.5 于 2026-10-14 宣布退役。 [Codex 模型](https://learn.chatgpt.com/docs/models?surface=cli) · [OpenAI 模型发布记录](https://help.openai.com/en/articles/9624314-model-release-notes)

本机 ChatGPT OAuth 的官方 Codex 模型请求返回 HTTP 200。共享和离线目录按其八个可选 ID 更新，默认采用 `gpt-6.2-sol`。GPT-5.6 Sol 和 Terra 在实测账号的选择器中标为隐藏。官方公布的退役目标日期为 2026-12-23，访问资格仍以账号为准。旧缓存和新的共享快照均会过滤退役和隐藏项。API Key 使用的 `openai` 目录遵循独立生命周期。

SDK 可用目录和 CLI 离线列表均已复核，八个 ID 及默认上下文窗口与本次官方查询一致。离线构建、类型检查、生成数据校验、132 项定向测试均通过。官方查询只读取模型列表。此次修改位于目录生成、刷新与解析阶段，未修改热路径。

```powershell
node packages/ai/scripts/check-model-data.ts
node --import tsx --test tests/model-resolution-compat.test.ts tests/model-catalog-merge.test.ts tests/model-catalog-pricing.test.ts tests/model-profile.test.ts tests/provider-catalog-profile.test.ts tests/provider-contract/openai-service-tier-pricing.contract.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts
node scripts/superpi.mjs --offline --list-models openai-codex
```
