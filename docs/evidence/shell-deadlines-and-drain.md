# 前台 Shell 时限和退出后的输出

Windows x64，Node 26.13.0，基线 `31ed30753`。普通宿主机前台命令原本就没有默认期限，但 CodeMode 和 Shell 参数说明都给出了固定秒数的示例。现在两处都说明默认省略 `timeout`。调用者指定的期限仍适用于整条命令，报错区分调用指定、后台默认和后端时限。手动取消、沙箱、后台管理、移交和 CodeMode 的 JavaScript 计时语义保持原样。

## 退出和输出分别验证

用 Git Bash 的 `(sleep 0.35; printf late >&2) & printf early; exit 23` 验证继承管道。两次父进程均在约 43 ms 退出。收尾空闲窗口为 100 ms 时，151 ms 返回 `early` 且输出不完整。改为 1 秒后，409 ms 收到 `earlylate` 和两路 EOF。两次退出码都是 23。构建后的 Bash 工具也完整收到了尾部，普通 Bash、PowerShell 和 CodeMode 描述检查通过。

仅本地 Shell 使用 1 秒退出后空闲窗口。两路 EOF 到达即可完成，仍有数据时刷新原计时器。失去 EOF 时保留已收内容、退出码和未结束的流，继续报告 `SHELL_OUTPUT_INCOMPLETE`。模拟测试覆盖 650 ms 的迟到输出、持续持有 stderr、正常退出和明确中断。另一个测试让 Shell 先以 23 退出，输出尚未结束时到达 0.5 秒期限。计时器在中断前记录是否已观察到退出，保留退出码并提示仍在等待输出。若进程因超时而退出，后到的退出事件不会触发这条诊断。无法据此确定历史会话的管道持有者或精确延迟。没有重放会话或调用在线模型。

## 同机验证

类型检查、12 包离线构建和五种 AOT 适配器检查通过。15 个文件通过 621 项，跳过 9 项平台或在线用例。回归包含 Shell 输出和扩展执行的热路径源码检查。

- 调用链从 CodeMode 或直接调用，经 Bash/PowerShell 共用执行器、进程观察、输出累积与捕获、执行记录和任务管理，到结果展示与释放。策略在命令启动时确定，缺失流及错误文案在结束时生成。退出后只有一个可刷新的空闲计时器，结束时清除监听器和计时器。每块没有新增回调、Promise、AbortController、包装对象、数组、输出复制或重编码。没有新增缓存、轮询或对象池。
- 生产 Shell 基准每种模式 1000 块。前台、后台、可移交前台、已移交的采样字节/块依次为 5918→6152、5503→5416、5615→5559、5339→5255。主要分配位置为 Buffer 和解码。每块 Promise、AbortController 均为 0。完成、失败、取消和销毁后，受控 GC 检查 167 个引用存活 0 个，Windows Job 及进程句柄余量为 0。
- 同机交替执行两个版本各 5 次。每轮 4000 次进程观察，每次退出后通过 PassThrough 写入 1000 个 256 B 块，接收量均为 1,024,000,000 B，GC 后 4000 个进程弱引用存活 0 个。CPU 中位数 360→329 ms，候选首轮 406 ms 高于基线最慢 375 ms。每 800 次采样的堆峰值增量中位数 8,355,056→8,433,976 B，GC 后增量中位数 213,080→212,512 B。基线首次加载堆起点偏高，候选单轮峰值增量最高 12,493,360 B。采样存在波动，不据此宣称性能提升。

## 复验

```sh
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/codemode-session.test.ts tests/shell-process-observation.test.ts tests/shell-result-contract.test.ts tests/shell-observation-hot-paths.test.ts tests/shell-common-compatibility.test.ts tests/shell-explicit-cwd.test.ts tests/bash-error-preview.test.ts tests/bash-streaming-ansi-hot-paths.test.ts tests/bash-output-stream-isolation.test.ts tests/codemode-tree.test.ts tests/codemode-shell-json.test.ts tests/background-shell-tasks.test.ts tests/powershell.test.ts tests/extension-exec.test.ts tests/extension-exec-hot-paths.test.ts
npm run bench:background-shell
```
