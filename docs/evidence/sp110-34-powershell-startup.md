# SP110-34 PowerShell 7 工具的启动遥测

[上游 #13102](https://github.com/earendil-works/pi/pull/13102) 报告 PowerShell 7.7 在其主机上从 338 降至 315 ms。按 [PowerShell 文档](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_telemetry?view=powershell-7.6)，退出遥测的环境变量必须在进程启动前设置。本机未复现同等提速。按工具隐私行为吸收。

Windows 10.0.26300、PowerShell 7.6.10、Node 26.13.0、MXC SDK 1.0.1。基线 `7f3363d6a` 离线构建。在临时空项目中使用 `nativeFileSession` 和 `sandboxFileSession` 的授权与执行入口，分别调用 Host 内置工具和真实只读、禁网 MXC。三个独立进程，首条核对版本，分别核对值 1、0、缺省。每个进程每种环境交替交换顺序运行 20 对 `[Console]::Write('SP110')`。Host 改测试进程环境，MXC 在首次初始化后改测试实例的来宾环境，单独比较有无变量，不计补丁自身的设置开销。240 次计时结果逐一核对相同文本。

| 工具 | 首次含初始化 ms | 默认 → 退出遥测 P50 ms | P95 ms | 最大 ms | 配对节省中位数 ms | 更快次数 |
| --- | --- | --- | --- | --- | --- | --- |
| Host | 186.77–195.89 | 171.79 → 171.57 | 178.98 → 186.81 | 233.80 → 197.86 | −0.07 | 30/60 |
| MXC | 771.43–787.42 | 341.45 → 340.57 | 363.46 → 356.48 | 374.66 → 362.82 | 4.48 | 36/60 |

Host 尾延迟有增加，MXC 三轮配对中位数分别节省 6.82、4.46、2.96 ms，单对最差多用 31.33 ms。各轮关闭后 MXC 活动进程、保留流和两类 Job 句柄均为零。未测 PowerShell 7.7 或实际遥测流量。

旧工具实测缺省变量为空。候选仅在内置 pwsh.exe 命令启动时默认关闭遥测。Host 保留显式值和钩子环境，MXC 的 shell 策略仅携带规范化布尔偏好，文件工作进程和非布尔字符串不在传递范围。同一集成测试显式绑定探测到的程序，分别在正常 PATH 的 PowerShell 7 和仅有 Windows PowerShell 5.1 的 PATH 下通过，后者保持缺省变量为空。此项位于进程启动阶段，不涉及逐帧或逐输出热路径。类型检查、12 包离线构建、251 项测试通过，Windows 跳过 1 项非 Windows 拒绝测试。另用候选 dist 实测只读和沙箱读写各一次，均通过默认 1、显式 0、非布尔值不传递、工作区保护和资源释放断言。

```powershell
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/powershell.test.ts tests/host-shell-permissions.test.ts tests/shell-explicit-cwd.test.ts tests/shell-result-contract.test.ts tests/background-shell-tasks.test.ts tests/mxc-file-facts-backend.test.ts tests/mxc-workspace-lifecycle.test.ts tests/mxc-output-hot-paths.test.ts tests/mxc-toolchains.test.mjs tests/source-invariants.test.ts
$env:SUPERPI_MXC_LIVE = "1"
$env:SUPERPI_SANDBOX_USE_DIST = "1"
node --experimental-strip-types --test --test-concurrency=1 tests/mxc-workspace-live.test.ts
```
