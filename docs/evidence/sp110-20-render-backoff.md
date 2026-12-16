# SP110-20 · 持续重帧下的内容调度

Windows x64，Node 26.13.0，`c3b61eeda` 与本项候选。同机各自离线构建。原实现连续 40 ms 的内容帧仍以 16 ms 为目标，渲染结束就能排下帧，终端写入完成又会立即唤起。三个模拟时钟回归先在旧版失败。

适配 [#13053](https://github.com/earendil-works/pi/pull/13053)。InteractiveMode 的消息和工具更新经 requestRender 合并。每个 TuiBase 用五个双精度数记录 performRender 中布局、视口、差分、内容和光标合帧至 TerminalFrameQueue.submit 返回的耗时，不计异步写等待。零初值使至少三次高成本才退避，按起点间隔取中位数两倍，限制在 16–100 ms。停止清零。纯视图变化不入样本，ScrollView、选择、滚动条、改宽按 16 ms 提前已有定时器，键盘和粘贴用 nextTick。ProcessTerminal 写完成后，有余量的重内容帧继续等待，交互意图立即交接。agent_end 的 flushTerminalFrames 和 stop 直接收尾。沿用已有回调、单定时器和一个待绘意图，未增加每帧闭包、Promise 或包装对象。

## 同机实测

- [固定节拍驱动](../../scripts/bench/tui-render-cadence.ts)每 5 ms 到达一次，共 400 次，每版依次运行 24、1、24 ms 人工同步负载。均单调推进并完整显示第 400 次，释放后队列三项为零。重载约 2.03–2.05 s，66/66 → 36/36 帧，CPU 1422/1640 → 843/938 ms，最长帧起点间隔 32.6/32.4 → 63.8/63.2 ms。堆采样峰值增量约 1.78–1.83 → 1.77–1.78 MB，受控 GC 后约 169 → 162 kB。CPU 降低来自合并更多中间帧。轻载 87 → 90 帧，最长间隔均约 32 ms，短时 CPU 156 → 16 ms 波动大，不推断单帧提速。
- 等量检查中，三组增长流各写 150 帧，末帧哈希逐组一致，P95 0.233/0.550/0.508 → 0.219/0.538/0.504 ms。生产备用屏 5,000 项、2,000 帧 P95 0.0455 → 0.0447 ms，采样 10,941 → 11,160 B/帧，首位均为 layoutComponent。进程峰值 RSS 108.5 → 108.2 MB，minor/major GC 均 2/1，释放后堆增量 1.34 → 1.35 MB，屏幕和组件引用均归零。队列 20,000 帧 116.7 → 116.1 B/帧。完整回放受阻时一写、零待写、一意图，冲刷和中止后无帧引用。
- [CLI 合成提供商](sp110-02-cli-responsiveness.md)每版每条件一次，1,600 行 ConPTY。普通、暂停读取、暂存写入三组输入 P95 分别为 31.3/31.5/126.3 → 31.4/31.9/123.9 ms，暂停期间另计 218.9 → 216.8 ms。滚动最大 47.1/46.7/141.6 → 46.5/46.5/129.0 ms，取消 75.8/90.5/103.1 → 77.3/91.9/94.2 ms。首键 45–61 ms。每次均取消后再完成 40 次增量，正常退出。取消前增量数不同，未见 stdout drain，暂存写入仍超百毫秒。该场景未证明稳定加速，无法代表实际桌面、IME 和在线服务。

## 复跑

设置独立子进程临时目录，运行 `npm run check` 和 `npm run build:offline` 后执行下列命令。另运行了布局、滚动、选择、粘贴、退出和生命周期等测试，本地合计 541 通过。

```powershell
node --expose-gc --test --test-concurrency=1 tests/tui-frame-queue.test.ts tests/tui-frame-hot-paths.test.ts tests/source-invariants.test.ts tests/tool-result-presentation-ui.test.ts
node --expose-gc scripts/bench/tui-render-cadence.ts
node --expose-gc scripts/bench/tui-render-cadence.ts --cheap
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
node scripts/bench/tui-responsiveness.mjs --heavy
node scripts/bench/tui-responsiveness.mjs --heavy --slow
node scripts/bench/tui-responsiveness.mjs --heavy --gate
```
