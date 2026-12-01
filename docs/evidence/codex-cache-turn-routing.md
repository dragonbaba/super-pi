# Codex 续传、缓存计量与 PowerShell 行结构

普通 Codex WebSocket 请求比较历史前缀和请求设置。仅改变 `stream_options` 可以继续使用上一响应。改变工具、推理设置或其他影响请求的字段会发送完整历史，诊断记录字段名或 `other`。完整发送与服务端是否命中前缀缓存是两个独立观测量。

官方 Codex 路由使用同一用户轮次内首次收到的 `x-codex-turn-state`。HTTP 从响应头或元数据帧读取，WebSocket 从元数据帧读取。轮内后续 HTTP 请求、WS 请求帧和重连握手使用该值。新用户输入和传输所有者撤销会切断关联。WHATWG WebSocket 不公开升级响应头，仅在该头中返回的令牌无法获取。

对能力声明支持长保留的官方 Codex 模型，显式传入 `cacheRetention: "long"` 或设置 `SP_CACHE_RETENTION=long` 会发送 `prompt_cache_options.ttl = "12h"`。默认不请求延长。Astra 和 Sol 在线均拒绝了该字段，其当前内置配置不声明长保留能力。服务端报告的零命中显示为 `CH0.0%`，缺少读取计数时显示为 `CH n/a`。旧记录继续按原有字段展示，无法追溯服务端原始计数。

PowerShell 管道枚举裸数组，在两行键值样本中得到四个标量。CodeMode 的 PowerShell 工具说明提供具名对象写法。Windows 回归运行实际 PowerShell、读取 JSON 输出、保存 store，再在下一段脚本筛选键名，覆盖零行、单行和多行，同时验证旧形状仍产生真实脚本异常。

参考 [Codex 的请求与轮次所有者实现](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/core/src/client.rs)和[元数据解析](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/codex-api/src/sse/responses.rs)。

在线合成验证使用相同的 320 行词表，每模型一个新会话，两轮都回复 READY。显式选择 long 后，内置配置按能力省略后端拒绝的参数。两个首轮均报告 3876 输入、0 缓存读取。第二轮均使用 WebSocket 增量，Astra 报告 3840 缓存读取和 51 未缓存输入（98.69%），Sol 为 3712 和 179（95.40%）。每个模型只有一个后续请求，不能估计长期稳定性或服务端保留时间。

Windows 离线运行以下回归通过 150 项。发送基准每组 32 次请求，计量开启的 WS 完整帧为 524690 B，增量帧为 343 B。修改前后采样分配约 3.29 / 3.30 MB 每请求，配对延迟中位数 4.20 / 4.30 ms，峰值堆 55.77 / 55.78 MB。两次均回收 36/36 个跟踪对象，活动监听器为零。普通增量事件未增加回调、Promise 或数组。计时包含离线夹具，不能据此推算线上命中率。

```sh
npm run check
npm run build:offline
node --experimental-strip-types --test tests/codex-request-body.test.ts tests/cache-overlap.test.ts tests/stream-hot-paths.test.ts tests/codemode-shell-json.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
node --expose-gc --experimental-strip-types scripts/bench/codex-request-body.ts
```
