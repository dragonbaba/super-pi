# Windows 桌面驱动对比与 MCP 工具目录

2026-12-26，Super Pi 基线 `2bb02eeea` 加本次 MCP 目录修复，Windows 10.0.26300，单屏 1920×1080，RTX 4060 Ti，Node 26.13.0。保留[现有 Windows MCP 入口](../windows-computer-use.md)。未更改用户配置，未接入麦克风或远端模型。

## 发现故障

[DeskDive v0.5.0](https://github.com/lymvista/DeskDive/releases/tag/v0.5.0) 的 `desktop_act.inputSchema` 序列化后占 21,604 个 UTF-8 字节。原单项 16 KiB 检查使整个目录注册失败。移除这条额外检查，继续执行跨页目录总量 2 MiB、缓存文件容量、深度、结构及 SDK 输出校验。启动成功时，原版驱动的 6 个工具均可注册。

本机用静态 MCP 服务复放同一目录。Codex CLI 0.180.0 的 App Server 列出了完整定义。Claude Code 2.1.325 的 `mcp_status` 未列出原始 `desktop_act`，但列出了去掉顶层 `oneOf` 和 `allOf` 的版本。两个客户端均能发现含 66,000 字符说明的简单 schema。只核验了发现阶段。

## 实机结果

通过 Super Pi 的 stdio MCP bridge 和同一 Windows 互斥启动器交替运行 8 轮，每个驱动每轮新建连接。在独立 WinForms 窗口执行两次「自绘按钮点击、中文表单提交」，两次点击落在按钮内不同位置。按窗口实际事件、含首尾空格的随机文字和恰好一次提交验收。每次操作前检查前台与落点窗口，独立检查和测试间隔不计入耗时。表中为最近秩 p50 / p95，单位毫秒。总耗时逐轮相加后再计算分位数。

| 驱动 | 完整轮次 | 冷连接 | 冷连接含首次点击 | 第二次点击 | 第二次表单 | 冷连接加四项操作 |
|---|---:|---:|---:|---:|---:|---:|
| [Windows MCP 1.3.28](https://github.com/sbroenne/mcp-windows/releases/tag/v1.3.28) | 8/8 | 671 / 678 | 794 / 817 | 36 / 41 | 61 / 65 | 1,017 / 1,074 |
| [DeskDive 0.4.2](https://github.com/lymvista/DeskDive/releases/tag/v0.4.2) | 8/8 | 269 / 284 | 579 / 687 | 377 / 389 | 1,143 / 1,166 | 3,220 / 3,385 |
| DeskDive 0.5.0 | 0/8 | 仅 2 次连接成功 | 未完成 | 未执行 | 未执行 | 未完成 |

Windows MCP 使用窗口截图、`mouse_control` 和 `ui_batch`，点击用 3 次 MCP 请求，填表用 2 次。DeskDive 0.4.2 使用完整观察、坐标点击、Unicode 输入与操作后图像，点击用 2 次请求，填表用 5 次。两者各完成 32 项操作。画面范围和动作策略不同，数字反映各自的工作流。未计模型推理，也未验证真人接管或多屏。

0.5.0 在 6 次连接和 2 次首次观察中断开。独立启动同一官方程序，隐藏 HUD 后执行全屏观察也复现进程退出 `0xC0000005`。局部观察 4 个新会话均仅首次成功，第二次均断开。故障发生在多步工作流之前，无法据此判断该工作流速度。未确定崩溃根因。

初测同一坐标快速重复点击，Windows MCP 8 轮都未收到第二个单击事件。增加双击监听后复现了双击事件，系统双击时间为 500 ms。另有早期试点窗口被遮挡，未计入表中。正式对照显式显示测试窗口并核对落点归属。

## 复核

在仓库根目录将子进程临时目录指向专属任务目录，运行 `node --expose-gc --test --test-concurrency=3 "tests/mcp-*.test.ts"` 和 `npm run check`。本次 21 个文件共 566 项通过，类型检查通过。改动只涉及目录发现和缓存校验，未改动热路径。

桌面对照使用临时测试程序。复测时参照[窗口夹具](../../scripts/acceptance/windows-computer-use-fixture.ps1)和[真实驱动连接方式](../../scripts/acceptance/windows-computer-use.mjs)，按上表顺序交替正反运行。用 `deskdive.exe mcp` 测默认显示，用 `deskdive.exe mcp --headless` 隔离 HUD，依次调用 `session_status({})`、`desktop_observe({})`。局部观察单独新建会话，对测试窗口同一 716×382 客户区连续两次传入 `roi`。仅在本机核对图像和回执。
