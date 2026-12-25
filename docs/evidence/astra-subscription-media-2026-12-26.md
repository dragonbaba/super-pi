# Astra 订阅音视频复测

2026-12-26 日本时间，Windows、Node 26.13.0，Super Pi `12cd60cd4`，本机 Pro 订阅，内置 `openai-codex/gpt-6.3-astra`。线上探测使用合成信号和本机生成的短片，未发送用户文件，未使用独立付费 API。结果只代表这次订阅路由。

## 订阅实测

用内置 ModelRuntime 独立发送请求。视频协议探测在临时 `onPayload` 中按[官方示例](https://developers.openai.com/api/docs/guides/tools-video-understanding)加入声明和客户端随机视频标识。服务端模式只测声明，未上传文件。下表的字节数取 `onRequestBodyBytes`，HTTP 为压缩后正文，WebSocket 为消息字节。用量按输入、输出、缓存读取顺序列出。

| 请求 | 结果 | 字节 | 用量 |
|---|---|---:|---|
| HTTP 文字对照 | 200，回答正确 | 359 | 36 / 5 / 0 |
| HTTP 客户端声明与引用 | 400，拒绝 `video_read` | 495 | 未返回 |
| WebSocket 客户端声明与引用 | 拒绝 `video_read`，未回退到 HTTP | 813 | 未返回 |
| HTTP 仅声明 client / server | 两次均为 400，拒绝 `video_read` | 384 / 386 | 未返回 |
| HTTP 仅发 `input_video_reference` | 400，要求提供视频工具 | 419 | 未返回 |
| HTTP 用户 `input_audio` | 200，2 秒 WAV 高低信号 4/4 正确 | 1,873 | 122 / 18 / 0 |
| WebSocket 请求 CodeMode 读取 | 返回一次预期调用 | 17,154 | 3,513 / 72 / 0 |
| WebSocket 配对的 `custom_tool_call_output` | 颜色 4/4、声音 4/4 正确 | 190,738 | 668 / 9 / 3,500 |

视频声明在模型请求片段前即被拒绝。相关讨论见 [Codex #67293](https://github.com/openai/codex/issues/67293) 和 [#68179](https://github.com/openai/codex/issues/68179)。[官方视频附件说明](https://help.openai.com/en/articles/20001708-analyze-uploaded-videos-with-video-understanding)适用于支持的客户端，单凭订阅等级无法判断 Super Pi 的具体请求是否可用。

片段对照用 4 秒 H.264/AAC MP4，每秒随机排列一种纯色和一个 300 或 1,200 Hz 信号。模型按要求输出指定脚本，宿主核对后用 CodeMode 执行一次 `read_media` 的 `info` 和一次带版本的 `clip`，取 [0, 4) 秒、1 fps、`audio:true`。展示结果包含 4 张图和 1 段 4 秒声音，调用 ID 配对。未测自主选段或长视频。

## 拒绝后的恢复

按 [Codex #69746](https://github.com/openai/codex/issues/69746) 的报错模拟 400。原先只匹配字段名或错误码时会漏掉 `Audio input is not supported by this model.`，导致下一轮继续发送被拒音频。修复后，同一路由的发送视图省略此前的音频，保留视频画面、调用 ID 和后续新音频，原始消息不变。此拒绝在离线测试中复现，线上音频请求成功。

两项针对性测试修复前失败、修复后通过。类型检查和 12 个包的离线构建通过。启用真实 FFmpeg 和 Windows MXC 后，13 个文件合计 274 项通过，无跳过。独立视频 API 测试使用模拟服务。改动限于请求历史中错误消息的识别，未改动增量或渲染热路径。

在仓库根目录设置专属任务临时目录并完成离线构建后，可复测核心用例。以下命令不发送线上请求。

```powershell
$env:SUPERPI_MEDIA_LIVE = "1"
$env:SUPERPI_MXC_LIVE = "1"
node --expose-gc --test --test-concurrency=2 tests/audio-history.test.ts tests/audio-draft.test.ts tests/read-media.test.ts tests/read-media-decoder.test.ts tests/media-file-input.test.ts tests/openai-video.test.ts tests/model-capability-context.test.ts tests/codex-request-body.test.ts tests/compaction-request-boundary.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/provider-contract/openai-remote-compaction-fallback.contract.test.ts tests/astra-continuation.test.ts tests/source-invariants.test.ts
```
