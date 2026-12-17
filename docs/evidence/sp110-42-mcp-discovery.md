# SP110-42 MCP 按服务登记待就绪状态

`4d036bd67` 的 MCP 首次发现和无可用工具时的重连没有发布待就绪声明。两项实测无法取得等待对象。另测宿主首次拒绝注册后以相同 Schema 重连，两次连接只调用一次注册，目录却声称已就绪。

沿用已有单服务连接、超时、取消和活动工具校验。声明使用工具前缀与原服务 ID，多个启用服务共用前缀时仅支持明确选服。宿主接受后再发布名称、Schema 字节数、搜索索引和成功签名。复查夹具首次拒绝后的残余 Schema 字节数从 17 降到 0，各索引均无该名称，重试实测两次注册。服务目录只显示可见服务的连接进度，限定查询仍只等对应服务，全局能力搜索保留完整性。详见[桥接说明](../../packages/mcp-bridge/README.md)。

Windows Node 26.13.0，真实 MCP SDK 接本机 HTTP 测试端点。阻塞慢服务的 `tools/list`，并发两次列名。四次验证中目录耗时 0.07–0.11 ms，另一服务冷列名 6.87–7.58 ms，慢服务 214.29–227.58 ms（含主动等待 200 ms）。首次通过的样本为 0.07 / 7.27 / 218.87 ms。各轮均只有 2 次初始化，远端工具调用 0 次。该隔离在原目录已有，数字仅验证等待范围。失败、超时、暂停与恢复、迟到响应、热缓存重连、前缀冲突、跨扩展重名均有回归。

`npm run check`、`npm run build:offline`（12/12）和下列 592 项通过。

```sh
node --expose-gc --test --test-concurrency=1 tests/pending-namespaces.test.ts tests/mcp-*.test.ts tests/bundled-extensions.test.ts tests/source-invariants.test.ts
```

仅改连接生命周期、显式目录查询与注册，未改逐帧、增量、进度或大结果处理热路径，跳过分配基准。无公网或真实账户调用。CodeMode 消费端另见[实施计划](../upstream-pi-1.10.0-implementation-plan.md)。
