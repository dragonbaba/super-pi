# 会话命令

会话统计和历史会话管理曾分别使用 `/session` 和 `/memory-sessions`。前者现在使用 `/session-status`，后者使用 `/manage-sessions`，原入口已退役。`status`、`clean` 和 `delete <session-id>` 子命令继续使用原有的占用复查和删除确认。管理扩展从宿主获取同一把会话锁，保证运行中的旧客户端仍受保护。

旧版本的内置命令测试失败。新版本从交互式编辑器提交统计命令，确认统计处理器执行一次。隔离 RPC 检查也只发现新的管理入口。类型检查、离线构建及 66 项本地测试通过。仅改变注册、命令匹配和模块路径，未修改逐事件或渲染逻辑。

复跑 `node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/cache-overlap.test.ts tests/session-manager-delete.test.ts tests/session-clean-timeout-boundaries.test.ts tests/bundled-extensions.test.ts tests/tui-hot-paths.test.ts tests/session-selector-deletion.test.ts`。
