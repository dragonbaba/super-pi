# 会话内的思考强度变更

在 `23b017bc5` 上，改变 Codex 思考强度会改写顶层 `reasoning.effort`。支持会话内更新的 Responses 路由现在保留首轮强度，只在历史转换时为实际变更插入配置项。支持的 Claude 路由使用固定的低档顶层配置和会话内 effort 消息，并在相应的 Copilot 模型上启用已有的 inline tools 实现。具体端点与模型配置见[能力参考](../model-capabilities.md#conversation-local-thinking-effort)。

离线测试走 SDK 序列化后的发送边界，覆盖官方 Codex、OpenAI、Copilot 和自定义 Codex 端点。高、低、低、高四轮的配置项数量为 0、1、1、2；旧输入逐项保持前缀。Copilot Claude 同时改变强度和工具后仍使用初始工具声明。助手消息经历 JSON 往返，未向服务端发送真实请求。运行 `node --import tsx --test tests/provider-contract/mid-conversation-effort.contract.test.ts`。

强度回放沿用请求构造时已有的消息转换，在响应对象上保存一个字符串。Responses 在存在可修改请求的钩子时读取最终请求中的有效强度。没有增加逐 delta 回调、Promise、序列化或额外会话日志读取。已运行相关的源码分配约束、WebSocket 续传、原生压缩、Anthropic inline 工具测试，合计 140 项通过；类型检查和离线构建通过。

远端压缩替换历史和会话恢复保留同模型的强度转变，过滤重复标记；不支持标记的公共 WebSocket 路径继续使用请求级强度。Anthropic 钩子移动或删除尾标记后，从最终消息和请求级设置还原有效值。三项定向用例在修复前失败，修复后的相关测试 166 项通过，含 Haiku 实际生效强度、原生压缩和源码约束。

同机比较编译后的 Codex request builder：每轮 200 个用户与助手消息对，强度保持 high，20 次预热、80 次测量，两侧均完整输出 32,080 项。每请求采样分配 370,485 → 378,190 字节，观察堆峰值 10,484,520 → 10,546,792 字节，p50 0.292 → 0.290 ms，p95 0.511 → 0.484 ms，四次受控 GC 后堆 6,239,168 → 6,257,672 字节。两侧被跟踪的消息和数组均已释放。这组数字衡量普通构造成本；缓存收益需用服务端返回的读写 token 验证。

浏览器代理的连续两轮测试复现了完成事件上的 `high` 在下一次请求中变为 `undefined`。代理现在把档位保存在最终消息里，流式增量仍共享原有对象。用 `node --import tsx --test tests/anthropic-inline-proxy.test.ts` 复核。
