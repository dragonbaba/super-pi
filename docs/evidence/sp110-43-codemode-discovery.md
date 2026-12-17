# SP110-43 CodeMode 等待指定工具组

`7b701f1f6` 的首次脚本快照不包含迟到工具。六项会话回归均失败。另测 `Docs__Lookup` 误调 `docslookup`，以及排队中途更换同名工具后执行替代实现一次。

脚本只把待就绪组名称交给 VM。准确脚本属性优先，缺失的限定名走 `callTool`。按最长组等待，完成后查当前活动集和扩展实例，成员歧义拒绝。排队后包装对象被换掉时保守拒绝，包含同名工具重建包装的情况。上述两项误调均降至零。公开目录的 `reachesTools` 返回空列表，避免基于源码猜测依赖。见[调用约定](../codemode.md#工具发现)。

Windows Node 26.13.0，类型检查及 12 包离线构建通过。522 项通过，实时媒体用例未启用。真实 AgentSession 和 QuickJS Worker 通过回环 HTTP 重开无缓存 MCP 会话，恢复已保存的激活意图，连接中查询目录，取文档并只增加一次远程工具执行。未连接真实模型。超时测试用 1 ms 注入验证释放，生产上限一分钟。未改变工具进度或输出处理。

复查 `d41f56169` 时，同一脚本在声明失败后重新注册并激活工具，后续查询仍等待原声明。现在每个控制器复用一个读取当前名称表的函数，精确名称直接命中，限定名只在大小写唯一时采用变体。已挂起的查询继续按原声明失败，随后取到新说明，准确调用和大写变体各执行一次。未改逐事件交付、输出处理或渲染。附加复跑下方调度基准，800 次调用，峰值并发 4，采样 4764 B/调用，受控 GC 后 1100 个引用全部释放。该基准不含 VM 或 UI。

## 分配和释放

- 无待就绪组时跳过脚本选择表。声明按运行时归属，脚本元数据沿用目录上限。显式等待才创建回调、计时器与 Promise，结束、超时或脚本取消即解绑。单次文档查询最多 16 项，共享期限。400 次就绪、失败、调用方取消和声明取消各 100，保留 200 个挂起来源。信号监听器归零，6 次 GC 后 2,800 个目录、视图、描述、组、信号和等待 Promise 弱引用均释放。堆 8.76 → 峰值 12.20 → 9.17 MB，CPU 62 ms。
- 同机交错跑三轮 `codemode-dispatch`，每轮 800 次、并发峰值 4，1,100 个引用全部释放。采样 B/调用首轮 4241 → 3925，中位 4281 → 4214，候选最高 4332。队列沿用每请求记录，增加可选目标引用。每轮末抽样堆峰值最高 11.79 → 11.92 MB，GC 后最高 9.47 → 9.47 MB。进程 CPU 15–78 → 31–47 ms，计时粒度粗。
- 2,000 帧采样 11200 → 11006 B/帧，主要采样点为 layoutComponent 和 renderComponentsViewport。进程 RSS 峰值 111.05 → 109.51 MB，释放后受控堆增量 1.07 → 1.32 MB，单帧 P95 0.0475 → 0.0440 ms。20,000 队列帧 118.35 → 116.98 B/帧，阻塞回放 flush/abort 后引用均为零。三组各 150 帧，终态哈希一致，渲染 P95 0.245/0.540/0.509 → 0.240/0.547/0.530 ms。两组略升，不据此推断性能提升。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/pending-namespaces.test.ts tests/codemode-*.test.ts tests/nested-tool-dispatch.test.ts tests/mcp-background-activation.test.ts tests/mcp-host-*.test.ts tests/extension-delivery.test.ts tests/bundled-extensions.test.ts tests/source-invariants.test.ts
node --expose-gc scripts/bench/codemode-dispatch.ts
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```

上述命令复测功能和标准采样。CPU、逐周期堆峰值和 400 轮弱引用为同机附加探针。
