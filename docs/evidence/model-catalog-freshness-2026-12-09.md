# 模型目录时效审计

2026-12-09 将 39 份内置目录与当前生成来源比较，并用官方下架公告或公开模型 API 核对主要差异。OpenRouter、NVIDIA NIM 和 Vercel AI Gateway 的公开 API 中分别有 113、25、55 个原内置 ID 未出现。重新生成后的数字是 Super Pi 可生成的聊天模型数，受工具调用能力和元数据过滤影响。

| 范围 | 内置目录更新 |
| --- | --- |
| Anthropic、Groq、Google、Mistral | 18 → 16、7 → 4、27 → 24、42 → 33 |
| 小米 MiMo 直连、三个地区的 Token Plan | 9 → 3，地区目录各由 5 → 3；计划权限仍取决于实际地区和套餐 |
| Cloudflare Workers AI、AI Gateway | 19 → 12、69 → 64；只移除官方下架的 Workers 路由 |
| OpenRouter、NVIDIA NIM、Vercel AI Gateway | 490 → 421、36 → 12、354 → 311 |

下架依据 [Anthropic](https://platform.claude.com/docs/en/about-claude/model-deprecations) · [Groq](https://console.groq.com/docs/deprecations) · [Gemini API](https://aistudio.google.com/docs/deprecations) · [Mistral](https://docs.mistral.ai/models) · [MiMo](https://mimo.mi.com/docs/en-US/updates/deprecate) · [Cloudflare](https://developers.cloudflare.com/changelog/post/2026-11-05-planned-model-deprecations/)

已核实退役的 ID 由生成器、离线构建校验及远端缓存过滤共同约束。Mistral、MiMo 和 Cloudflare 的失效默认项已更新。未认证的公开模型目录可通过 `superpi update --models` 强制刷新。在线打开模型选择器时，成功检查的缓存期为一小时，失败保留旧目录并允许重试。定时工作流在 GitHub 默认分支每六小时重新生成候选目录并报告 ID 变化，由维护者审阅后发布。

仍有 19 份内置目录与生成候选的 ID 集合不同，其中 Copilot、Bedrock、Azure、Qwen 套餐、Fireworks、Together 和 Baseten 等可能受账户、地区、部署或产品范围影响。生成结果也可能省略有意保留的兼容模型。缺少对应账户的官方清单时，差异仅供复核。Kimi Code 的 6 个内置 ID 全部出现在官方套餐文档中。 [Kimi Code 模型 ID](https://www.kimi.com/code/docs/en/kimi-code/models.html)

隔离目录下强制刷新成功保存 38 份非空公开目录。离线重开后验证了上述 13 个 provider 的可用目录与默认 ID。类型检查、离线模型数据校验、12 个包的离线构建和 159 个定向测试通过。未发送推理请求。改动位于生成、缓存刷新和模型解析阶段，未改动渲染或流式热路径。

```powershell
node packages/ai/scripts/generate-models.ts --strict --json-only --json-output .task-tmp/model-catalog-review
node packages/ai/scripts/check-catalog-freshness.ts .task-tmp/model-catalog-review
npm run superpi -- update --models
```
