# MCP 参数声明、工具名与限定服务器搜索核验

基线为 `99131de94`。验证使用合成目录、真实 CodeMode 和 MCP 注册路径、回环 MCP 服务和离线 Anthropic 请求序列化。此次只核验行为。

| 路径 | 复现与对照 | 结论 |
| --- | --- | --- |
| MCP 参数 | 注册工具 `mcp__docs__search`，要求字符串字段 `$vectorSearch` 和嵌套整数字段 `StartTime<`。默认激活该工具后，Anthropic 请求的工具列表仅有 codemode。通过现有直接会话注册表回退路径排除网关后，请求体含这两个原始属性名；恢复网关后均消失。常规 SDK 拒绝 `excludeTools:["codemode"]`。在 QuickJS 中用标准名传参，两层字段和值均原样到达 MCP 客户端，缺少必填字段时未调用远端，下一次有效请求成功。 | 默认路径无复现。兼容性收益限于直接声明工具的底层入口。未向线上 Anthropic 发送请求，无实测 HTTP 拒绝率。 |
| 工具名容错 | 对同一已激活工具分别调用 `tools["MCP__Docs__search"]` 和 `tools["mcp.docs.search"]`，两次均报错并提示标准名，远端调用为零。用脚本在当前目录中按大小写和标点归一化，仅在唯一命中时以标准名调用，两个拼法都在同一脚本完成，分别调用远端一次。目录同时含 `foo-bar` 与 `foo_bar` 时，`FOO.BAR` 被拒绝，无匹配名称也被拒绝，两个反例均为零子调用。 | 值得支持唯一的拼写变体。精确名称应优先，并保留冲突、不可见工具和原调用权限边界。这里量到的是脚本成功率，未测自然会话中的拼错频率。 |
| MCP 搜索 | 启动回环服务 graph，顺序注册 `inspect_item_0` 至 `inspect_item_8`（描述均为 Inspect one item）和 `graph_neighbors`（Inspect graph adjacency）。从 `mcp_search_tools` 带 `server:"graph"` 查询 `graph`，得到并激活前八个无关工具，漏掉唯一相关项；查询 `graph adjacency` 得到目标和七个无关项；查询 `adjacency` 或完整原名均只返回目标。把同一目录挂在 neutral 下，仅更换 server 参数，两条原查询都只返回目标。发现阶段未执行远端业务工具。 | 指定了服务器后，共享的服务器 ID 仍为每个候选贡献分数，有可复现的漏检和多余激活。应定向调整 `McpBridgeRuntime.searchTools` 的服务器内评分。一般工具搜索是另一条路径。 |

定向验证合计 58/58，包括 3 项临时探针和 55 项仓库回归。可按表中目录、查询和参数重建探针；现有回归命令为 `node --test tests/tool-search-ranking.test.ts tests/mcp-pagination.test.ts tests/tool-prefix-stability.test.ts`。直接声明的对照方法见 `tests/codemode-session.test.ts` 中的 “gateway cannot be excluded” 用例，离线发送边界见 `tests/helpers/provider-prefix-transport.ts`。

## 两项修复合并后的在线参数对照

在 `9e5efd13f` 上使用真实 provider、隔离会话和本机 HTTP MCP 服务。服务经 initialize 和 tools/list 公布一个合成工具，在 tools/call 检查收到的完整参数对象。基准参数为 `{"vectorSearch":"sample","nested":{"startTime":3}}`，分别替换顶层键为 `$vectorSearch`、内层键为 `StartTime<` 或同时替换。直接声明使用底层注册表回退，嵌套声明使用默认 CodeMode。只发送合成指令和工具说明，后续模型轮次使用根据实际服务端验收生成的最小合成回执。

| 实测端点 | 普通键直接声明 | 单项特殊键直接声明 | 两项同时直接声明 | 两项同时嵌套调用 |
| --- | --- | --- | --- | --- |
| OpenAI Codex，gpt-6.2-sol | 通过 | 未单列 | 通过 | 通过 |
| 已配置的 Claude Messages 网关，claude-sonnet-5-5，low | 通过 | 两项分别通过 | 通过 | 通过 |

最终八组比较均收到 HTTP 200，每组恰有一次 MCP 业务调用，完整键名和值均符合预期。直接模式的 provider 工具声明含被测键，嵌套模式仅声明 CodeMode。Claude 网关预检中，普通键请求曾因 thinking 设置返回 400；使用 low 后普通对照成功，之后各组沿用同一设置。此环境未配置 Anthropic 官方直连凭据，以上结论仅覆盖两个实测端点。

## OpenCode Go Haiku 补测

同一基线通过 `opencode-go/claude-haiku-5-5` 的 Anthropic Messages 接口发送七组独立请求，使用合成输入、low 和回环 MCP 服务。直接声明时使用以下字段，其余字段使用普通名称。

| 工具暴露方式及字段 | provider 响应 | MCP 业务调用 |
| --- | --- | --- |
| 直接，普通键 | 200 | 1，参数准确 |
| 直接，顶层 `$vectorSearch` | 400 | 0 |
| 直接，内层 `StartTime<` | 200 | 1，参数准确 |
| 直接，顶层 `$vectorSearch` 和内层 `StartTime<` | 400 | 0 |
| CodeMode，以上两键同时使用 | 200 | 1，参数准确 |
| 直接，顶层 `StartTime<` | 400 | 0 |
| 直接，内层 `$vectorSearch` | 200 | 1，参数准确 |

三个 400 均为 `invalid_request_error`，返回的 property key 规则为 `^[a-zA-Z0-9_.-]{1,64}$`。两个特殊键交换位置后仍表现为顶层拒绝、内层通过。默认 CodeMode 只声明脚本工具，调用时服务收到原始特殊键。该结论限于所测路由、键和两层对象结构，不能据此按模型家族统一判断。
