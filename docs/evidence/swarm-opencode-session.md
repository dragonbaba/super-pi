# Swarm 供应商请求验证

2026-12-27，Windows x64，Node 26.13.0，基线 `6c4c43d423` 加本地修复。测试使用合成任务、模拟凭据和本地 HTTP 服务，未请求线上模型。测试范围限于 Swarm 已支持的五种 API。

## OpenCode 会话连续性

[OpenCode Go](https://opencode.ai/docs/console/go/#where-can-i-use-it) 要求每个对话使用稳定的 `x-opencode-session`。主会话通过 SDK 补齐该头。Swarm 的独立进程直接调用适配器，原先只收到鉴权结果，因而可能在首轮收到 `missing_session_id`。宿主现在复用相同的会话头生成逻辑，在每次授权检查通过后将成员的会话头与当前鉴权头合并。

| 本地接收端 | 修复前 | 修复后 |
| --- | --- | --- |
| OpenCode Go · DeepSeek · Chat Completions | 首轮和工具续轮均缺头 | 2/2 匹配派工回执中的同一成员 ID |
| OpenCode Go · Muse · Responses | 首轮缺头 | 1/1 匹配另一成员 ID |
| 普通 OpenAI · Responses | 无 OpenCode 专用头 | 仍无专用头 |

三个成员均保留自定义鉴权头。独立的宿主测试验证休眠后重新授权仍使用原 ID、更新的显式请求头优先、旧授权失效。另用主会话 SDK 对两种接口各发送两次本地请求，4/4 匹配各自的主会话 ID。

## 其他供应商与扩展

在已补齐 OpenCode 会话头的版本上，主会话与独立成员分别请求同一本地服务。临时对照覆盖 36 家供应商的 49 个代表组合，核对请求路径、模型或部署名、鉴权、会话标识与自定义头。Bun AOT、Node 两种工作进程各有 44/49 一致。统一请求准备后两者均为 49/49，每轮接收 98 个请求。另一次移除测试头、拒绝未解析地址的 Bun AOT 对照也通过 49/49。

| 项目 | 原有差异 | 修复与验证 |
| --- | --- | --- |
| Cloudflare Workers AI、AI Gateway | 4 条路由仍携带账户或网关占位符 | 宿主复用 Cloudflare 路径解析，4/4 匹配主会话 |
| Azure Chat Completions | 环境配置的地址缺失，指定地址后又丢失部署名映射 | 只交付解析后的地址与本模型部署名。首轮与工具续轮分别命中两个指定部署，拒绝覆盖已绑定地址 |
| GitHub Copilot | 动态账户地址被统一拒绝 | 仅在宿主授权阶段使用模拟 OAuth 复验。个人、Business、Enterprise、指定企业域通过，其他域、附加路径和自定义路由替换被拒绝 |
| OpenRouter、NVIDIA | 启用遥测时缺少归属头 | 复用主会话的默认值和开关，验证显式覆盖、删除与关闭遥测 |
| 扩展 | 成员绕过 `before_provider_headers` | 17/17 组带测试扩展的本地对照匹配，成员的模型和请求用途正确。授权失效阻止后续回调与发送 |

52 个相关测试文件共 1,016 项通过，含 Windows MXC 本地执行。临时全目录对照与下列长期回归分开统计。下列命令在仓库根目录复验关键回归。

```powershell
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-name-pattern="cold grant|stable OpenCode|Cloudflare paths|Copilot OAuth|Swarm provider headers|Swarm endpoint" tests/swarm-host.test.ts tests/swarm-preview.test.ts
```
