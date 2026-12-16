# SP110-16 · 编辑器共享视觉布局

Windows x64，Node 26.13.0，同机 `e280e7193` 对照。适配上游 [#13054](https://github.com/earendil-works/pi/pull/13054) 的导航部分。终端方向键、历史边界和翻页与 Editor.render 共享逻辑行、源偏移、长度及文本。二分定位当前视觉行，越界补全列仍归属自己的逻辑行。按可见范围绘制光标，经过备用屏布局、IME 标记和原子写队列。移动时不再保留另一份映射或将光标位置作为缓存键，左右移动和落点检查直接迭代字素。缓存仍逐行验证，最多 4,096 逻辑行、524,288 UTF-16 单位、16,384 视觉行，改宽、粘贴代次或文本变化需重建。提交、失效和卸载释放。无新增事件回调、控制器、Promise、映射表或包装对象。

另外复现两处错误。单列宽度对单个汉字递归折行导致栈溢出，现在只拆跨行粘贴标记，放不下的字形让位给省略号或光标，源内容不变。粘贴标记换行后撤销曾遗留吸附前列号，下一次下移落在第 1 列而非第 0 列（从零计）。恢复快照会清空吸附列。相应测试先失败再通过。

- 1,000 行、138,779 单位，4 次预热后 25 次按键并渲染。直接载入上键首轮 63.27→0.053 ms，P50 61.76→0.020，P95 63.09→0.033。进程 CPU 1,593 ms→低于计时粒度，堆采样峰值 38.55→22.03 MB，受控 GC 增量 7,104→320 B，GC 108→0 次。另跑分配采样 71,961,857→15,777 B/次，主要分配点从 `buildVisualLineMap` 变为 `moveToVisualLine`。
- 历史下键 P50 170.76→0.016 ms，原最大 225.38 ms，基线波动大。粘贴标记上键 0.015→0.007 ms。九组文本、光标、展开值及画面哈希一致。千行直接输入仍有 19/25 次超过 16 ms，采样 18.10→18.17 MB/次。20 行输入 P50 0.372→0.422 ms。编辑增量留给 SP110-17。
- 独立 ABBA 探针用 1,000 行含 ZWJ 的文本，上键 12 次，从 36 次映射加 12 次布局到两者均零，最终光标一致。P50 51.97–52.75→0.029–0.036 ms。首次旧进程的 GC 后堆增量 1.30 MB，末次 0.21 MB，新实现 0.24–0.34 MB。每次释放后原布局和源数组均 0/2 存活。旧实现仅同步撤销清除吸附列的行为后，40,000 步随机按键、历史、粘贴、改宽和撤销对照通过。以上为本机补充探针。
- 5,000 条历史和 100 行编辑器左右移动 500 帧，缓存命中 250→500，输出哈希一致，采样 33,141→22,852 B/帧，销毁后记录和弱引用均归零。独立备用屏 2,000 帧 10,987→10,816 B/帧，队列 20,000 写 125→117 B/帧。刷新后活动及待写字节归零。慢写门控 1/0/1，刷新和取消后引用为零。三组 150 帧增长哈希一致，中间组 P95 0.550→0.611 ms。

类型检查与离线构建 12 包通过，定向测试通过 547 项，跳过两个真实 MXC 音频用例。未测桌面 IME。

```sh
npm run build:offline
node --expose-gc --test tests/tui-b3-plan-gate.test.ts tests/tui-editor-cache-lifecycle.test.ts tests/tui-render-baseline.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group editor
node --expose-gc scripts/bench/tui-render-baseline.ts --group editor --sample
node --expose-gc scripts/bench/tui-b3-plan-gate.ts --candidate editor-frame --editor-update cursor --editor-lines 100 --measured 500 --warmup 50 --profile
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
