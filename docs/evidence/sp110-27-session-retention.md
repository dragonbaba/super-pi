# SP110-27 · 长会话与界面对象释放

基于 `534b92c55`，Windows x64，Node 26.13.0。仅增加离线基准和回归测试，未改生产热路径。三组探针分别检查流式更新、历史缓存和持续打开的交互界面。使用合成消息和临时目录，未加载用户扩展、远程模型或桌面终端。

## 持续打开的 TUI

每组一个 InteractiveMode，通过 AgentSessionRuntime 装入带中文思考与 Markdown 的历史，切换浅色再切回深色，收到长文本后取消，确认工作指示器释放，再完成下一条请求，执行 reload，最后换到空会话。每阶段排空终端写入，跨事件循环执行四次 GC。每组结束再从临时磁盘文件恢复会话并切出，最后关闭运行时。表中是采样时的 heapUsed，单位为十进制 MB。

| 历史数 × 轮次 | 轮 | 装入 | 切主题 | 取消 | 下一请求 | 重载 | 换空会话 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 × 100 | 1 | 65.66 | 65.87 | 66.38 | 66.54 | 66.76 | 55.34 |
| | 10 | 68.43 | 68.51 | 68.62 | 68.64 | 68.75 | 57.19 |
| | 50 | 69.29 | 69.34 | 69.45 | 69.47 | 69.56 | 58.04 |
| | 90 | 69.74 | 69.80 | 69.91 | 69.93 | 70.02 | 58.48 |
| | 100 | 69.76 | 69.95 | 69.93 | 69.95 | 70.04 | 58.52 |
| 5,000 × 10 | 1 | 110.89 | 111.20 | 111.69 | 111.84 | 112.07 | 55.39 |
| | 10 | 113.85 | 113.91 | 113.99 | 114.00 | 114.10 | 57.26 |

每轮检查主题缓存行、指示器、重载和替换前的首中末组件及记录、扩展运行器、会话、管理器和消息。加上每组恢复与关闭时的 8 个引用，分别释放 2,008/2,008 和 208/208 个。两组写队列高水位均为 1，排空后活动和等待字节归零。采样峰值 107.02 和 252.46 MB，关闭后 57.26 和 56.70 MB，含强制 GC 的进程 CPU 109.53 和 26.02 秒。千条组换空会话后首尾增加 3.18 MB，第 90 到 100 轮增加 37,048 B。未发现被测旧对象持续驻留。样本包含基准记录、JIT 与模块状态，不能排除未跟踪对象的缓慢增长，也不反映进程 RSS 上限。

## 交叉验证

- 单独跑 1 轮预热与 100 轮各 100,000 次模拟更新，每轮 7 个引用均释放。更新返回 Promise、全历史回退均为零。第 1、10、50、90、100 轮受控 GC 后分别为 53.18、55.17、55.49、55.57、55.57 MB。
- 单独把 5,000 项、12,500 缓存行在 120、96、144 列间重排，释放显示缓存后保留 5,000 个子项，索引与缓存行清零。重建 5,000 项后 clear 清空记录。10 轮前后 23.37→23.42 MB，末轮改宽采样峰值 66.46 MB。
- 重跑[改宽基准](sp110-19-history-resize.md)，计时与分配采样三组输出哈希一致。50,000 Text 往返 10 次 P50 1.08 ms，首轮及 P95 14.08 ms，CPU 15 ms，GC 0 次，观察峰值 84.53 MB，受控 GC 后增加 61,952 B。分配采样单跑峰值 79.63 MB，有 1 次 GC。未重现 318 MB 峰值。

类型检查和 122 项定向测试通过。CI 断言生命周期和输出计数，避免绑定机器计时与堆大小。

```sh
npm run build:offline
node scripts/alpha-bench.mjs retention --items 1000 --cycles 100
node scripts/alpha-bench.mjs retention --items 5000 --cycles 10
node scripts/alpha-bench.mjs stress --cycles 100
node --expose-gc scripts/bench/tui-retained-lifecycle.ts --items 5000 --cycles 10 --warmup 1 --runs 1
node --expose-gc scripts/bench/tui-render-baseline.ts --group resize
node --expose-gc scripts/bench/tui-render-baseline.ts --group resize --sample
node --expose-gc --test --test-concurrency=1 tests/tui-retained-lifecycle-benchmark.test.ts tests/alpha-session-replacement.test.ts tests/alpha-markdown-ownership.test.ts tests/alpha-active-quit.test.ts tests/alpha-stream-endings.test.ts tests/alpha-lifecycle.test.ts tests/tui-retained-session-rebuild.test.ts tests/tui-retained-transcript.test.ts tests/tui-final-unmount-cache-owners.test.ts tests/source-invariants.test.ts
```
