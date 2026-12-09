# DeepSeek 与 OpenCode 模型目录

旧离线包内置 41 个 Go 模型和 95 个 Zen 模型。远程目录刷新会把已下架的内置 ID 保留在列表中，旧缓存也能补回过期条目。DeepSeek Flash 仍以旧别名发布，缺少当前模型的图片输入能力。

2026-12-09 按三个官方 `/models` 接口复核。DeepSeek 返回 2 个直连模型，Go 返回 31 个支持工具调用的聊天模型，Zen 返回 74 个符合条件的付费聊天模型。此次 Go 移除 18 个旧条目并新增 8 个，Zen 移除 26 个旧条目并新增 5 个。Zen 的剔除范围包括仅限 OpenCode 客户端的免费模型。 [DeepSeek 模型 API](https://api-docs.deepseek.com/api/list-models/) · [Go 模型目录](https://opencode.ai/docs/console/go/#models) · [Zen 模型目录](https://opencode.ai/docs/console/models/#model-list)

OpenCode 生成器按官方目录选择条目和请求路由。三个 provider 运行时优先使用较新的完整远程快照，离线使用新包或可用的较新缓存。DeepSeek 直连保留 Chat Completions，旧 Flash 别名用于恢复和显式选择时会解析到当前 ID。Azure Foundry 的独立模型参数已通过回归检查。

`npm run check`、`node packages/ai/scripts/check-model-data.ts`、`npm run build:offline` 和 152 个定向测试通过。使用本机配置启动离线 CLI 后，Go 列出 31 个条目，DeepSeek 列出 2 个条目。三份本机运行时目录与当次 HTTP 200 返回的对应官方模型 ID 集合完全相同。DeepSeek 只读取模型列表，本次没有发送推理请求。目录生成、刷新和配置迁移均在请求或会话初始化阶段，本次无渲染和流处理热路径改动。

目录、旧缓存、模型解析及推理回放的定向复跑入口

```powershell
node --import tsx --test tests/model-catalog-merge.test.ts tests/model-catalog-pricing.test.ts tests/model-catalog-pricing-runtime.test.ts tests/deepseek-thinking-history.test.ts tests/opencode-default-selection.test.ts tests/model-only-credential.test.ts tests/provider-aware-policy-config.test.ts tests/model-resolution-compat.test.ts tests/provider-catalog-profile.test.ts tests/cloudflare-model-ids.test.ts tests/together-models.test.ts tests/moonshot-cache-pricing.test.ts tests/azure-foundry.test.ts
node --import tsx --test --test-name-pattern 'manifest-loaded compaction packages preserve selection and configuration in either order' tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
```
