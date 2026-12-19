# Astra 本地音视频读取设计

**历史设计**　基线为 2026-12-13 的 Super Pi `fd6f5948d`，当时尚未注册 `read_media`。下文保留当时的设计和验收目标。当前用法见 [音频引用](codemode.md#音频引用)和[视频片段](codemode.md#视频片段)，实测范围见[录屏验收](evidence/astra-media-acceptance.md)。

## 用户如何使用

用户粘贴路径并说明想检查的区间。粘贴保留原文，不自动打开文件、上传内容或改用其他供应商。模型可先查询元数据，再请求片段。宿主在现有授权范围内读取本地文件，把选定的媒体通过当前模型请求发送。远端模型无法自行访问本地磁盘。按需读取多一次工具往返，省去手动上传整份文件和独立转录服务。显式附加短音频是可选的快捷入口。

例如检查游戏录屏中命中特效与音效的时间差，先读时长、画面方向和轨道，再选取片段。以下为**拟议的 CodeMode 调用**，仅在工具已激活时使用。

```js
const info = await tools.read_media({ path: "capture.mp4", mode: "info" })
await show(info.ref)
```

```js
const clip = await tools.read_media({
  path: "capture.mp4", mode: "clip", start: 13.8, end: 14.3,
  fps: 30, crop: { x: 120, y: 80, width: 640, height: 360 }, audio: true
})
await show(clip.ref)
```

`info` 仅返回可判定的文件信息、可用轨道、解码器和当前路由支持情况。缺失的时长或帧率标为未知。`clip` 使用秒和左闭右开区间，明确返回实际区间、各帧源时间戳、裁剪区域、音轨起点、缺失项及原因。视频先按显示方向确定坐标，再裁剪、缩放。纯音频无需帧参数。无声视频明确标记无音轨。音频和画面必须来自同一文件版本和时间轴。

## 五项实施约束

### 1. 能力校验先于历史转换

将用户音频、普通函数结果音频、CodeMode 自定义工具结果音频和官方视频协议分别判定。结合当前供应商、端点、模型、工具协议和已验证能力，默认关闭未经支持的写入位置。`publishedLimits` 只供展示。[模型能力校验](../packages/ai/src/model-capabilities.ts)目前拒绝 `audio: true`，且在支持工具调用时直接返回原上下文。同步调整 [AI 消息和模型类型](../packages/ai/src/types.ts)、能力推导与校验、目录生成、估算、会话序列化及 RPC 边界。保持旧客户端兼容，不能仅改模型 JSON。

| 请求位置 | 接入条件 |
| --- | --- |
| ChatGPT 订阅 `openai-codex` | 用户消息、普通函数结果和 CodeMode 自定义结果分别验收。[自定义结果的协议探测](#阶段-2-前的订阅音频探测)已通过一次，真实工具链仍待验证。视频先由本地工具按需返回带时间戳的图像和可用音轨。 |
| OpenAI API `openai` | 按 [Responses 输入规范](https://developers.openai.com/api/reference/resources/responses/methods/create)在用户消息使用 `input_audio`。不要把订阅工具返回能力外推到 API。工具结果不能带音频时保留元数据，提示显式附加或采用该路由的官方视频协议。 |
| 图片模型、文本模型、未知端点 | 分别只返回可用图像与说明，或元数据与说明。没有工具调用能力时不提供工具。禁止伪造用户消息、擅自切换路由或调用额外模型。 |

对历史媒体先按**本次请求的实际目标**生成发送视图，再做原有工具历史降级。用户附件、工具结果、模型切换、子代理、摘要、恢复、重连与压缩后续接共用判定。保留调用 ID、类型、顺序、结果配对及既有推理签名规则。旧媒体不兼容时使用文本占位，记录可公开的来源标识、MIME、时间区间、原因和重新读取条件。新提交的必需媒体不兼容时明确提示，不能当作已分析。

普通请求经 [共享 Responses 转换](../packages/ai/src/api/openai-responses-shared.ts)，[远程压缩](../packages/openai-server-compaction/src/remote-compaction.ts)另有内容转换，[显式历史补丁](../packages/openai-server-compaction/src/openai.ts)还会重建输入。各入口都要覆盖，最终发包前复查补丁结果。模型或路由变化、发送视图变更、服务端状态仍含被拒媒体时，放弃不兼容的续接 ID，按已授权的可恢复历史重新建立请求。不可移植的压缩产物不能跨路由复用。无法安全恢复时保留原分支并说明原因。

上游曾有[工具音频导致后续纯文本请求持续 400 的报告](https://github.com/openai/codex/issues/62212)。参考 [0.177.4 的历史过滤](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/context_manager/normalize.rs)和[切换回归](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/tests/suite/model_switching.rs)。只有明确的音频拒绝才标记对应路由或已定位的坏块。区分不支持、格式损坏、总量超限、鉴权和网络错误。下一次纯文本请求须可继续，禁止重放已执行工具或静默修改原始会话。

### 2. CodeMode 托管和工具同步交付

进入阶段 2 前，先验证订阅端能接收并理解 `custom_tool_call_output` 中的 `input_audio`。本次通过，继续采用 CodeMode。若以后该路由明确拒绝这种输出，先在相同条件下复核普通函数。仅当普通函数可用时才评估单独暴露 `read_media`，同时复核工具前缀、发现策略和授权。鉴权、超时或识别错误不足以判定协议不兼容。禁止失败后自动换工具重放。

阶段 2 建立 [CodeMode 宿主](../packages/coding-agent/src/core/codemode.ts)的音频块、按引用展示、清理与回归。阶段 3 才让 `read_media` 调用它。工具结果可含带说明的音频块，脚本默认取元数据和本次调用内的 `ref`，通过 `await show(result.ref)` 交给模型。脚本展示引用不能跨调用复用，也不能作为文件读取授权或编辑凭据。

- 同步覆盖 [子结果与父输出裁剪](../packages/coding-agent/src/core/codemode-result.ts)、[工具输出预算](../packages/coding-agent/src/core/tool-output-budget.ts)、脚本声明、展示与模型内容分离、文本恢复和 UI。音频、帧与时间信息成组提交。超限前拒绝或明确返回可重试区间，不能把媒体转成 Base64 文本、丢帧后声称完整，或将音频记作图片。
- 共享转换器目前将工具文本集中在图片之前。须保留每帧与时间戳的对应关系，例如显式帧序号表。测试父输出裁剪后仍能恢复对应关系。
- 宿主负责保留和释放原始媒体。脚本完成、取消、失败、引用逐出、会话切换和销毁均释放临时引用。会话恢复只使用已保存的不可变媒体或轻量说明，不能因恢复自动重读已变化的文件。首版不增加跨会话解码缓存。
- [MCP](../packages/mcp-bridge/src/result.js) 已对部分音频做检查并保留可恢复来源。继续区分本地可恢复、展示和发送给模型。MCP 来源必须经过与本地媒体相同的格式、预算和能力检查。

### 3. 先核算上下文，再解码和发送

| 预算 | 单位和约束 |
| --- | --- |
| 视频帧 | 以整数时间基计算采样点，排除结束时刻。阶段 4 复用现有单个 CodeMode 子结果最多 16 张原生图的约束，并扣除本批已有图和剩余展示容量。示例 0.5 秒 × 30 fps 为 15 个采样点。0.6 秒 × 30 fps 为 18 个，需缩短区间或降帧率。裁剪只能减少像素和字节。 |
| 图片与传输 | CodeMode 保留和展示各限 16 × 1024² 个 Base64 字符。[请求图片预算](request-image-budget.md)的默认保留目标 8 MiB、步长 4 MiB、工具图硬预算 12 MiB，按编码字节计算。[适用范围](../packages/coding-agent/src/core/request-image-budget.ts)不含有状态的订阅适配器。订阅需独立核算当前媒体与续接状态，禁止套用全历史删图规则。 |
| 音频 | [公开 API 限制](https://developers.openai.com/api/docs/guides/audio-understanding)为单段最长 20 分钟，上传文件 100 MiB，内联数据 URL 含前缀和 Base64 最多 50 MiB，请求上下文解码音频合计最多 64 MiB。计入仍在上下文的历史、工具结果和视频音轨，含通过 `previous_response_id` 继承的内容。订阅端真实上限待测。 |
| 本地资源 | 分开记录文件字节、音频样本估算、缩放前后像素、编码字节、上下文 token 和实际 HTTP 请求体或 WS 帧字节。压缩文件大小不能用于推断解码预算。按调用限制子进程、输出和内存，超限或取消终止本次解码。 |

16 位 PCM 每分钟本地体积为 `采样率 × 声道数 × 2 × 60` 字节。48 kHz 双声道约 10.99 MiB，24 kHz 单声道约 2.75 MiB，16 kHz 单声道约 1.83 MiB。语音可优先采用 16 kHz 单声道，音乐和方位分析保留所需带宽与声道，披露重采样。这里的 4 倍、6 倍仅是本地 PCM 差值，不能推算服务端节省量。MP3、Ogg 等压缩格式也要计入解码量，无法可靠估算时先缩短片段或走可计量的解码路径。

预算跟随当前分支和有效上下文。预留本次媒体，成功后按实际纳入的块记账，失败撤销预留。接近限制时先缩小新片段或建议压缩。压缩应在超限前进行，保留来源、版本、时间范围、结论及未决问题。只有成功提交新检查点后才按保留尾部重算。失败保留原检查点。增量发送、缓存命中或本地缓存逐出均不代表远端音频已释放。

公开 API 如果已返回 `audio_too_large`，保留原会话，允许以已有文本摘要和所需区间开启新请求，去掉旧音频和 `previous_response_id`。不能等待 token 阈值自动触发压缩来恢复这次失败。

### 4. 文件探测和读取权限

- [普通 read](../packages/coding-agent/src/core/tools/read.ts)、[窗口和旧游标](../packages/coding-agent/src/core/tools/read-window.ts)、[CLI 文件参数](../packages/coding-agent/src/cli/file-processor.ts)以及[沙箱工作区](../packages/coding-agent/src/core/sandbox/workspace-tools.ts)在 UTF-8 解码前做有界文件头检查。复用已打开文件和既有图片、SQLite 防护。已识别的媒体返回类型、字节数、下一步和可用元数据。阶段 1 不得建议调用尚未注册的工具。
- 区分 RIFF/WAVE 与 WebP，检查 ISO BMFF 的品牌和轨道，避免把 HEIF、AVIF 全当视频。Ogg、Matroska、WebM 先判容器，FLAC、ID3、MP3 同时核对头结构与长度。短头、假后缀、截断数据和无头 PCM 分别测试。原始 PCM 需要显式格式参数。可探测并不意味着供应商能直接处理。
- 合法短 WAV 在能校验格式、时长、预算和路由时可直接发送，不依赖 FFmpeg。ffprobe 可补充时长、尺寸、帧率和声道。工具缺失时返回已知信息和限制。裁剪、重采样、转码和抽帧才需要相应解码能力。
- 将路径纳入 [AgentSession 读权限](../packages/coding-agent/src/core/agent-session.ts)和[执行环境](execution-environments.md)。仅在授权执行环境读取本地文件，禁止解码器擅自解析网络地址、外部播放列表或旁路文件。避免先检查一路径再打开另一目标。路径替换、符号链接变化、版本变化或越界均中止该读取。MXC 不可用时不得退回宿主。媒体元数据或帧预览不产生完整文本读取凭据。

### 5. 工具发现和前缀稳定性

注册受现有策略管理的可发现只读工具，默认经 [tool_search](../packages/tool-classification/README.md) 和 [CodeMode](codemode.md) 调用。未激活时通过精确名称发现，继续服从 Plan、显式选择、只读和沙箱约束。工具定义不嵌入文件路径、剩余预算、当前模型或 FFmpeg 状态。执行时按本次目标能力返回媒体或说明。由宿主负责校验参数，拒绝非有限值、负数、逆序区间和越界裁剪。

同一模型和配置下比较发现前后、首次读取、再次读取与 MCP 刷新的实际序列化工具声明。模型或路由切换另行建立基线。官方视频工具会改变 API 请求工具集合，按路由和明确选择单独启用。不能保证跨模型共用前缀缓存。

## 实施顺序与验收

| 阶段 | 交付与通过条件 |
| --- | --- |
| 1. 防止乱码 | 小文件、大文件、窗口、旧游标、CLI、沙箱检查同一批真实媒体与伪装文本。图片和 SQLite 旧行为保持。粘贴路径不触发上传。 |
| 2. 历史与宿主 | 能力矩阵、音频内容、预算记账、CodeMode 引用和压缩投影一起落地。分别测试用户音频、普通函数、真实 CodeMode 自定义结果。验证切换到无音频模型、再切回、重启、子代理、摘要、远程压缩、拒绝后下一轮纯文本都保留工具配对并可继续。未通过的发送位置保持关闭。 |
| 3. 本地音频 | 通过正常工具发现和授权执行 `info`、短音频直读、按区间读取与 `show`。覆盖无 FFmpeg、缓存失效、越权、取消、引用过期、脚本和父输出裁剪。线上合成验收必须经过实际注册的 CodeMode，不用载荷注入替代。 |
| 4. 视频片段 | 校验 15、16、17、18 帧边界及小图、大图、可变帧率、旋转、局部 crop、无声、多音轨、非零起始时间和时轴同步。报告实际采样覆盖与超限原因。 |
| 5. 交互与 MCP | 路径保持文本，明确选择才附加短音频。草稿、取消和重试不重复发送。MCP 来源检查与媒体复用、会话恢复和 RPC 兼容分别验收。 |
| 6. 容量和性能 | 长会话验证累计解码量、WS 续接、断线重建、压缩成功与失败、缓存读数和释放。覆盖同等有效输出，按[热路径约束](performance/hot-path-allocation-contract.md)报告首次、稳态、异常、CPU、峰值、留存和监听器。 |
| 7. 公开 API 视频 | 按[官方视频协议](https://developers.openai.com/api/docs/guides/tools-video-understanding)优先验证客户端执行。用会话内视频标识响应元数据和片段调用，校验 `call_id` 和返回顺序。先结清待处理调用再压缩，必要时重新附加引用。服务端文件上传单独选择并说明保留与删除。订阅失败不自动切换付费 API。 |

阶段 7 通过 `input_video_reference` 和 `video_read` 接入。客户端每个已完成的 `video_read_call` 对应一个 `video_read_call_output`。按请求采样，按源时间严格递增返回 JPEG 或 PNG，重放保留 `compression`。有声片段按需返回至少 12.5 毫秒的 WAV 或 M4A。无法满足时沿用原调用 ID 返回简短原因，隐藏本机路径和解码器内部信息。按[官方客户端限制](https://developers.openai.com/api/docs/guides/tools-video-understanding)检查编码前单图与音频数据 URL 各自的 50 MiB 上限，所有内联图片和音频 URL 连同前缀、重放项合计须小于 512 MiB，并满足实际传输限制。该协议独立于 CodeMode 的 16 张图限制。

线上探测和验收均记录候选提交、路由、传输、工具格式、发送次数、实际检查和限制。用量缺失记为未知，不能写成零。原始音视频、完整请求、凭据和响应标识不进入仓库。

## 基线与证据边界

2026-12-13 在 Windows、Node 26.13.0、FFmpeg 8.1.1、`fd6f5948d` 上完成以下离线检查。

- 本机 Codex CLI 0.177.4 的普通与 exec 帮助只列图片附件。隔离的 App Server 未启用实验协议，本机模拟 Responses 服务收到 `localAudio` 和 `audio` 各一次，均生成一个与 8,044 B 合成 WAV 完全相同的 `input_audio`。`localVideo` 和 `input_video_reference` 在用户输入协议层被拒。临时目录下的隔离配置未生成辅助命令别名。测试只覆盖本地协议。[输入枚举](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server-protocol/src/protocol/v2/turn.rs) · [音频转换](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/user-input/src/resolved_user_input.rs)
- 使用 0.25 秒 WAV、同内容改名的 TXT 和 0.25 秒 H.264/AAC MP4，分别调用 `processFileArguments` 和 `createReadToolDefinition`，六次均得到含替换字符的文本。纯文本改名 WAV 仍可读取。粘贴路径未被当作图片附件。
- 仅在内存中向请求构造器注入尚未定义的 `type: "audio"` 块，两条 Astra 路由均误作用户图片，纯音频工具结果变为无输出。独立压缩转换丢失该用户块，纯音频工具输出为空数组。这是验证未来类型扩展风险的反例，正常类型化调用尚不能产生这种输入。
- 将一张 64 × 64 的 PNG 重复交给 `boundCodemodeResult`，15、16、17、18 块分别保留 15、16、16、16 张原生图。18 张共 4,824 个 Base64 字符，仍有两张转为文本。该测试测量子结果边界，不代表 18 帧的真实视频分析。

现有离线基线 107 项通过，0 失败、0 跳过。依赖和构建输出就绪后在仓库根目录运行下列命令。这些用例覆盖现有行为，不含上面的临时反例或新功能验收。

```powershell
codex --version
codex --help
codex exec --help
node --expose-gc --test --test-concurrency=2 tests/gif-signature.test.ts tests/model-capability-context.test.ts tests/request-image-budget.test.ts tests/tool-prefix-stability.test.ts tests/codemode-image-files.test.ts tests/codex-request-body.test.ts
```

### 此前的订阅探索

下表根据上一轮会话中的脱敏输出转录。原脚本和原始响应已清理，本轮没有重发或独立认证。2026-12-13 UTC 使用内置 `openai-codex/gpt-6.3-astra`，临时探测通过载荷钩子添加媒体。候选 `9eac9a740` 与合并提交 `fd6f5948d` 的 Git 树相同，临时钩子不在树内。未记录的用量均为未知。

| 时间 UTC | 候选与请求 | 已观察到的结果 |
| --- | --- | --- |
| 11:12 | `9eac9a740`，音频、视频各一次 HTTP | 两次 401，登录刷新后重测。 |
| 11:13–11:14 | `9eac9a740`，用户音频、客户端视频各一次 HTTP | 合成高低音返回 `HHLHLH`，与预期一致。视频工具返回 400。 |
| 11:15 | `9eac9a740`，普通音频函数，两次 WS 发送 | 首次请求调用工具，增量结果带音频，返回 `HHHLLL`，与预期一致。 |
| 11:16 | `fd6f5948d`，客户端视频一次 WS 发送 | 与 HTTP 相同，返回 400，提示不支持 `video_read`。 |
| 11:17 | `fd6f5948d`，本地片段函数，两次 WS 发送 | 6 秒合成 MP4 取 [1, 5) 秒，四张带时间戳图片与四秒音轨返回 `BRYG HLHL`，与独立解码一致。 |

这些早期测试只覆盖短合成样本，普通函数使用 `function_call_output`。自定义工具结果另测如下。自主选择片段、快速动作、真实长会话以及独立 API 路由均未在线验收。

### 阶段 2 前的订阅音频探测

2026-12-13 16:53:56–16:54:01 UTC（日本时间 12 月 14 日），在 `fd6f5948d874e51f5726fe87a962e8fab8a87a39` 使用内置 `openai-codex/gpt-6.3-astra` 订阅和 `websocket-cached`。先用模拟套接字校验探测脚本，再进行一次线上探测。下表只记录线上结果。字节数在 WebSocket 的 `send` 入口按 UTF-8 计量，和适配器的字节回调逐次相同，不含网络协议开销。

| 发送 | WS 消息字节 | 输入 token | 输出 token | 缓存读取 token | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| 1 | 15,697 | 3,182 | 15 | 0 | 模型返回一次名为 `codemode` 的 `custom_tool_call` |
| 2 | 186,280 | 3,303 | 9 | 3,072 | 唯一增量项是 `custom_tool_call_output`，返回 `LLHHHLLH`，8/8 相符 |

复测步骤如下。

1. 参考 [Astra 续接测试](../tests/codex-request-body.test.ts)使用同一传输实例和会话，仅提供 `CodemodeController.definition`。指示模型调用一次 `codemode` 获取测试音，随后按顺序用 H 和 L 标记八个高低音。第一条用户消息不含音频和答案。
2. 收到真实调用后才随机生成含两种音高的四秒 WAV。16 kHz、单声道、16 位 PCM，八段各 500 毫秒，前 350 毫秒为 300 或 1,200 Hz 正弦波，其余静音。用每段 PCM 的上升过零次数独立判定高低音。本次 128,044 字节，SHA-256 为 `d5b46df0046396260ee6abfd23708526a026ad45253c31f5e2dfb7f128d2c529`。
3. 保留助手返回的调用，按相同调用 ID 构造合成工具结果，经临时 `onPayload` 钩子将其输出改为一条样本说明和一条含 WAV 数据 URL 的 `input_audio`。发送前核对工具声明不变、续接 ID 对应首次响应、调用 ID 配对、音频内容与源字节一致，文本中没有答案。确认两次响应均完成、没有 HTTP 回退，并比对最终文本。

模型按测试指令调用工具。没有执行模型生成的脚本，没有经过 `read_media`、宿主媒体托管或 `show(ref)`。本次只验证这条订阅路由上一个短样本的协议和识别结果。单次缓存读数不能证明音频本身命中缓存或长期稳定。阶段 3 仍需在最终候选上完整验收。
