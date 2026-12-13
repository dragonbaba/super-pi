# Astra 音频请求与续接

在 `6376f53ad` 上，Astra 的常规转换把用户和工具音频都转成提示。独立 API WebSocket 转换器还会丢掉纯音频用户消息，把工具结果转成空字符串。用[音频历史用例](../../tests/audio-history.test.ts)中的用户 WAV、工具调用、同一段 WAV 工具结果和后续文字复现。

`99edf09b3309c2b16f1330bfd89e2c216c2f2931` 按[目标路由和输入位置](../model-capabilities.md)生成请求，压缩检查点保留说明，再用本轮请求中已获准的内容恢复检查点之后的音频和调用配对。未知端点保持降级。旧版 RPC 仍提供文本与图片。输入音频由调用方提供，路径不会自动触发文件读取。

## 订阅合成观测

2026-12-13 UTC，日本时间 12 月 14 日，以上候选在 Windows、Node 26.13.0，使用内置 `openai-codex/gpt-6.3-astra` 与 `websocket-cached`。两组各用独立会话，均先用模拟套接字检验脚本。以下只列线上结果。字节数在 WebSocket 的 send 入口测量 UTF-8 消息，与四次请求字节回调逐一相同。四次均完成，HTTP 回退零次。

| UTC | 发出的唯一输入项 | 字节 | 输入 token | 输出 token | 缓存读取 token |
| --- | --- | ---: | ---: | ---: | ---: |
| 18:49:32–37 | 用户文字 | 15,722 | 3,190 | 23 | 0 |
| 同组第二次 | `custom_tool_call_output` 含音频 | 186,387 | 3,353 | 9 | 3,072 |
| 18:50:19–24 | 用户文字和音频 | 171,676 | 202 | 14 | 0 |
| 同组第二次 | `function_call_output` 含音频 | 171,545 | 321 | 12 | 0 |

复测时使用[传输实例](../../packages/ai/src/api/openai-codex-responses.ts)与[测试中的 CodeMode 调度方式](../../tests/audio-history.test.ts)。每个样本是 128,044 字节、16 kHz 单声道 PCM16 WAV。随机选取含两种音高的八位序列，各段 500 毫秒，前 350 毫秒为 300 或 1,200 Hz 正弦波，余下静音。根据每段 PCM 上升过零次数分别确定 L 或 H。只在用户输入或工具结果的 `content` 中提供音频，未通过请求钩子注入。核对声明不变、续接 ID、调用 ID、数据 URL 与源字节和实际回复。

1. 模型按指令返回一次 CodeMode 调用，代码与预设的 `await show((await tools.probe({})).ref)` 相同。使用真实 CodemodeController 和 NestedToolDispatch 执行预设脚本，合成工具只执行一次，调用后才生成音频。8/8 相符。WAV SHA-256 为 `9fa814fe34bdbc14c28cf0b4cd94b450887b8071137aed42134ed3d903369bf0`。
2. 用户附上第一个样本，要求模型调用一次普通函数取另一段。收到真实调用后才生成不同的样本并构造配对的函数结果。两段按顺序共 16/16 相符。用户和工具 WAV SHA-256 分别为 `0fee481eb8812505f89e855ca1b84274d0e13b53beb55601866e10337776e3d8` 和 `1b669c663f0f431901dc7b94775944cb9a7e1561f140bb40d2b70b45d5276970`。

单次读数无法证明音频本身命中或长期缓存稳定。摘要只标识样本，不能独立认证服务端返回。未在线测试独立付费 API、真实文件授权、模型自主选段、远程压缩或长录音。

## 离线复测

模型数据、类型检查、12 个包的离线构建和 26 个文件的 543 项测试通过，无跳过。覆盖 API HTTP 模拟发送和 WebSocket 输入选择、订阅 400 后纯文本恢复、跨路由历史、工具配对、检查点、预算、缓存前缀和源码约束。

```powershell
npm run check:model-data --workspace @super-pi/ai
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=2 --test-reporter=tap tests/audio-history.test.ts tests/model-capability-context.test.ts tests/model-profile.test.ts tests/model-catalog-merge.test.ts tests/provider-catalog-profile.test.ts tests/model-resolution-compat.test.ts tests/astra-mode-lifecycle.test.ts tests/astra-continuation.test.ts tests/astra-ultra.test.ts tests/request-image-budget.test.ts tests/codex-request-body.test.ts tests/source-invariants.test.ts tests/auto-compaction-hot-paths.test.ts tests/compaction-tail-policy.test.ts tests/compaction-request-boundary.test.ts tests/request-body-observer.test.ts tests/tool-prefix-stability.test.ts tests/compaction-usage-epoch-hot-paths.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts tests/provider-contract/openai-remote-compaction-fallback.contract.test.ts tests/provider-contract/responses-reasoning-replay.contract.test.ts tests/provider-contract/model-capability-authority.contract.test.ts tests/provider-contract/capability-downgrade.contract.test.ts tests/codemode-session.test.ts tests/rpc-client-dispatch.test.ts
node --expose-gc scripts/bench/codex-request-body.ts
```

同机依次运行基线与候选的普通文本基准，各六组、每组 32 个请求，覆盖开关计量的 SSE、压缩 SSE 和 WebSocket。两版 WebSocket 完整和增量消息均为 524,690 和 343 字节，36/36 个追踪对象均释放，零监听器残留。开启计量时 WebSocket 每请求采样分配 3,294,941 → 3,298,307 字节，峰值堆 55,886,624 → 55,928,736 字节，主要分配来自 sha256Json 与 processWebSocketStream。每对请求耗时中位数 4.208 → 4.415 ms，p95 为 4.759 → 4.919 ms。普通和压缩 SSE 计量组的 p95 分别为 5.018 → 5.350 ms 和 11.188 → 11.102 ms。仅单轮观测，不推断加速或长音频开销。
