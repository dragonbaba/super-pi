# 只读调查交接与团队面板收起

Windows x64，Node 26.13.0，基线 `5c2b6b21e`。原面板可能在零驻留时一直显示阻塞、休眠和历史完成数。旧记录只有“尚无结论”，不足以确定当时的阻塞原因。用脱敏的四人状态和本机固定回答分别复现面板与消息上限路径。

## 行为和边界

- 一名普通成员休眠、两名完成、一个共享读者耗尽消息容量。进程排空前保留驻留名额，通知未被接纳前仍有阻塞。协调器接纳本次 `context_limit` 后，未交卷的调查交回，完成数仍为 2。历史和摘要可查，工作进程为零，输入区面板占零行。只看状态或读结果不会清除告警。
- 用编译版 Worker、交互式会话、本地 SSE 和 64 次读板调用达到消息边界。主代理只收到一次交接，查询后得到未交卷的明确信息，未重启子进程。默认 AOT 和强制 Node 均通过。未使用真实模型或在线 MXC。
- 投递失败、旧通知、同伴派工、明确重新指派、终止、作者中断、审批和验证独立覆盖。通知由原有唤醒通道按对象身份确认，旧回执不能改变后续任务。待发集合每个共享观察员最多一项，排空后并入一次通知，重新指派、终止或销毁时撤回。待处理审批、验证、争议、返修和配额继续可见。

## 同机验证

类型检查、12 包离线构建及五种适配器启动通过。相关测试通过 191 项，跳过 1 项在线 MXC。热路径 27 个测试文件共 140 项通过。

审计路径为 Worker 返回、SwarmTeam 交回和唤醒确认、WorkerActivity 与普通子代理进度、InteractiveMode 绑定、WorkerDock、输入区 VStack、TuiAltScreen、TerminalFrameQueue 和 ProcessTerminal。新增回调按团队创建，阻塞标签来自固定分类，状态改变时才查找首个阻塞者。正常稳定帧新增闭包、Promise、AbortController、包装对象、数组和整帧复制均为零。缓存限一帧和两名预览成员，收起时释放预览和旧帧，沿用单个 5 秒或 15 秒计时器。无新轮询或对象池。

同机面板基准各预热 500 次，基线三轮、最终候选五轮取中位数。两版稳定渲染 100,000 次均无新帧或刷新，采样 0.178 → 0.219 B/次，CPU 低于计量精度。变化 5,000 次均产生 5,000 帧和刷新，采样 4,423 → 4,412 B/次，分配主要在宽度裁剪、迭代器、render 与 detail。CPU 47 → 31 ms，候选范围 31–47 ms。峰值 RSS 96,620 → 97,068 KiB，回收后堆 16,025,368 → 16,042,624 B。基线首轮峰值 107,680 KiB，回收后堆 20,221,408 B。早期候选有一次 125 ms，最终版把空闲判断放到缓存命中之后。每轮受控 GC 均释放两项被跟踪引用。采样含测量开销，不据此推断整体加速。

独立队列和生产渲染各 20,000 帧，采样分别为 118.17 → 123.04 和 9,373.22 → 9,391.32 B/帧。生产渲染峰值 RSS 149,594,112 → 133,242,880 B。队列和活跃写入峰值 1，待写峰值 0。两项结束时活跃和待写字节均为 0，生产渲染释放后的保留引用为 0。

## 复跑

```powershell
npm run check
npm run build:offline
$files = (Get-ChildItem tests -File -Filter 'swarm-*.test.ts').FullName
$files += @('tests/worker-dock.test.ts','tests/alpha-task-quit.test.ts','tests/native-swarm-bench.test.ts')
node --expose-gc --experimental-strip-types --test --test-concurrency=2 $files
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
npm run bench:tui-frame-queue-allocations
npm run bench:tui-frame-allocations
```
