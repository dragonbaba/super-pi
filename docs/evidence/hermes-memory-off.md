> 本文中的持久记忆功能、配置和指令仅作历史记录，已停止使用。现行用法见[独立技能和会话搜索](../../packages/extensions/skills/README.md)。

# 关闭持久记忆

原有 `policy-only` 配合空策略可以停止自动注入，保留了记忆工具和存储读取。现在将 [Hermes 配置](https://github.com/dragonbaba/super-pi/blob/7547b143a84531f3349e5f81c875f15fe11a55f1/packages/memory/README.md#configuration)的 `memoryMode` 设为 `off` 并重新加载扩展，即可停用记忆存储、索引、提示注入、`memory`、`memory_search` 和 `/memory`。默认值仍为 `digest`。已有文件和会话消息保留。

候选基于 `44639cda3`。旧构建在关闭测试中仍注册 4 个工具。新构建只注册 `skill_manage` 和 `session_search`，技能在两个项目中分别发现，会话搜索可定位测试消息，记忆读取和数据库调用均为零。离线 RPC 启动核对了默认和关闭两个配置，前者提供 `/memory`，后者没有此命令。没有发起推理请求。该改动位于扩展加载阶段，不涉及逐事件或渲染热路径。

在仓库根执行 `npm test --workspace @super-pi/memory` 复跑 39 项测试。执行 `npm run smoke:rpc --workspace @super-pi/memory` 检查默认入口。关闭模式可在同一 RPC 测试的隔离配置中写入 `{"memoryMode":"off"}` 后断言命令列表中没有 `memory`。
