# 会话搜索

需要回查历史对话时，用 `tool_search` 查找 `session_search` 或 `sessions`。搜索工具按需读取当前代理目录下的 `sessions/` 会话 JSONL 文件。无需建立索引，也不会在启动时插入旧记忆。

`markdown` 参数示例

```text
limit: 5
all:
- project-init
any:
- refresh
- index
exclude:
- draft
```

可选字段还有 `from`、`to` 和 `cwd`。结果给出文件路径、行号范围和命中原因。用 `read` 读取对应片段。查询不会修改会话。

当前会话状态用 `/session-status`，会话管理用 [`/manage-sessions`](../session-management/README.md)，技能管理用 [`/skills`](../skills/README.md)。既有代码的[许可声明](../skills/LICENSE-MIT)保留。
