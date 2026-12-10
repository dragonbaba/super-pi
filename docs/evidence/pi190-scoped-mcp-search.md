# MCP 限定服务器的能力搜索

通过 mcp_search_tools 在 forward 服务器的 18 个工具中搜索 forward，只有 action_17 的描述含查询词。修复前，目录按注册顺序返回 action_0 至 action_7，漏掉目标。原因是每个工具的索引都含服务器 ID 和限定名前缀。

索引仍保存一份小写字符串。指定服务器时从限定名中的工具部分开始匹配，未指定服务器时搜索整串。工具原名、规范名的工具部分和描述都可命中。候选仍须经过可见性和所有者检查。

Windows 回环 MCP 验证中，正序和逆序注册均只匹配并激活 action_17，发现阶段远端调用为零。扩展了已有注册顺序用例，保留精确名断言。定向回归 112/112，类型检查及 12 个包的离线构建通过。改动仅涉及目录注册及显式查询，没有改动流式、渲染或进度热路径。

重跑命令为 `node --test tests/mcp-background-activation.test.ts tests/mcp-pagination.test.ts tests/mcp-lifecycle.test.ts`。
