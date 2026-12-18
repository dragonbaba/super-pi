# 宿主搜索进程收尾验证

基线 `deeab6aa2`。原先 find 取消时可在进程关闭前返回，实测拒绝时 `closed=false`。grep 达到限制只停止启动器，后代仍可写满管道。现在两个工具[共享收尾逻辑](../../packages/coding-agent/src/core/tools/native-search-process.ts)，等待关闭及已开始的清理。fd 保留原生结果上限。grep 保留最后一条命中的尾部上下文。

Windows x64 和 arm64 直接启动并同步绑定 Job，以下实测使用 x64。正常关闭不轮询，异常停止查询成员计数。无法绑定时暂停读取，等待系统 taskkill 再销毁管道。退出 128 无法确认清理，保留有效命中并提供诊断。#552 在 POSIX 追踪独立进程组至关闭或停止流程结束。后续对关闭时仍存活的后代和未确认退出的处理见[搜索清理异常验证](native-search-cleanup-diagnostics.md)。

## 同机对照

Windows x64，rg 14.1.0，直接调用宿主 grep 搜索同一文件，单行或 30,000 行，每行一个命中，上限 5。各组首轮单列，交错跑 7 个热轮，表中为耗时中位轮的总毫秒和 stdout 字节。相同输入的完整工具结果哈希一致。

| 启动与工作量 | 首轮 ms | 热态 ms | stdout B |
| --- | --- | --- | --- |
| 原生单行 | 19.4 → 27.6 | 19.8 → 19.7 | 1264 → 1264 |
| 原生密集 | 19.9 → 20.5 | 19.5 → 19.6 | 65056 → 8032 |
| Chocolatey 单行 | 42.2 → 45.8 | 42.3 → 41.9 | 1264 → 1264 |
| Chocolatey 密集 | 78.1 → 41.6 | 85.3 → 43.5 | 15975446 → 15937 |

首次使用包含加载原生绑定。仅给原生单行基线强制隐藏窗口，热态增至 27.6 ms。已有控制台时允许继承，无控制台时隐藏窗口。另用[进程基准](../../scripts/bench/native-search-lifecycle.ts)测原生 rg 15 和 Chocolatey 启动器，各 18 次（单行、恰好 5 行、密集），辅助进程、结束后持有的 Job 和进程句柄均为 0。密集组热态中位轮从停止到完成分别为 0.81 / 2.50 ms。

Node 启动器的后代报告 PID 后静默 40 ms 再取消，6/6 次返回时后代已退出，耗时 4.82–5.63 ms。反例中人为等后代启动再绑定，Job 成员数归零时该后代仍存活。直接绑定不能追溯先启动的后代。以上数据不能分解 [#549 冷启动样本](subagent-permission-inheritance.md)的耗时。

## 分配与验证

上下文 4096/1，五对交错进程，每进程 6 次。采样字节/次中位数 150703 → 157623（+4.6%，候选最高 186665），观测堆峰值中位数 21730312 → 22110984 B，进程 CPU 437.5 → 453.1 ms。采样包含 inspector、启动参数和路径解析。新增 Job、回调及清理状态按调用持有。逐行回调有源码门禁。6 条 JSON 保留 3 行 / 74 B，整文件读取和拆分均为 0。受控 GC 后 8 个弱引用目标及 2000 轮排除探针滞留均为 0，4 组监听计数为 0，管道已销毁。

本机类型检查、离线构建、17 个测试文件（206 通过、7 跳过）、托管子代理 28/28（含真实 Windows MXC）通过。另以 CodeMode 会话夹具执行一次 find 与 grep 批次，返回预期文件名和正文。模型使用夹具，POSIX 组长先退出用例由 Linux CI 验证。

```powershell
npm.cmd run check
npm.cmd run build:offline
$suites = 'grep-display-path grep-context-stream grep-context-allocation grep-config-isolation native-execution-policy tui-hot-paths native-search-trust native-search-ignore tools-manager read-path-spellings native-search-lifecycle shell-observation-hot-paths shell-process-observation bundled-extensions source-invariants background-shell-tasks extension-exec-process-tree'.Split(' ')
$files = foreach ($suite in $suites) { "tests/$suite.test.ts" }
node --expose-gc --import tsx --test --test-concurrency=2 @files
node --import tsx scripts/bench/native-search-lifecycle.ts
# 可在上一行末尾追加已安装的启动器绝对路径
foreach ($phase in 'counts','profile','lifecycle') { node --expose-gc --experimental-strip-types scripts/bench/grep-context.ts $phase 4096 1 }
node --expose-gc --import tsx scripts/bench/search-exclusion-paths.ts
```
