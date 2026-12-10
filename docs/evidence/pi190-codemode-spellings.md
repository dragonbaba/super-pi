# CodeMode 已激活工具的拼写变体

QuickJS 脚本对唯一的 read-file 调用 tools.readFile，以及会话对 mcp__docs__search 调用 tools.MCP__Docs__search，修复前均以 TypeError 结束，未发起子调用。

准确属性继续直接访问。首次遇到非准确工具属性时，当前脚本从活动目录建立大小写和 Unicode 标点归一化索引。唯一注册名复用已有调用函数，歧义和生成标识符冲突不执行。字母、数字、组合标记和符号不会当成标点删掉。索引由脚本 VM 持有，每个工具至多占两个键，随脚本释放。新脚本使用当时的目录。

两个 MCP 拼写均各产生一次准确注册名调用，重名、生成后缀冲突和额外汉字三个反例均为零子调用；移出重名工具后，下一脚本正确命中留下的工具。改写已有错误恢复断言以保留真正的拼写错误和建议覆盖，扩展已有会话用例，测试数量不变。

Windows 定向回归 202/202，类型检查和 12 包离线构建通过。仅在工具属性查找时解析，未修改流式、渲染和进度热路径。重跑命令为 `node --expose-gc --test tests/codemode-runtime.test.ts tests/codemode-session.test.ts tests/codemode-r2-description.test.ts tests/tool-prefix-stability.test.ts tests/codemode-hot-paths.test.ts`。
