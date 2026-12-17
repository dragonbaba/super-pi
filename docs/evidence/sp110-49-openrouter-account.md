# SP110-49 · OpenRouter 账号目录

在 `decaf10c8` 设置测试密钥和欧洲区地址并强制刷新，公共清单正常，`/models/user` 调用为零。核对 [Pi 3770d41c](https://github.com/earendil-works/pi/commit/3770d41ce0346cca99871838dd6b1af763219287) 及 [OpenRouter listForUser](https://openrouter.ai/docs/client-sdks/typescript/api-reference/models/models#listforuser)。上游将已有筛选函数拆出给 p4 复用。此处接入 Super Pi 的 ModelRuntime。

- 允许联网刷新且已有凭据时，在提供商配置的 `baseUrl` 下查询 `GET /models/user`。使用 API key 或 OAuth access，拒绝重定向。按账号返回的 ID 筛选公共聊天模型，应用上下文、最大输出和每百万 token 价格，保留本地配置层以及独立的图片和分类目录。
- 共享 ModelsStore 只写公共目录。每个运行时保留一份按端点和凭据摘要匹配的内存结果。相同清单四小时内复用，强制刷新绕过。密钥切换、注销和销毁清空。离线时只复用身份可核对的结果，新进程不还原账号数据。已有缓存时可核对环境或配置密钥，离线匹配不执行命令。凭据读取失败仍允许强制匿名刷新公共目录。
- 有效空列表保留为空。401、403、404 回到公共列表。临时错误只保留同身份的上次结果。公共源失败仍可在现有清单上筛选并报告公共源错误。晚到结果受刷新代次和取消信号约束。

`npm run check`、`npm run build:offline`（12/12）和 254 个相关测试通过。重跑 `node --test tests/openrouter-account-catalog.test.ts`。8 个专项测试用合成凭据和模拟 HTTP，覆盖欧洲端点、切换、过期结果、取消、强制和离线刷新、错误、空列表、价格与能力一致性。未验证真实账号的可用模型。变更仅在目录刷新和配置阶段，未改渲染或流式热路径，执行源码约束并跳过分配基准。
