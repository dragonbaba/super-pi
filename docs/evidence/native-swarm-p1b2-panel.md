# P1-B.2 · Swarm 管理面板验证

2026-12-21，Windows x64、Node 26.13.0，基于主线 `f66977942` 的本地候选。团队摘要留在底栏，用户通过 `/swarm ui` 查看成员、时间线和证据，按 E 纠偏、K 终止。操作方式与可见性见[设计契约](../native-swarm-design.md#72-状态栏面板用量)。

## 交互和生命周期

- 类型检查、12 个包离线构建、编译产物导入和 371 项本地回归通过。包含真实 MXC 代跑、编译 Worker 对本地模拟供应商的休眠返修，以及使用测试终端的生产交互入口。未向真实模型发送请求。
- [交互测试](../../tests/swarm-panel.test.ts)在同一活跃团队上开关 32 次，24 次 Esc 返回，8 次由权限审批接管。对面板和帧数组各保存 32 个弱引用，6 次跨事件循环的受控 GC 后存活 0/64。再次打开后停止团队可自动关闭。聊天行数不变，打开、查看和关闭没有模型调用。
- [带数据的团队测试](../../tests/swarm-team.test.ts)在有待确认页、验证请求和盲组终态的团队上再开关 32 次，6 次受控 GC 后存活 0/64。旧页与待办保持一致。揭示前看不到初判，揭示后才能阅读。时间线保留最近 64 条活动，不保存完整命令和输出。纠偏仅唤醒目标，粘贴和未绘制的确认不会终止成员。观察者故障不破坏收件或排空。
- [编译 Worker 测试](../../tests/swarm-preview.test.ts)中，作者跨休眠累计 55 token，验证者 44，符合本地夹具的 9 次用量回报。没有为面板再写一份用量记录。

## 分配和渲染

调度器状态、已受理信件与单次模型用量结算通知挂载的面板。成员投影按变更更新，时间线最多 64 条，每条摘要预览 192 个 UTF-16 单元。关闭时解除团队和板面的订阅，清除行、输入、分页、摘要和帧引用。未打开时只保留成员计数与时间等基础数据。没有向供应商增量、工具进度、底栏每帧路径添加监听或轮询。

[组件基准](../../scripts/bench/tui-swarm-panel.ts)用 4 名模拟成员、80 条便笺、120×40 视口，每个场景预热 500 次，独立运行 3 轮。使用 V8 采样，间隔 1,024 字节，含被回收对象。

| 场景 | 重绘请求 / 帧数组替换 | 采样字节/帧，中位数（范围） | 总墙钟中位数 | 进程峰值 RSS 范围 |
| --- | --- | ---: | ---: | ---: |
| 20,000 次稳定读取 | 0 / 0 | 0.84（0.84–1.01） | 0.44 ms | 89.8–90.6 MiB |
| 5,000 次上下切换 | 5,000 / 5,000 | 7,260（7,162–7,306） | 74.21 ms | 105.0–106.9 MiB |

稳定路径命中原数组并直接返回。新增闭包、Promise、AbortController、包装对象和临时数组均为每稳定帧 0。采样含 inspector 和计时开销，不能由采样值推断绝对零分配。稳定阶段进程 CPU 低于计时分辨率，切换阶段 62–94 ms。首版切换单轮约 21,087 字节/次，主要在 `truncateToWidth`。对能直接显示的文字跳过截断并复用分隔线后，主要分配来自行拼接、填充与换行。脏帧允许可见行数组及当前证据的有界分页。没有引入对象池。

从组件到终端的路径为挂载、`requestRender`、`TuiAltScreen` 浮层合成、终端帧队列和写出。以下两项为原有独立夹具，分别覆盖队列和生产渲染器，未挂载 Swarm 面板。它们校验共享路径，不能替代上面的面板测试。两组各测 5,000 帧，预热 500 帧。

| 指标 | 主线 | 本地候选 |
| --- | ---: | ---: |
| 64 KiB 队列采样字节/帧 | 202.89 | 218.04 |
| 队列 P95 | 0.0015 ms | 0.0012 ms |
| 5,000 条历史混合交互采样字节/帧 | 31,172 | 31,300 |
| 混合交互 P95 | 0.1038 ms | 0.0998 ms |
| 混合交互峰值 RSS | 131.82 MiB | 130.87 MiB |
| 释放后受控 GC 堆增量 | 8,338,408 B | 8,369,824 B |

队列采样上升约 7.5%，主要采样点是计时函数。两端该脚本和队列源码相同，追加 5 次测得 206.99–218.98 字节/帧。队列均完成 5,000 次写入，排空后活动和待写槽均为 0。混合夹具主要采样点为选区高亮与按列裁切，采样增加约 0.41%。两次都生成 5,000 个帧字符串，共 985,000 个 UTF-8 字节，最大 197 字节，活动写入高水位 1，待写高水位 0。全视口数组复制和全历史回退均为 0，释放后仪表化引用均为 0。仅单机样本，不据此宣称整机性能提升或无内存增长。

## 复跑

在仓库根目录的 PowerShell 中设置本次专用临时目录后顺序执行。真实 MXC 项需要可用的 Windows 沙箱。

```powershell
npm run check
npm run build:offline
$env:SUPERPI_MXC_LIVE = "1"
$names = @(
    "swarm-team", "swarm-preview", "swarm-host", "swarm-worker",
    "swarm-admission", "swarm-panel", "allocation-cleanup-hot-paths", "cache-overlap",
    "tui-alt-layout-allocation", "tui-alt-overlay-selection-allocation", "tui-frame-hot-paths", "tui-frame-queue",
    "tui-hot-paths", "tui-interactive-reference", "tui-secondary-panels", "tui-protected-panels",
    "tui-real-hot-paths", "tui-resource-panels", "bundled-extensions"
)
$files = $names | ForEach-Object { "tests/$_.test.ts" }
node --experimental-strip-types --expose-gc --test --test-concurrency=1 $files
1..3 | ForEach-Object { node --expose-gc --experimental-strip-types scripts/bench/tui-swarm-panel.ts }
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-queue-allocations.ts --frames 5000 --warmup 500
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --items 5000 --frames 5000 --warmup 500 --alt-control mixed
```
