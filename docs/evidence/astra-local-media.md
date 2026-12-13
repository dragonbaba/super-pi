# 本地 WAV 工具验证

基线 `f56ce05a9` 可发送已构造的音频块。粘贴文字路径后，模型缺少按权限取样的工具。候选 `58de9b1817ccd5f2456a337594b11974e6599078` 增加可发现的 [read_media](../codemode.md#音频引用)。确认后续提交仅改文档可用 `git diff --name-only 58de9b181 HEAD` 在本 PR 分支上检查。

## 离线及本机沙箱

- Windows 的 `npm run check` 和 `npm run build:offline` 通过，完成 12 个包。21 个定向测试文件中 454 项通过，POSIX FIFO 和 Linux procfs 两项在 Windows 跳过。
- 合成双声道 WAV 带奇数长度元数据，截取 [0.15, 0.25) 后，样本与源文件对应 3,200 字节逐字节一致，重建头后共 3,244 字节。覆盖版本变化、已撤销路径、禁止读取、取消、超限和不可用路由。本机 MXC 在禁网的只读、沙箱读写两种模式下均完成片段校验并拒绝越界，调用后没有遗留媒体产物。
- 离线 AgentSession 经 `tool_search`、`info`、两次 `clip` 产生 5 份订阅请求。序列化工具声明相同。未展示的读取只提供说明，最后的 `show(ref)` 产生 1 个有配对的音频块。
- 复跑核心用例前在 Windows 设置 `$env:SUPERPI_MXC_LIVE="1"`，然后运行 `node --expose-gc --test tests/read-media.test.ts tests/auto-review.test.ts tests/codemode-session.test.ts tests/codemode-r2-display.test.ts tests/tool-search-ranking.test.ts tests/tool-prefix-stability.test.ts`。其他平台跳过真实 MXC。在 host-auto 下，继承的 `read` 询问规则交给用户，无界面时拒绝。已有 800 秒历史时，连续展示两个 310 秒片段，第二次在展示前整组拒绝。同一引用重复展示也逐次扣减。后续 1 秒片段成功，6 份请求均通过发送前校验。

运行 `node --expose-gc scripts/bench/codemode-r2-retention.ts` 比较 `2cc9e2a32` 与候选的普通 CodeMode 展示路径。两边均 70 次子调用、26 次保存、峰值 256 个展示块、5/5 worker 退出、GC 后保留 0/1,400 个跟踪对象。一次对照中，进程 CPU 合计 1,656 → 1,609 ms，峰值 RSS 214,668 → 221,164 KiB，结束堆 51,988,128 → 51,927,792 字节，宿主采样分配 38,193,880 → 38,795,168 字节，首位均为 slice。仅音频结果计算历史预留和片段用量，普通 show 保持同步。此基准不测音频解码吞吐，也不足以判断速度变化。

## 订阅线上合成样本

2026-12-13 19:25:34–19:25:40 UTC，候选同上。用已有 ChatGPT 登录连接 `openai-codex/gpt-6.3-astra`，传输为 `websocket-cached`。隔离会话只启用 `read_media`，通过真实 AgentSession 和 CodeMode 执行。探测器只转发合成消息与工具定义，省去本机系统提示，未注入工具结果。提示指定一次调用和展示，模型返回的脚本与预期一致后才随机生成 4 秒、16 kHz、单声道 WAV。按每半秒的过零计数独立确定 300 Hz 或 1200 Hz 的序列。

| 发送内容 | WS 帧 UTF-8 字节 | 输入 token | 输出 token | 缓存读取 token |
| --- | ---: | ---: | ---: | ---: |
| 合成问题和工具定义 | 15,662 | 3,182 | 38 | 0 |
| 续接的单个自定义工具结果 | 186,535 | 3,432 | 9 | 3,072 |

实际调用工具一次。第二帧使用首次响应 ID 和对应的调用 ID，含文本和一个 `input_audio`，解码后与 128,044 字节源 WAV 相同。文件 SHA-256 为 `b846999e41436af9bc5a0a72bb49d5bf9cdc522d2f5dd02d76673e9996292f89`。两帧与发送计量相符，无 HTTP 回退。期望与回答均为 `LHHHLHLL`，8/8 一致。

同一订阅路由在早期候选 `d391c598797a389e66983bd2c5b0720233c5023e` 上于 19:16:43–19:16:49 UTC 也跑过一次。调用与帧字节数相同，输入 3,182 / 3,430，输出 38 / 8，缓存读取 0 / 3,072。WAV SHA-256 为 `500b1f7aa88408477529e2c3da1282d13ee8ceda76867ffad1e9848fcccd119d`，期望和回答均为 `LLLLLHLH`，8/8 一致。

这里只保存脱敏观测值。摘要不能独立证明远端响应。线上用例使用预先激活的工具，未测自主发现、真实语音、长会话、付费 API 或视频。第二次发送首次携带音频，缓存读数无法证明该音频本身命中缓存。
