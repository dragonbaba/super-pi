# Codex Astra 与 Sol 的指令缓存

从 GPT-6.2 起，顶层 `instructions` 位于缓存断点之后。官方 Codex 路由的 6.2 Astra、6.2 Sol 和 6.3 Astra 在支持推理与 developer 角色时将会话指令发送为首条 developer 消息，顶层保留简短默认指令。旧模型、自定义端点及显式关闭 developer 角色的配置继续使用顶层字段。[OpenAI 缓存指南](https://developers.openai.com/api/docs/guides/prompt-caching)

## GPT-6.3 Astra

320 行固定合成词表的顶层指令组在第 2、3 轮未缓存输入为 4,215、4,234，读取缓存均为 0。新构建使用订阅版内置模型、low 和独立会话，直接通过编译后的传输适配器发送。首轮 4,206 未缓存，第二轮 129 未缓存、4,096 缓存读取。随后通过同一 WebSocket 的 previous_response_id 原生压缩，使用返回的压缩项续接，第三轮 217 未缓存、4,096 缓存读取。三次均回复 READY，输出各 5 token。此次短对照未测多小时保留。

指令放置仅在请求构造时选择。离线发送基准的通用计量组前后各 32 请求，WS 全量和增量分别为 524,690 和 343 字节，采样分配 3.30 / 3.29 MB 每请求，配对耗时中位数 4.77 / 4.39 ms，堆峰值 55.79 / 55.81 MB。主要采样点为哈希、WS 处理和前缀比较。两次均回收 36/36 个对象，监听器余量为零，没有新增每增量回调、数组或 Promise。该夹具验证发送边界和释放，不用于推断线上加速。

复测用 `node --expose-gc scripts/bench/codex-request-body.ts`。下方请求回归同时验证 6.3 断线重建、历史变化与压缩边界。

## GPT-6.2 Astra 和 Sol

在线合成对照通过 Super Pi 的 ModelRuntime 分别调用两个模型。每组使用独立 session ID、相同的 320 行合成词表、三条简短请求及此前的回复。所有回复均为 READY，每轮输出 5 token。

| 模型 | 放置位置 | 首轮未命中 | 后两轮未命中 | 后两轮缓存读取 |
|---|---|---:|---:|---:|
| Astra | 顶层 | 3,552 | 3,567 / 3,582 | 0 / 0 |
| Astra | 首条 developer 消息 | 3,562 | 121 / 136 | 3,456 / 3,456 |
| Sol | 顶层 | 3,552 | 3,567 / 3,582 | 0 / 0 |
| Sol | 首条 developer 消息 | 3,562 | 121 / 136 | 3,456 / 3,456 |

Astra 在编译后的候选实现上复测得到相同用量。旧启动器与包含指令放置修复的本地构建也复现了表中的 Astra 数字。本次为单一合成负载，服务端路由、负载及真实指令长度会影响结果。

`/session` 显示当前分支最近一次 Codex 响应使用的适配器指纹、传输方式、指令位置及历史比较结果。指纹取自编译后的适配器文件，源文件执行时显示 `source`。WebSocket 能复用上一请求时，比较上轮输入及其响应项；若前缀变化，位置从第 1 项算起。SSE 或新连接缺少基线时显示 `unavailable`，旧会话没有该字段。服务端缓存用量以响应返回的 usage 为准。

发送边界测试覆盖首次完整请求、WebSocket 增量、原生压缩、压缩后指令变化、原始端点兼容性。压缩历史保留当前请求的 developer 前缀；从旧会话恢复时使用当前会话生成的指令。运行 `node --import tsx --test tests/codex-request-body.test.ts tests/codex-transport-owner.test.ts tests/effective-dispatch.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts`。
