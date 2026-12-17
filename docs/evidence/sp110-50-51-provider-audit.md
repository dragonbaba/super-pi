# SP110-50–51 · 提供商元数据与旧清单复核

核对上游 `5247176a` 和本地 `77994e88d`，使用实际入口和当前随包模型数据。

| 来源 | 本地复核与处置 |
| --- | --- |
| a777bd5f | OpenAI Codex 的浏览器选项此前只有标签。第二项作为默认值时 TUI 回车仍选择第一项。新增 `AuthPrompt.default`，按唯一 ID 预选，保留显式确认和取消。AI 包 CLI 空输入接受有效默认值。上游 `catchOAuthRedirectInApp` 实际仅 Radius 调用，按 [1.10 计划](../upstream-pi-1.10.0-implementation-plan.md) 排除 Radius 和 p4。 |
| 05ef087b | `McpOAuth` 构造时接收 fetch，`authorize` 用同一 `createOAuthFetch` 处理发现、首次认证、回调换码和刷新。登录、重开、刷新、取消、回调测试通过。 |
| 55477557 | 上游移除的修正依赖其目录。当前打包的 Baseten GLM-5.2-Fast、GitHub Copilot claude-fable-5 与 kimi-k3、OpenAI gpt-5-pro、Vertex gemini-2.5-flash 仍在列。Fireworks 退役的三条 DeepSeek ID 在本地无需专门删除。保留本地基于各源的生成规则。 |
| c2a95128 | 新入口 `@super-pi/ai/providers/model-data-generated-at` 只加载入口和 `.manifest.json`，旧 `providers/all` 重导出同一函数。保留各提供商的独立时间及全局回退。 |
| ad224e73 | 共用 `getPiUserAgent` 的推理请求末尾增加固定 `super-pi` 产品标识，保留显式请求头和独立的 Codex、Copilot、管理请求规则。本地无上游整套 ClientIdentity 层。 |
| #13015 | Anthropic 订阅 OAuth 按原边界停用。原生 API key 消息保留工具名 `read`，无订阅客户端标识。 |
| [1.9 计划](../upstream-pi-1.9.0-implementation-plan.md) | 重跑包过滤与更新、回调、键位、扩展 hook、llama.cpp 选模和 draft、MCP 直连边界。保留此前[固定 CodeMode 说明的配对结论](pi190-codemode-prompt.md)，以及默认 CodeMode 传递特殊键的方案。未重测付费模型的直接声明。Google AI Ultra 仍缺本应用获批客户端和实际订阅验证。 |

`npm run check`、`npm run build:offline`（12/12）和 440 个定向测试通过。小范围复跑 `node --test tests/provider-metadata.test.ts tests/anthropic-subscription-boundary.test.ts tests/mcp-oauth.test.ts`。登录测试在选择方法时终止，未访问真实授权服务。变更位于登录交互建立、目录导入和一次性请求头设置，未改逐帧和逐增量热路径。已跑源码约束，跳过分配基准。
