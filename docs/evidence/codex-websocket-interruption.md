# Codex WebSocket 响应途中断线恢复

## 复现

在 `8a27a6322` 的 Codex Responses 路线上，活跃连接距一小时时限约 25 秒时开始了一次请求。25.7 秒后服务端返回连接超限。响应中已有部分工具参数，代理尚未分派该工具。会话未发起重试，界面却将同一个错误作为脚本失败展示。离线模拟时钟和结构化错误帧可以分别复现临界时间和恢复失败。

## 处理

- [OpenAI 的连接上限](https://developers.openai.com/api/docs/guides/websocket-mode)为 60 分钟。普通请求获取空闲连接时预留 1 分钟。参考样本中 860 次成功请求最长约 56 秒。余量是本地策略，长响应仍可能跨界。第 55 分钟仍可增量发送，满 59 分钟后下一次普通请求才换线，不打断忙连接。绑定原连接的压缩继续使用原来的 60 分钟硬上限。
- 对照官方 Codex 的[结构化错误映射](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L1019-L1035)、[会话重试](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/core/src/session/turn.rs#L2381-L2411)与[工具结果结算](https://github.com/openai/codex/blob/cfbdbdcc4a6308425c91e70d30fca332f1bdd530/codex-rs/core/src/session/turn.rs#L4136-L4167)。Super Pi 在响应开始前保留已有的传输层恢复。开始后，WebSocket 返回 `websocket_connection_limit_reached` 或 `previous_response_not_found` 时关闭旧连接，交由会话已有的重试开关、退避、次数和取消机制处理。同样的报错文案配其他错误码不触发此分支。
- 重连时保留当轮路由与已执行工具的调用和结果，省略旧响应 ID 和失败响应的工具参数。恢复后下一次增量引用新响应。连续中断可在本轮切至 SSE，新一轮恢复 WebSocket。历史保留原始错误，实时和重载界面均将未分派工具标为未执行。实际工具执行错误仍由工具组件显示。

## 验证

Windows 隔离构建通过类型检查和 5 个 AOT 适配器检查。348 项定向测试和 20 项工具结果显示测试通过。直接加载编译产物复跑的 17 项也通过。离线会话中两个有效工具各执行一次，半截调用执行零次，重连上传一对已完成的调用和结果。禁用、取消和耗尽重试均保留最后一次错误。未重放用户会话或发起付费请求。

同机对照 `8a27a6322` 与本次修复。普通增量和帧未增加回调、Promise、控制器、包装对象或数组。只在获取连接时做时间比较，错误收尾复用未执行标记。历史重建路径的对象字面量从 3 处减到 1 处，数组构造从 1 处减到 0 处。诊断和退避由原有错误路径管理。

- 请求基准前后各 3 轮，每轮 192 次请求。含计量的 WebSocket 全量与增量帧稳定为 524690、343 字节。主要采样点为 `sha256Json`、`processWebSocketStream` 和 `jsonValuesEqual`。每请求采样字节中位数 3298398 → 3298212，峰值堆 56015920 → 56032608 字节。整轮 CPU 首次 1094 → 1046 ms，中位数 1093 → 1046 ms，候选最慢 1125 ms。受控 GC 后堆中位数 10563472 → 10569808 字节。每轮 36/36 个引用释放，监听器归零。
- 助手渲染基准每侧各跑 6 种负载，每种 20000 次更新。混合文本和工具的采样分配 7256 → 7238 字节/更新，主要采样点为 `render`、`layoutComponent` 与 `blockTokens`。整轮 CPU 3968 → 4062 ms，峰值 RSS 229848 → 225628 KiB，受控 GC 后堆 46541024 → 46463536 字节。10 万次结构检查无新增槽位记录或 Markdown、Spacer、Text 实例，间隔组件从峰值 1000 缩至 2，结束后归零。该基准衡量普通更新，错误收尾由功能测试覆盖。单次波动无法证明性能改善。

最小复跑命令如下。

```powershell
node --expose-gc --test tests/codex-request-body.test.ts tests/codex-disconnect.test.ts tests/codemode-tree.test.ts tests/stream-hot-paths.test.ts tests/tui-frame-hot-paths.test.ts tests/tool-result-presentation-ui.test.ts
node --expose-gc scripts/bench/codex-request-body.ts
node --expose-gc scripts/bench/tui-real-leaf-allocations.ts
```
