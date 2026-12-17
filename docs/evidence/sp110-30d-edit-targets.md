# SP110-30d · 编辑目标和预览生命周期

基线 `6163c4dbf`，Windows x64，Node 26.13.0。用 `tests/edit-targets.test.ts` 复现五组失败。自定义后端编辑成功，预览却查找本机文件。原生与沙箱沿用了本机 SDK 的预览。异步预览能在执行出错后替换错误内容。无效 UTF-8 可生成无法执行的差异。已按绝对路径读取项目内 `~/文件` 后，守卫仍因 SDK 将其展开到主目录而报 ENOENT。

- 交互入口通过 AgentSession 选择渲染器，ToolExecutionComponent 处理参数、完成和结果，释放时清理派生状态。原生和沙箱由 SessionFiles 提供标题，保留执行方的预检、确认结果和展开摘要，避免占用批次释放钩子。远端、沙箱及没有调用渲染器的覆盖工具不生成本机文件链接。原生链接按字面路径解析。
- 只有默认本机 SDK 在完整参数、结果未结束时发起预览。预览使用执行方 cwd、读写权限、相同的严格解码、去 BOM 和换行匹配。错误路径返回错误结果。每个组件只保存当前预览，用任务序号、参数、待处理标志和生命周期代数拒绝晚到结果。A→B→A 发出 3 次，接受 1 次，丢弃 2 次。终态、释放后不再接收旧结果。Promise 和完成回调只属于预览请求，标题渲染函数在模块初始化时创建。已结束的重绘不再序列化编辑内容。
- 守卫按原生字面路径模式进入 SDK 队列，保留原始参数、批准目标与写入前复核。取消时等待读取结束再放行同一目标，写入 0 次，独立目标可以继续。`@` 始终保留。对照 [b6ec4209](https://github.com/earendil-works/pi/commit/b6ec4209)，只有 `@a b.txt` 时用全角空格可读到它，原始全角拼写的单次和批量编辑失败且未改动文件。本项未把兼容读取扩展到写入。

## 同机验证

- 真实 ToolExecutionComponent，分别载入基线与候选的 edit、edit-diff、render-utils，`@input.txt` 中 `before` 重复 512 次，替换为 `after` 重复 512 次。一次本机预览、一次确认结果，100 列，预热 200 次后 1,000 次 invalidate + render。时间与分配各按基线、候选、候选、基线执行。输出 SHA-256 前缀均为 `206b06ca4bc4f9a4`。首帧 1.52–1.60 → 1.44–1.52 ms，P50 0.101–0.103 → 0.100–0.101 ms，P95 0.118–0.132 → 0.115–0.120 ms，CPU 110–141 → 109–125 ms。分配采样 92,954–93,166 → 81,450–82,584 B/次，主点均为 breakLongWord。采样堆峰值最高 42.22 → 41.73 MB，强制 GC 后增量最高 104,392 → 93,808 B，4 个缓存字段均释放。
- production-alt 2,000 帧采样 11,124 → 11,187 B/帧，队列 20,000 帧 114.6 → 115.7 B/帧。回放刷新和中止后待处理引用均为 0。三组 paced 各写 150 帧，最终哈希相同，P95 0.222/0.527/0.508 → 0.223/0.544/0.528 ms。通用负载略慢，不能据此推断全局加速。沙箱和远端使用真实渲染器搭配离线后端，未连接真实 MXC、SSH 或模型。

## 复跑

`npm run check`、`npm run build:offline` 通过，12 包。20 个相关测试文件 542 通过。核心用例 `node --expose-gc --test --test-concurrency=1 tests/edit-targets.test.ts tests/tui-async-owner-closeout.test.ts tests/file-change-preview.test.ts tests/file-mutation-queue-v3.test.ts tests/allocation-cleanup-hot-paths.test.ts tests/source-invariants.test.ts`。帧基准使用 `node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200`，同目录 `tui-frame-queue-allocations.ts`、`tui-full-replay-backpressure.ts` 和 `tui-paced-real-leaf.ts --timing-only --growing --deliveries 150`。
