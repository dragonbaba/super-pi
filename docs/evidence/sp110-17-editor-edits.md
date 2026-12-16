# SP110-17 · 已校验的编辑器行复用

Windows x64，Node 26.13.0，基线 `2a52b91c9`。接续上游 [#13054](https://github.com/earendil-works/pi/pull/13054)。编辑后按原宽度和粘贴代次验证前后缀，替换变化区间，插入或删除时移动后缀并调整行号。行数不变时还复用区间内对齐的相同行。仅合成窗口可见行和光标。复用原私有行数组，临时行在移动前生成，不创建逐键 Map、回调、Promise、控制器或包装对象。内容变化仍需线性比较。改宽、粘贴代次变化和容量超限走原完整布局，超出 4,096 逻辑行、524,288 单位或 16,384 视觉行丢弃缓存。单条超长行仍需整行折行。

- 1,000 行 138,779 单位，25 次字符输入加渲染，直接载入首轮 16.50→0.329 ms，P50 15.38→0.061，P95 16.58→0.091，超过 16 ms 的帧 7→0。CPU 391→15 ms，GC 33→0 次，堆采样峰值 42.74→23.61 MB，受控 GC 增量 336→329 kB。独立采样每键 18,106,943→68,702 B，首位从 `layoutText` 到 `visibleWidth`。历史输入 P50 15.76→0.029 ms，粘贴标记 0.009→0.010 ms。九组文本、展开值、光标、行哈希一致。直接载入上键 P50 均 0.019 ms，采样 11,502→18,725 B/键，历史下键 14,455→10,189 B/键。
- 额外 ABBA 同机探针模拟 InteractiveMode 的 onChange 全文和 Bash 前缀判断。1,000 行、12 次中文输入、12 次通知，长行分段 12,000→12 次，P50 13.01–13.73→0.078–0.119 ms。释放后旧数组存活 0/2，GC 堆增量旧首轮 1.45 MB、末轮 0.36 MB，新两轮 0.35–0.50 MB。对照旧版随机按键 40,000 步，对照新建布局随机多处编辑 20,000 轮，全部一致。以上为本机补充探针。
- 回归直接计数。修改 1 行只重新分段 1 行，修改首尾 2 行只分段 2 行。覆盖插删、相同行、翻页、容量越界及缩小恢复。5,000 条历史、100 行编辑器、500 帧光标控制均命中 500 次，输出哈希一致，采样 22,520→22,553 B/帧，销毁后引用和缓存记录归零。备用屏 2,000 帧 11,043→10,819 B/帧，20,000 次写队列 123→117 B/次，刷新后活动及待写字节为零。慢写门控 1/0/1，刷新取消后归零。三组 150 帧增长哈希一致，P95 0.216/0.542/0.499→0.259/0.541/0.542 ms。

类型检查、离线构建 12 包和 549 项定向测试通过。跳过两个真实 MXC 音频用例。未测桌面 IME。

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
