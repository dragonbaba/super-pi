# MCP 结构化输出说明

旧注册签名只包含输入、描述和执行确认提示。仅改变输出声明时，主机继续使用旧定义；缓存规范化也未保存输出声明。修复前，扩展目录、按需文档与缓存回读三个既有测试中的新增断言均失败。

目录刷新现将可选输出 schema 纳入签名，并在旧缓存缺字段时继续接受已有输入说明。结构化数据的 JSON Schema 只在显式调用 describeTools 时加入分页文档。脚本实际返回 ToolResult。缓存写入复用现有体积/深度约束；目录状态由原有刷新、断开与销毁逻辑持有和释放。输出说明没有加入固定提示或请求的输入 schema。

Windows 定向测试 167/167，含缓存、激活、客户端生命周期、请求前缀及 CodeMode 源码不变量；类型检查和离线构建通过。十次离线 Codex 请求中，八次嵌套选择或元数据变更保持相同工具与指令前缀。生产改动只在注册、显式目录查询与缓存操作发生，未修改每次进度、delta 或渲染路径。

重跑命令为 `node --expose-gc --test tests/mcp-schema-cache.test.ts tests/mcp-background-activation.test.ts tests/mcp-client-boundary.test.ts tests/tool-prefix-stability.test.ts tests/tool-prefix-providers.test.ts tests/codemode-hot-paths.test.ts`。
