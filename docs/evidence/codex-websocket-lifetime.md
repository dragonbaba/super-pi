# Codex WebSocket 连接时限与全量请求

> 历史验证，结果对应 `8a27a6322`。后续的[响应途中断线恢复](codex-websocket-interruption.md)更新了普通请求的换线时机与会话重试策略。

## 复现与边界

在 `1ede01ddb` 上用离线 WebSocket 和模拟时钟复现。第 12 分钟完成压缩，其后保持活跃，连接年龄达到 55 分 9.317 秒时，客户端主动换线并全量发送，还将保存的压缩历史误标为本次替换原因。相同历史的新连接也能复现误标。另一个反例在首个输出事件后返回 `previous_response_not_found`，原路径会重发请求。

依据 [OpenAI WebSocket 文档](https://developers.openai.com/api/docs/guides/websocket-mode)，客户端在获取连接时执行 60 分钟上限。压缩不重置连接年龄，空闲回收、身份校验和忙连接隔离继续生效。服务端可以提前断开，临近上限发出的请求仍可能中断。客户端只在响应开始前处理连接超限和前序 ID 无效的重试。

模拟到 55 分 9.317 秒及 60 分钟前 1 毫秒，仍发送带前序 ID 的单条增量。满 60 分钟后，新连接沿用缓存键和完整压缩历史，省略旧 ID。下一轮只发送一条增量并引用新响应。跨界时忙连接继续完成，旁路请求拿不到它的 ID。历史中的压缩项与换线原因分开记录。缓存提示和 `/session` 只显示当前响应的客户端观测，已回收且无法追溯的连接仅标为新连接。没有在线测量，无法由请求形态或 token 计数判定服务端缓存未命中原因。

## 验证

隔离目录内 `npm run check` 和 `npm run build:offline` 通过，Bun AOT 检查 5 个适配器。传输、前缀诊断、缓存提示和热路径测试共 231 项通过。最小复跑命令如下。

```powershell
node --test tests/codex-request-body.test.ts tests/codex-transport-owner.test.ts tests/codex-disconnect.test.ts tests/cache-overlap.test.ts tests/stream-hot-paths.test.ts tests/tui-frame-hot-paths.test.ts
node --expose-gc scripts/bench/codex-request-body.ts
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-frame-allocations.ts --alt-control overlay --lifecycle-cycles 3
```

请求建立时沿用租约与响应记录，缓存连接只多保留一个压缩标记，成功响应或连接释放后失效。新增提示仅在生成大额重叠提示时格式化。每个增量和每帧新增回调、Promise、数组和完整请求复制均为 0。

- 同机前后交替各 3 轮，每轮 192 次请求，覆盖普通及压缩 SSE、WebSocket 和开关计量。启用计量时 WebSocket 逐轮都是 524690 / 343 字节，每次尝试生成 1 帧，跨响应等待保留 0 帧。每轮释放 36/36 个弱引用，监听器归零。主要采样点为 `sha256Json`、`processWebSocketStream` 和 `jsonValuesEqual`。
- 基线与候选的中位数，WebSocket 每请求采样分配 3302466 → 3297354 字节，峰值堆 59129968 → 56020096 字节。整轮进程 CPU 1140 → 1125 ms，首次 1110 → 1046 ms，候选第三轮达 1313 ms。强制 GC 后堆中位数 10569128 → 10565176 字节。
- 同机各 20000 帧的队列与覆盖层复核。队列写完全部帧，待发和在写字节均为 0。覆盖层上次与本次采样分配 13558 → 13577 字节/帧，p95 0.0532 → 0.0753 ms，峰值 RSS 178348032 → 185257984 字节，释放后堆增量 14238112 → 14225896 字节，行及来源引用归零。该负载核对通用渲染和释放，未触发缓存提示。数据有波动，不据此宣称性能提升。
