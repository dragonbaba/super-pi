# OpenAI API 视频会话

这是 Super Pi 的独立 Node SDK 入口，当前按[官方视频协议](https://developers.openai.com/api/docs/guides/tools-video-understanding)和[客户端示例](https://github.com/openai/openai-python/tree/main/examples/responses/client_side_video_understanding)完成了离线验证。需要调用方显式提供付费 OpenAI API 密钥。没有调用真实付费服务，账户权限、模型实际选择的片段和回答质量尚未验证。

在普通 Super Pi 对话中，请继续使用 [CodeMode 视频片段](codemode.md#视频片段)。粘贴路径保留为文字。切换到 OpenAI 模型也不会启动下面的独立会话。订阅失败时不会自动切换到付费 API。

2026-12-26 的[订阅复测](evidence/astra-subscription-media-2026-12-26.md)中，Pro 登录的 Codex 后端经 HTTP 和 WebSocket 都拒绝了 `video_read`。同一账户用 `read_media` 读取带时间戳的画面与原生音频成功。[Codex 客户端的视频附件功能](https://help.openai.com/en/articles/20001708-analyze-uploaded-videos-with-video-understanding)与此 SDK 的接入方式不同。

## 本地视频

仅从可信宿主应用传入用户选定的工作区和文件。这个入口直接使用宿主的文件权限，不接收来自 Agent 的路径，也不经过 Agent 的权限提示和 MXC。不要用它代替受沙箱约束的工具调用。需要在工作区外安装支持 `fd` 协议的 FFmpeg 和 ffprobe。Windows 主目录下的标准包管理器安装参见[解码器查找规则](codemode.md#音频引用)。

```js
import { openOpenAIVideo } from "@super-pi/coding-agent/openai-video"

const session = await openOpenAIVideo({
  apiKey: process.env.OPENAI_API_KEY,
  source: { execution: "client", workspace: process.cwd(), path: "capture.mp4" }
})
try {
  const answer = await session.ask(
    "检查 13.8 到 14.3 秒，指出音效和画面变化各自的时间与判断依据。",
    { maxRequests: 5, signal: AbortSignal.timeout(120_000) }
  )
  console.log(answer)
} finally {
  session.close()
}
```

打开时仅探测本机文件。每个会话绑定一个文件版本和随机视频标识。首次提问向 `https://api.openai.com/v1/responses` 发送文字、标识与 `video_read` 声明。模型能请求**所选文件的任意片段**，问题里写的时间仅用于引导。宿主按要求返回元数据、裁切后的 PNG 和单声道 16 kHz WAV。模型看不到宿主路径或解码器日志，除非调用方自己把这些信息写进问题。请求的图片和声音会发送到 OpenAI。

每次 `ask` 的 `maxRequests` 包括首次请求与后续请求。它限制请求次数，不能限制总费用。按顺序调用，等待本次结束再继续。超额、失败或取消会保留上一个完整回合，已经发出的请求可能产生费用。SDK 不自动重试。传入自定义 `fetch` 的宿主可以看到密钥和正文，只能使用可信实现。`onRequestBodyBytes` 返回 SDK 序列化后的 JSON 正文字节数。

## 历史与容量

- 仅使用 GPT-6.3 Astra。每轮 `store: false`，重放完整输入、加密推理、原始调用参数及有序结果。历史中的图片和声音会再次传输。用了多少上下文和缓存取决于服务端。
- 按源时间取左闭右开区间，结束点截到已知时长。默认选择第一条视频轨和第一条音轨。按显示方向裁切后缩放。保留真实帧时间戳，可变帧率和空档会减少实际帧数。无音轨时可单独返回图片。存在音轨且音频解码成功时，区间两端缺少的样本补静音。整段没有样本时返回等长静音，仍计入音频预算。解码失败、清单无效、存在内部时间断裂、文件变化或预算不足时，同一调用 ID 收到简短说明。
- [官方限制](https://developers.openai.com/api/docs/guides/tools-video-understanding)包括单图编码前最多 50 MiB、单段音频数据 URL 最多 50 MiB、所有内联媒体 URL 含前缀合计小于 512 MiB。[音频限制](https://developers.openai.com/api/docs/guides/audio-understanding)包括单段 20 分钟和累计解码 64 MiB。宿主按 WAV 字节和等长 24 kHz 单声道 PCM 的较大值预留。
- 与 CodeMode 的 16 张图配额分开。客户端按官方示例最多接受 16,384 个采样点。实际可用数量还受本机限制。客户端把起止秒数四舍五入到微秒，再用同一区间读取并校验帧和音轨。取整后为空的区间会被拒绝。视频从播放起点计时，单帧 RGB 展开和一次解码的合并产物各限 16 MiB，FFmpeg 清单限 256 KiB，解码超时 30 秒。SDK 字符串长度、传输和服务端上限可能更低。优先选择短片段和小画面。
- 本地客户端未指定输出尺寸时，优先使用裁剪后的原始尺寸。单帧 RGB 超出预算时，宽高按同一整数倍缩小并取整，例如 3840×2160 默认返回 1920×1080。显式指定尺寸仍须严格满足，超出预算会拒绝。多帧合计字节数仍可能超限。
- 需要压缩时，可在完整回合之间调用 `await session.compact(signal)`。这会单独请求 [Responses 压缩接口](https://developers.openai.com/api/docs/guides/compaction)，当前历史须仍能装入上下文。下次提问会重新附加被省略的视频引用。遇到 `audio_too_large` 时，可关闭会话并用文字摘要和目标区间打开新会话。关闭时取消当前工作并释放本机历史。

## 已托管文件

把上述 `source` 改为 `{ execution: "server", fileId: "file-..." }` 可选择 OpenAI 已托管的文件。该模式由服务端取片段，本机解码与片段配额不适用。SDK 没有上传、续期或删除原文件的动作。原文件保留到调用方删除或过期，`store: false` 和关闭会话不会删除文件。用完请通过 [Files API](https://developers.openai.com/api/reference/resources/files/methods/delete) 删除不再需要的原件。服务端临时副本见[视频数据保留说明](https://developers.openai.com/api/docs/guides/tools-video-understanding#data-retention-and-file-lifecycle)。

## 离线复测

在仓库根目录使用 PowerShell。测试生成合成视频，替换 SDK 的 HTTP 发送函数，无需真实密钥。

```powershell
npm run build:offline
$env:SUPERPI_MEDIA_LIVE = "1"
node --expose-gc --test tests/openai-video.test.ts tests/read-media-decoder.test.ts
```

完整解码用例检查 3 秒容器偏移、音轨晚 0.2 秒、0.1 至 0.7 秒的 18 张 768×432 帧与 19,244 B WAV、静音视频的 2.5 fps、文件替换和工作区边界。其余用例覆盖调用配对、超额、取消、压缩与已托管文件引用。
