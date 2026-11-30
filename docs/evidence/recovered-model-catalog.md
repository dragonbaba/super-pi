# 离线模型目录恢复

在 `8f2419249` 上，静态目录缺少先前本地快照中出现的部分模型，例如 Copilot 的 `claude-opus-5.5` 和 Bedrock 的 `openai.gpt-6.2-astra`。按供应商和模型 ID 对照保存前后的快照、当前主分支，以及 2026-11-29 用当前生成器严格生成的目录。

从现行来源恢复 559 个仍列出的新增条目。325 个原有条目在主分支上仍等于旧基线，且快照与本次生成的完整记录相同，一并更新。32 个供应商分片有变化。全部 1,317 个原有 ID 保留，其中 992 条记录保持原值。使用现行生成器的适配器和端点，重新计算清单哈希。

在离线构建的 `@super-pi/ai` 静态目录逐条验证了 884 个变更条目与严格生成结果一致，包含 API、端点、价格和限制。类型检查、12 个包的离线构建和 69 项目录、定价与能力回归通过。验证范围为目录与构建产物，供应商账号的模型权限和在线调用需单独验证。

OpenRouter 三个新增路由的负费率占位符曾使 1,000 个输入和 100 个输出 token 的估算为 -1,100 美元。供应商在加载目录时将负输入或输出费率标记为价格未知，计算费用为零。正常计价及免费模型沿用原行为。复测用 `node --import tsx --test tests/model-cost-accounting.test.ts`。修改位于静态数据及供应商加载阶段，未触及请求或流式处理热路径。

本地复核用 `node packages/ai/scripts/check-model-data.ts` 和 `npm run build:offline`。定向测试用 `node --import tsx --test tests/model-catalog-pricing.test.ts tests/model-catalog-pricing-runtime.test.ts tests/provider-catalog-profile.test.ts tests/haiku-55.test.ts`。
