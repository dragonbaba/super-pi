# Pi v1.9.0 吸收计划

以 [v1.9.0](https://github.com/earendil-works/pi/releases/tag/v1.9.0) 和 Super Pi `25774f7e2` 为初始对照。下表顺序是交付顺序。每一项从上一项已合并并同步的 main 开始，重新检查生产入口。修复项先取得失败测试或反例，功能项先验证能力缺口。

| 顺序 | 一个 PR 的范围 | 验收 |
| --- | --- | --- |
| 1 | 包管理器的项目过滤项 | 全量更新、指定包更新、检查更新均只操作实际安装；独立项目包仍更新。[复现和定向验证](evidence/pi190-package-update.md) |
| 2 | MCP OAuth 回调解析 | 解析失败返回 400；保留 state 校验、取消和关闭语义。[回调解析与登录回归](evidence/pi190-mcp-callback.md) |
| 3 | 键位配置诊断 | 区分缺失、损坏和有效配置。在启动及 reload 的实际 UI 入口验证提示、默认键位回退和修正后恢复。[诊断验证](evidence/pi190-keybinding-warning.md) |
| 4 | 扩展注册模型的类型契约 | 使用公开注册配置类型，验证默认及按 thinking level 传入的采样配置能到达最终模型。[编译与运行时验证](evidence/pi190-extension-model-sampling.md) |
| 5 | Google AI Ultra 订阅登录 | 核对固定上游实现与 Google 授权流程。接通登录菜单、凭据存储/刷新、模型目录和实际请求。覆盖取消、过期、撤销、限额、流式消息与工具结果配对。离线协议验证与用户浏览器授权后的最小真实订阅请求分别记录；凭据和原始会话不入库。 |

## 后续交付顺序

Ultra 登录暂缓，恢复实际登录验证需要本应用自己的获批客户端。后续依次交付 llama.cpp 选模、MCP 输出说明，再评估 CodeMode 按需文档。每项仍按下方门禁独立交付。

- MCP 结构化输出说明贯穿在线目录、离线缓存、扩展 API 和按需工具文档，见[回归验证](evidence/pi190-mcp-output-schema.md)。CodeMode 固定说明已完成[真实模型配对验证](evidence/pi190-codemode-prompt.md)。按需候选在定时器任务上连续两次增加模型往返，保留现行说明。
- [MCP 特殊参数名已核验](evidence/pi190-mcp-discovery-verification.md)，暂缓修复。OpenCode Go Haiku 直接声明顶层特殊键时返回 400，默认 CodeMode 调用成功并保留原始参数。若直接声明成为受支持的用户入口，或默认路径出现同类失败，再重开。
- llama.cpp 模糊选择和 draft 归属见[回归验证](evidence/pi190-llama-drafts.md)。MCP 限定服务器搜索已修复[共享服务器名挤掉目标的缺陷](evidence/pi190-scoped-mcp-search.md)。CodeMode 工具属性支持[唯一拼写变体](evidence/pi190-codemode-spellings.md)。已覆盖的环境变量刷新和 stdio 家族回收只有新反例才进入修复。

## 每个 PR 的门禁

1. 保留最小失败用例并核对下一次成功调用或生命周期切换。优先扩展现有测试，删除已有等价覆盖或已退役入口的测试时，说明原断言由哪里承担。
2. 先跑定向回归，再按影响执行 check、offline build 和测试。构建与消费 dist 的测试串行。热路径修改先审计完整调用链并执行[分配契约](performance/hot-path-allocation-contract.md)的源码门禁、基准和释放验证。
3. 每次推送后针对新 SHA 手动请求 `@codex review`。验证所有反馈，修复后重新测试、推送和审查。绑定最终 SHA 核验已完成的审查、已解决的线程和当版 CI 所有必需分片。合并后核验远端结果、同步本地 main、清理本任务分支，再开始下一项。
