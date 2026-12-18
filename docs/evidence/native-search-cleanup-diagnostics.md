# 宿主搜索清理异常验证

基线 `154335e9f`。Windows x64，Node 26.13.0。向真实子进程的 Job 收尾注入故障，旧版有三项回归失败。fd 部分输出丢失清理诊断，异常退出后的清理错误覆盖取消，正常关闭异常覆盖有效结果。已修复并验证下一次搜索独立。另测 fd 非零退出且无输出、正则错误、回退命令的参数与退出 128、Job 重复关闭和自定义读取期间取消。

- [共享收尾](../../packages/coding-agent/src/core/tools/native-search-process.ts)等待进程关闭和清理。取消保留 `Operation aborted` 及清理原因。失败保留原错误并附清理诊断。可用结果保留正文，附提示与 `details.cleanupError`。实测缺失程序依次发出 ENOENT 和 close，符合 [Node 启动失败契约](https://nodejs.org/api/child_process.html#event-close)。
- POSIX 组长正常或异常退出后可能留下已关闭标准流的同组成员。仅对本次创建的组收尾。无法确认时共用一个不维持事件循环的定时器，每秒探测一次，确认组消失或进程关闭时解除跟踪。退出兜底仅发送组信号。Linux 专项用例覆盖两种退出码和未确认状态转换。
- [忽略规则回归](../../tests/native-search-ignore.test.ts)在 Git 工作树内截获 fd 参数，本地和 CI 的参数测试都以 Node 子进程替代 fd。隔离候选临时移除 find 的 `--no-require-git` 后断言失败，恢复后通过。

## 本机验证

类型检查与离线构建通过。18 个测试文件初测 214 通过、10 跳过。相关 6 个文件复测 47 通过、4 跳过，托管子代理 28/28（含真实 Windows MXC）。另验证 find 的 1 条与 21 条路径在折叠及展开状态下均展示一次清理提示。原生 rg 与 Chocolatey 启动器各 18 次，均无辅助进程、未确认清理或残留 Job / 进程句柄，首次样本计入异常统计。单行首次分别为 14.9 / 52.5 ms，热态中位数为 7.0 / 42.4 ms。3 万行取前 5 条的热态中位数为 6.4 / 40.5 ms。

逐行解析到上下文保留、结果显示与释放沿用原有回调。新增监听按搜索注册，诊断在结束时合并，正常逐行处理未新增闭包、Promise、容器或全文复制。4096/1 的 6 条 JSON 保留 3 行 74 B，无整文件读取或拆分。8 个弱引用目标、4 组监听器与 2000 轮排除探针均无滞留。五对交错进程各跑 6 次，中位采样字节/次 164521 → 168500（+2.4%，候选范围 148172–179525），观测堆峰值中位数 22005432 → 22089120 B，进程 CPU 中位数 468.8 → 453.1 ms。采样含 inspector 和进程参数处理，不据此推断提速。

在[前次验证命令](native-search-process-lifecycle.md#分配与验证)的 17 文件列表追加 `extension-exec-hot-paths`。复跑核心用例可用以下命令。

```powershell
node --expose-gc --import tsx --test tests/native-search-lifecycle.test.ts tests/native-search-ignore.test.ts tests/grep-display-path.test.ts tests/grep-context-allocation.test.ts
node --import tsx scripts/bench/native-search-lifecycle.ts
```
