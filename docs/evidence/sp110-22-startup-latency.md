# SP110-22 · 分开定位首屏和首键延迟

Windows x64，Node 26.13.0，离线构建 `23dc3a5ef`。在 32 次启动中，未重现早期 1.6 s 首键和[上一次](sp110-21-highlight-startup.md)的 6.18 s 首屏。原异常没有分段数据，原因仍未确定。没有证据将其归因于语法加载、Defender 或网络。本次只修改测量工具和测试，未改生产热路径。

[驱动](../../scripts/bench/tui-responsiveness.mjs)每轮使用两个独立进程和两个 80×24 ConPTY。首个进程使用新建的临时 home 和空编译缓存目录，第二个复用该目录。两次都启用 Node 编译缓存。没有清操作系统缓存。最小组运行 dist CLI 和一个合成提供商。扩展组运行 scripts/superpi.mjs，带仓库自带扩展和同一提供商。两组都关闭会话持久化、工具、MCP、上下文文件、技能、模板和在线刷新。每次检查 xterm 可见权限页脚、输入 Ω 并等待回显、清空、执行退出、零模型请求和退出码 0。

## 五轮交替对照

每轮先后互换两组顺序。表中为毫秒中位数。首屏、首键合计逐次求和后再取中位数。子进程通过[仅在基准中注入的模块](../../tests/fixtures/tui-startup-timing.mjs)收集 SP_TIMING 的数值。跨进程时间采用同机单调时钟。

| 指标 | 最小冷 | 最小热 | 扩展冷 | 扩展热 |
| --- | ---: | ---: | ---: | ---: |
| 起点到 spawn 返回 | 17.9 | 17.3 | 18.0 | 18.9 |
| 起点到子进程预加载入口 | 47.5 | 43.9 | 43.6 | 46.3 |
| 预加载后至交互前扣除 main 计时 | 561.2 | 440.9 | 566.5 | 440.9 |
| main 计时合计 | 56 | 38 | 267 | 190 |
| 其中 createAgentSessionRuntime | 50 | 30 | 259 | 184 |
| 嵌套的 extensions 计时 | 11 | 8 | 215 | 156 |
| 交互前打点到可见页脚 | 44.6 | 46.4 | 45.7 | 45.2 |
| 起点到可见页脚 | 703.4 | 571.5 | 921.1 | 725.7 |
| 首键发出到回显 | 14.9 | 15.3 | 31.5 | 31.8 |
| 起点到首键可见 | 718.3 | 586.4 | 952.6 | 757.5 |

首轮最小冷启动 719.4 ms，扩展冷启动 903.9 ms。20 次到首键可见合计 574.7–959.0 ms，单键最大 47.3 ms。最小组加载 1 个模块、1 个工厂，扩展组为 23 和 24。extensions 从资源重载开始，包含发现、导入与工厂间的时间。上表第三行包含模块加载、CLI 前置准备和 main 计时以外的构造等，不能全部算作解析。各行有嵌套，不能相加。

本地模型选择仅 0.37–0.47 ms。扩展组 10 次中有 7 次合成提供商的 session_start 在页脚可见后才开始，最晚约 11.9 ms。仅记录页脚会漏掉部分交互等待。未测试线上模型、用户环境、真实桌面绘制和 IME。

## 文件系统和后续判断

另跑三轮配对，共 12 次，仅跟踪交互前七种同步 fs API 的最外层调用，排除嵌套重复计时。计数不含未走这些 API 的内部操作和异步 I/O。ENOENT 仅统计异常，不含返回 false 的情况。耗时与上表重叠。最小冷/热分别 8,025/8,020 次，累计中位 117.9/98.1 ms，抛出 ENOENT 3/1 次。扩展冷/热分别 10,650/10,487 次，累计 197.2/148.8 ms，ENOENT 328/326 次。单次最长 2.57 ms。

独立一次带栈归类的扩展冷/热对照中，各有 324 次缺失经过 jiti，215 次读取 package.json，109 次 statSync 候选探测，失败调用累计约 9.7/5.0 ms。无足够收益依据绕开依赖的解析规则。若长停顿再现，先按预加载前、main 前后、资源加载、首屏后四段比较同一启动路径。优先保留异常所在那一轮的数值。常规启动可另测推迟非交互模块导入和扩展激活的可行性，须保持首个请求的工具和扩展行为。

## 复跑

设置独立临时目录，离线构建后按上述轮数和顺序运行。无文件跟踪的两条命令各五轮，启用文件跟踪的各三轮。`npm run check` 通过，本地 60 项通过，两个 POSIX 信号用例在 Windows 跳过。原有 1,600 行三组流式基准均取消并完成下次请求，首键 13.2–28.5 ms。

```powershell
node scripts/bench/tui-responsiveness.mjs --startup
node scripts/bench/tui-responsiveness.mjs --startup --bundled
node scripts/bench/tui-responsiveness.mjs --startup --traceFs
node scripts/bench/tui-responsiveness.mjs --startup --bundled --traceFs
node --expose-gc --test --test-concurrency=1 tests/tui-responsiveness-provider.test.mjs tests/alpha-cli.test.ts tests/cli-version-entry.test.ts tests/alpha-startup-quit.test.ts tests/alpha-startup-faults.test.ts
```
