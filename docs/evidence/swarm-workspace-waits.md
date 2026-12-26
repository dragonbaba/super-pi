# 工具排队与单文件并发

仅用 read、edit、find 也曾出现“等待命令”。现在队首依次显示等待读取和等待写入，队列从两项减到一项后清空。绑定到明确目标的宿主机 read 与独立单文件修改可以重叠。同一路径的两份读保护要全部归还，别名、硬链接、未绑定读取、取消和关闭均有回归覆盖。编译后的四人场景核对了授权路径和成员身份。

## 分配与回收

Windows、Node 26.13，比较 0a1ea5f9c 与 f3d03f4c9 上的候选工作区。审查路径为委派注册、主控调度、工具排队、WorkerActivity 通知、WorkerDock 选行和计时、TUI 渲染及写队列释放。新增的委派记录按授权存活，路径计数与释放函数按单次操作存活，队首摘要随交接、撤销或关闭清空。进度和帧路径每次新增回调、Promise、取消控制器、包装对象及数组均为零。沿用帧缓存，变化时仍生成至多两行。无需对象池。

| 同机测试 | 基线 | 候选 |
| --- | ---: | ---: |
| 三轮各 100,000 次稳定调用产生帧数 | 0 | 0 |
| 5,000 次状态变更产生帧数 | 5,000 | 5,000 |
| 变化帧采样分配中位数，B | 4,431 | 4,375 |
| 三轮 CPU，ms | 32 / 31 / 32 | 32 / 47 / 47 |
| 峰值 RSS 中位数，KiB | 115,140 | 116,576 |
| 回收后堆中位数，B | 20,261,392 | 20,268,672 |
| 5,000 帧混合布局 P95，ms | 0.1045 | 0.1045 |
| 混合布局采样，B/帧 | 31,339 | 31,319 |
| 混合布局峰值 RSS，B | 152,715,264 | 153,804,800 |
| 混合布局释放后堆增量，B | 8,391,184 | 8,379,240 |

独立等待切换样本生成 5,000 帧，4,560 B/帧，CPU 47 ms，峰值 RSS 117,292 KiB，回收后堆 20,243,200 B。主要采样点是 truncateToWidth、迭代器和 render。每轮面板均释放两份弱引用。普通状态切换两轮 CPU 和峰值内存上升，不据此推断渲染提速。混合布局销毁后引用清零。预生成写队列均写完 5,000 帧，清空后活动与待写字节均为零，采样 216 → 209 B/帧。并发结论来自交错次序验证，未测真实模型耗时。

## 复跑

```powershell
node --expose-gc --experimental-strip-types --test tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-preview.test.ts tests/worker-dock.test.ts tests/tui-frame-hot-paths.test.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-worker-dock.ts --waits
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-allocations.ts --items 5000 --frames 5000 --warmup 500 --alt-control mixed
node --expose-gc --experimental-strip-types scripts/bench/tui-frame-queue-allocations.ts --frames 5000 --warmup 500
```
