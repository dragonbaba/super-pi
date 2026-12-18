# 搜索停止与预览验证

基线 `53e60f40f`，Windows x64，Node 26.13.0。停止时关闭读取器可能同步触发事件。原先只有异步清理返回后才设置停止标记，清理期的流错误也会覆盖命中或原始错误。现在[搜索进程](../../packages/coding-agent/src/core/tools/native-search-process.ts)在关闭读取器之前标记停止，只忽略此后的管道错误，保留进程错误、停止前读错、取消和清理诊断。grep 在查找程序后复查取消。

基线有 5 个失败用例。候选通过类型检查、离线构建和 15 个文件的 152 项测试，5 项跳过。实测真实 rg 读取 3 万行取 5 条，在 Job 和强制回退的 taskkill 路径上注入 ECONNRESET，均保留 5 条。taskkill 返回 0。另测退出 128、同步重入、正则错误和下一次搜索。流错误由探针注入，未测自然出现率。

折叠预览单独显示完整的尾部诊断，覆盖 grep 的 100/101 个文件、find 的 1 和 17–21 条路径、两种换行和组合提示。无诊断时 36 对展开与折叠渲染哈希均与基线一致。

逐行回调无新增闭包或 Promise。管道监听按调用注册和移除。预览逐行扫描，省去拆分和切片数组。4096/1 上下文解析 6 条记录，保留 3 行 74 B，无整文件读取或拆分。8 个弱引用目标、4 组监听和 2000 轮排除探针均无滞留。五对交错进程各搜索 6 次，采样字节/次中位数 153495 → 163457（+6.5%，候选范围 148275–187283），堆峰值中位数 22014888 → 22061456 B，进程 CPU 中位数 546.9 → 453.1 ms。采样包含 inspector 和启动参数处理。原生 rg 与 Chocolatey 各 18 次，单行首次 13.7 / 51.4 ms，热态中位数 6.4 / 42.6 ms，无未确认清理或残留句柄。

```powershell
node --expose-gc --import tsx --test tests/native-search-lifecycle.test.ts tests/grep-context-allocation.test.ts tests/tui-hot-paths.test.ts
foreach ($phase in 'counts','profile','lifecycle') { node --expose-gc --experimental-strip-types scripts/bench/grep-context.ts $phase 4096 1 }
node --import tsx scripts/bench/native-search-lifecycle.ts
node --expose-gc --import tsx scripts/bench/search-exclusion-paths.ts
```
