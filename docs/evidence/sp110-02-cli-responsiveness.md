# SP110-02 · 流式输出时的输入、滚动和取消

2026-12-16，在 Windows x64、Node 26.13.0 上使用 `512e2d823` 的离线构建。[驱动](../../scripts/bench/tui-responsiveness.mjs)通过 node-pty 启动真实 CLI，独立临时 home、80×24 ConPTY、headless xterm。只加载[合成提供商](../../tests/fixtures/tui-responsiveness-provider.mjs)。本项没有修改生产热路径。

## 复跑

仓库根目录完成 `npm run build:offline` 后，使用独立任务临时目录设置子进程 TMP、TEMP、TMPDIR。下列六项各运行一次，再逆序各运行一次。每次重新启动 CLI，JSON 输出到标准输出。需要可用的 Windows ConPTY。

```powershell
node scripts/bench/tui-responsiveness.mjs
node scripts/bench/tui-responsiveness.mjs --slow
node scripts/bench/tui-responsiveness.mjs --heavy
node scripts/bench/tui-responsiveness.mjs --heavy --slow
node scripts/bench/tui-responsiveness.mjs --gate
node scripts/bench/tui-responsiveness.mjs --heavy --gate
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --test tests/tui-responsiveness-provider.test.mjs
```

## 实测

单次操作从发键到 xterm 应用输出且相应屏幕内容可见为止。首个可识别页脚出现后立即输入 Ω，随后 30 次中英文输入。首轮页脚 709.8 ms，首键回显 61.3 ms。12 次启动到首键可见 737.9–771.1 ms，首键本身 44.9–62.8 ms，稳定空闲输入 P95 为 16.1–17.0 ms。未复现[早期探针](tui-render-pi-1.10-audit.md)的偶发 1.6 秒首键。

流式首批为 60 或 1,600 行带加粗和行内代码的中文。后续定时器每 25 ms 尝试追加两行。每次运行测 20 次流式输入、五组 PageUp 和 Ctrl+End、一次 Esc 到取消通知。下表单位为 ms，斜杠分隔正序与逆序的单次结果。滚动取两个方向中最慢的一次。停顿取流式输入期间可见尾行编号没有增加的最长区间，含首尾，排除主动上翻。暂停读取的四次按键单列，其余 16 次计算该组输入 P95。

| 行数和条件 | 流式按键 P95 | 暂停时按键 P95 | 滚动最大 | 最长停顿 | 取消通知 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 60 | 32.1 / 31.3 | — | 46.6 / 47.9 | 60.3 / 62.5 | 70.5 / 46.6 |
| 60 暂停读取 | 33.4 / 35.4 | 220.1 / 216.8 | 47.2 / 48.2 | 235.5 / 242.4 | 62.4 / 46.4 |
| 1,600 | 63.0 / 63.5 | — | 156.1 / 245.5 | 109.6 / 94.3 | 203.0 / 356.6 |
| 1,600 暂停读取 | 107.7 / 109.8 | 217.6 / 218.4 | 156.1 / 278.3 | 281.2 / 286.1 | 326.2 / 447.0 |
| 60 延迟写入 | 141.1 / 137.4 | — | 139.3 / 152.2 | 155.5 / 161.8 | 60.8 / 61.1 |
| 1,600 延迟写入 | 170.6 / 155.3 | — | 295.0 / 307.4 | 150.7 / 158.4 | 434.5 / 418.3 |

`--slow` 每五键暂停读取约 200 ms，实测 199.8–209.8 ms。`--gate` 在首轮请求每 250 ms 用 stdout.cork 暂存写入约 120 ms，结束时立即释放。四轮分别观测 9、19、20、9 个有缓冲字节的窗口，最高 2,426 字节。未观察到 stdout drain，不能据此推断系统管道饱和。独立 5,000 项历史回放在阻塞时保留一帧和一个重绘意图，刷新与中止后相关引用均为零。

12 轮每轮都出现至少 21 次尾行推进，首请求收到取消，下一请求完成 40 个增量且显示 F00080 和完成通知，进程退出码均为 0。较慢的交互会改变取消前追加量，轻载结束于 158–218 行，重载结束于 1,684–1,726 行。该实验衡量响应延迟，不能作为等量渲染吞吐比较。重载下应优先关注 Markdown 和滚动、取消的等待时间。实际桌面绘制、IME 组字、用户扩展和网络模型仍需单独验证。
