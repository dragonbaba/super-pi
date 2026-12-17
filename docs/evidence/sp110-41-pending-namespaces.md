# SP110-41 扩展待就绪命名空间

在 `79c37af16` 上，两份内联扩展共用一个运行时，无法通过公开 API 区分“工具还在加载”和“没有工具”。最初四个用例均因缺少登记方法失败。

参照上游 `d3a56cf9` 添加[登记与查询](../codemode.md#工具发现)。每个运行时按规范名保留一条活动声明，归属按扩展实例区分。只复制描述字段与别名。就绪或失败即释放，取消、同实例替换、工厂失败及宿主失效均结束等待。即使旧发现任务仍挂起，其回调也不再持有目录、描述或信号。未消费的失败不会产生未处理拒绝。

Windows Node 26.13.0 下 5 个专项用例通过，含旧请求迟到、下一次登记、跨实例冲突、异常输入与重载。取消和重载后信号监听器为 0，已完成条目为 0。`npm run check` 和 `npm run build:offline` 通过，12 个包构建成功。回归 114 通过，1 个 POSIX 专用用例跳过。

```sh
node --expose-gc --test --test-concurrency=1 tests/pending-namespaces.test.ts tests/extension-*.test.ts tests/bundled-extensions.test.ts tests/mcp-host-*.test.ts tests/source-invariants.test.ts
```

本项仅涉及扩展初始化、显式查询和清理，未改动逐帧、增量或进度热路径，未跑分配基准。MCP 接入和 CodeMode 等待另见[后续计划](../upstream-pi-1.10.0-implementation-plan.md)。
