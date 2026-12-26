# Codex Astra 与 Sol 的指令缓存

从 GPT-6.2 起，顶层 `instructions` 位于缓存断点之后。官方 Codex 路由的 6.2 Astra、6.2 Sol 和 6.3 Astra 在支持推理与 developer 角色时将会话指令发送为首条 developer 消息，顶层保留简短默认指令。旧模型、自定义端点及显式关闭 developer 角色的配置继续使用顶层字段。[OpenAI 缓存指南](https://developers.openai.com/api/docs/guides/prompt-caching)

## GPT-6.3 Astra

以下 #437 的线上数字属于历史报告。本地保留了探测脚本，缺少当时逐轮响应的用量记录，无法独立复核原始返回。后续[带随机回显的 Persistent 续接和 Ultra 委派](astra-thinking-modes.md)保留了可核对的脱敏计数。两组负载和思考模式不同，不能用后续结果补证本次 low 对照。

320 行固定合成词表的顶层指令组在第 2、3 轮未缓存输入为 4,215、4,234，读取缓存均为 0。新构建使用订阅版内置模型、low 和独立会话，直接通过编译后的传输适配器发送。首轮 4,206 未缓存，第二轮 129 未缓存、4,096 缓存读取。随后通过同一 WebSocket 的 previous_response_id 原生压缩，使用返回的压缩项续接，第三轮 217 未缓存、4,096 缓存读取。三次均回复 READY，输出各 5 token。此次短对照未测多小时保留。

指令放置仅在请求构造时选择。离线发送基准的通用计量组前后各 32 请求，WS 全量和增量分别为 524,690 和 343 字节，采样分配 3.30 / 3.29 MB 每请求，配对耗时中位数 4.77 / 4.39 ms，堆峰值 55.79 / 55.81 MB。主要采样点为哈希、WS 处理和前缀比较。两次均回收 36/36 个对象，监听器余量为零，没有新增每增量回调、数组或 Promise。该夹具验证发送边界和释放，不用于推断线上加速。

复测用 `node --expose-gc scripts/bench/codex-request-body.ts`。下方请求回归同时验证 6.3 断线重建、历史变化与压缩边界。

### 6.3 长会话离线回归

从本地目录解析 6.3 Astra，通过原生适配器向模拟 WebSocket 发送 32 轮合成对话。使用真实 CodeMode 工具定义，工具请求及输出为合成数据。第 16 轮工具请求后主动断开，重建帧中依序包含 16 对工具调用与结果，每对各一次。64 个普通请求中 2 次发送完整历史，其余 62 次均使用紧邻响应 ID 及单项增量。第 65 帧按最后响应压缩，第 66 帧沿压缩结果续接。全部帧缓存键、工具声明一致，发送端 UTF-8 计量与实际帧逐一相符。首帧 34,747 B，重连 57,492 B，压缩 15,251 B，续接 15,268 B。传输所有者释放后计数与套接字监听器归零。

另用离线 HTTP 捕获 6.3 的 10 次会话请求。前 8 次切换嵌套工具、调整注册顺序、更换本地契约、更新 MCP 输入及输出结构时，首条 developer 消息、工具声明与非空缓存键不变。新增顶层控制工具及修改权威指南分别改变工具声明和指令。这些验证覆盖客户端发送边界，不能推算服务端长期缓存命中率。后台任务与技能分别由独立会话夹具验证。

Windows 本地联合回归 622 项通过，1 项 POSIX 专用测试跳过。复测使用以下命令。

```powershell
npm run build:offline
node --expose-gc --test --test-concurrency=2 tests/codex-request-body.test.ts tests/codex-transport-owner.test.ts tests/model-resolution-compat.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/provider-contract/responses-terminal-tool-calls.contract.test.ts tests/cache-overlap.test.ts tests/tool-prefix-stability.test.ts tests/tool-prefix-providers.test.ts tests/dynamic-instructions.test.ts tests/background-shell-tasks.test.ts tests/subagent-management.test.ts tests/task-control.test.ts tests/codemode-r2-description.test.ts tests/codemode-data-output.test.ts tests/codemode-session.test.ts tests/mcp-background-activation.test.ts tests/skill-metadata-retention.test.ts tests/bundled-extensions.test.ts tests/tui-markdown-incremental-wrap.test.ts tests/tui-retained-transcript.test.ts
npm run check
```

## GPT-6.2 Astra 和 Sol

在线合成对照通过 Super Pi 的 ModelRuntime 分别调用两个模型。每组使用独立 session ID、相同的 320 行合成词表、三条简短请求及此前的回复。所有回复均为 READY，每轮输出 5 token。

| 模型 | 放置位置 | 首轮未命中 | 后两轮未命中 | 后两轮缓存读取 |
|---|---|---:|---:|---:|
| Astra | 顶层 | 3,552 | 3,567 / 3,582 | 0 / 0 |
| Astra | 首条 developer 消息 | 3,562 | 121 / 136 | 3,456 / 3,456 |
| Sol | 顶层 | 3,552 | 3,567 / 3,582 | 0 / 0 |
| Sol | 首条 developer 消息 | 3,562 | 121 / 136 | 3,456 / 3,456 |

Astra 在编译后的候选实现上复测得到相同用量。旧启动器与包含指令放置修复的本地构建也复现了表中的 Astra 数字。本次为单一合成负载，服务端路由、负载及真实指令长度会影响结果。

`/session-status` 显示当前分支最近一次 Codex 响应使用的适配器指纹、传输方式、指令位置及历史比较结果。指纹取自编译后的适配器文件，源文件执行时显示 `source`。WebSocket 能复用上一请求时，比较上轮输入及其响应项；若前缀变化，位置从第 1 项算起。SSE 或新连接缺少基线时显示 `unavailable`，旧会话没有该字段。服务端缓存用量以响应返回的 usage 为准。

发送边界测试覆盖首次完整请求、WebSocket 增量、原生压缩、压缩后指令变化、原始端点兼容性。压缩历史保留当前请求的 developer 前缀；从旧会话恢复时使用当前会话生成的指令。运行 `node --import tsx --test tests/codex-request-body.test.ts tests/codex-transport-owner.test.ts tests/effective-dispatch.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts`。
