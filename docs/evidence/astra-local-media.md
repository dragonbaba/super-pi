# 本地 WAV 工具验证

基线 `f56ce05a9` 可发送已构造的音频块。粘贴文字路径后，模型缺少按权限取样的工具。候选 `d391c598797a389e66983bd2c5b0720233c5023e` 增加可发现的 [read_media](../codemode.md#音频引用)。确认后续提交仅改文档可用 `git diff --name-only d391c5987 HEAD` 在本 PR 分支上检查。

## 离线及本机沙箱

- Windows 的 `npm run check` 和 `npm run build:offline` 通过，完成 12 个包。19 个定向测试文件中 433 项通过，1 项 Linux procfs 测试在 Windows 跳过。
- 合成双声道 WAV 带奇数长度元数据，截取 [0.15, 0.25) 后，样本与源文件对应 3,200 字节逐字节一致，重建头后共 3,244 字节。覆盖版本变化、已撤销路径、禁止读取、取消、超限和不可用路由。本机 MXC 在禁网的只读、沙箱读写两种模式下均完成片段校验并拒绝越界，调用后没有遗留媒体产物。
- 离线 AgentSession 经 `tool_search`、`info`、两次 `clip` 产生 5 份订阅请求。序列化工具声明相同。未展示的读取只提供说明，最后的 `show(ref)` 产生 1 个有配对的音频块。
- 复跑核心用例前在 Windows 设置 `$env:SUPERPI_MXC_LIVE="1"`，然后运行 `node --expose-gc --test tests/read-media.test.ts tests/codemode-session.test.ts tests/tool-search-ranking.test.ts tests/tool-prefix-stability.test.ts`。其他平台跳过真实 MXC。变更在注册和显式工具调用时执行，不改逐增量、进度或渲染热路径。

## 订阅线上合成样本

2026-12-13 19:16:43–19:16:49 UTC，候选同上。用已有 ChatGPT 登录连接 `openai-codex/gpt-6.3-astra`，传输为 `websocket-cached`。隔离会话只启用 `read_media`，通过真实 AgentSession 和 CodeMode 执行。探测器只转发合成消息与工具定义，省去本机系统提示，未注入工具结果。提示指定一次调用和展示，模型返回的脚本与预期一致后才随机生成 4 秒、16 kHz、单声道 WAV。按每半秒的过零计数独立确定 300 Hz 或 1200 Hz 的序列。

| 发送内容 | WS 帧 UTF-8 字节 | 输入 token | 输出 token | 缓存读取 token |
| --- | ---: | ---: | ---: | ---: |
| 合成问题和工具定义 | 15,662 | 3,182 | 38 | 0 |
| 续接的单个自定义工具结果 | 186,535 | 3,430 | 8 | 3,072 |

实际调用工具一次。第二帧使用首次响应 ID 和对应的调用 ID，含文本和一个 `input_audio`，解码后与 128,044 字节源 WAV 相同。文件 SHA-256 为 `500b1f7aa88408477529e2c3da1282d13ee8ceda76867ffad1e9848fcccd119d`。两帧与发送计量相符，无 HTTP 回退。期望与回答均为 `LLLLLHLH`，8/8 一致。

这里只保存脱敏观测值。摘要不能独立证明远端响应。线上用例使用预先激活的工具，未测自主发现、真实语音、长会话、付费 API 或视频。第二次发送首次携带音频，缓存读数无法证明该音频本身命中缓存。
