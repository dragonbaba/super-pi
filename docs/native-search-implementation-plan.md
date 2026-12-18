# 宿主文件搜索一致性与进程生命周期实施计划

**已完成，保留作历史计划。** 从 [#549](https://github.com/dragonbaba/super-pi/pull/549) 的 `00ea4a31c4` 开始，依次合并了 [#550](https://github.com/dragonbaba/super-pi/pull/550)、[#551](https://github.com/dragonbaba/super-pi/pull/551) 和 [#552](https://github.com/dragonbaba/super-pi/pull/552)。后续见 [#553](https://github.com/dragonbaba/super-pi/pull/553) 的[清理异常验证](evidence/native-search-cleanup-diagnostics.md)及[停止期间的错误处理验证](evidence/native-search-stop.md)。

| 顺序 | 分支 | 交付条件 |
| --- | --- | --- |
| A | `fix/grep-relative-path-display` | 正文、上下文、文件树和统计能区分同名文件 |
| B | `fix/grep-non-git-ignore` | 目录搜索遵守项目忽略规则，保留嵌套仓库边界 |
| C | `fix/native-search-process-lifecycle` | 两个宿主工具都能收尾，取消和早停可验证，错误可区分 |

实施记录见 [A 路径与统计](evidence/grep-relative-path-display.md)、[B 忽略规则](evidence/grep-non-git-ignore.md)和 [C 进程收尾](evidence/native-search-process-lifecycle.md)。

保留 [#549 的权限语义](evidence/subagent-permission-inheritance.md)、工具发现与可执行文件授权、MXC 行为和现有工具参数。交互界面与其他包的同类前缀判断另行评估。

## A · 路径与文件统计

- 在 [grep.ts](../packages/coding-agent/src/core/tools/grep.ts) 复现根目录与四个子目录中同名文件的冲突。五个命中应给出五个独立路径，覆盖 `..CAFÉ`、`..secret-other`、`...other` 和普通目录。对比零上下文、流式上下文与自定义读取。
- 按平台识别完整父路径段。单文件返回文件名，真正越出搜索目录、跨盘符或跨 UNC 共享时只显示文件名。目录内路径统一显示正斜杠。
- 每次文件切换复用一次相对路径计算。排除匹配先于显示格式化、正文解码及上下文缓存。保留原始路径作为缓存键，自定义读取的 `formatBlock` 复用已记录的显示路径。保持原始执行路径和授权绑定。
- 检查 [分配测试](../tests/grep-context-allocation.test.ts) 的函数覆盖与 [上下文基准](../scripts/bench/grep-context.ts) 的五个插桩点。保留 `fileCache` 创建与写入、JSON 解析、缓冲区构造和字节累加的匹配文本。测试正反例同时检查正文与 `details.files`、`fileCount`、`matchCount`。

## B · 非 Git 工程的忽略规则

- 从 [find.ts](../packages/coding-agent/src/core/tools/find.ts) 提取共享 Git 边界判断。目录从目标开始，单文件从父目录开始。逐级查找 `.git` 文件或目录至文件系统根，每次异步查询后检查取消。执行前重验授权。
- 仅在没有 Git 祖先时传 `--no-require-git`。保留父目录规则、反选、隐藏文件、glob 和显式单文件语义。标准目录规则和匹配子项的规则分别测试。禁止默认追加 `--no-ignore-parent`、空结果重试或硬编码工程目录。
- `.task-tmp` 有仓库祖先。用可控的存在性查询覆盖非 Git 分支并截获真实启动参数。在隔离候选中临时移除新增参数，断言相应回归失败，再恢复并验证。仓库内用嵌套 Git 夹具证明默认参数保留内部命中。另以仓库外非 Git 工程做脱敏只读对比，分别报告候选文件、有效命中和耗时。

## C · 进程归属与收尾

共用调用级进程资源管理，保留 `rg` 的 JSON 解析、尾部上下文及 `fd --max-results` 的原生限制。正常路径直接启动已授权的搜索程序，不增加版本探测、下载、全局 PATH 缓存或额外 IPC 宿主。

### Windows

1. 首选直接启动后立即绑定 Job。复用 [Windows Job 绑定](../packages/coding-agent/src/utils/windows-shell-job.ts) 和模块内初始化后只读的 64 位限制结构。保留现有 Shell 先绑定再派发的顺序。准备阶段可异步，准备后统一检查取消并在启动前重验授权。启动到绑定之间没有异步等待。取消、撤权、启动失败均释放预备句柄。
2. 正常 `close` 后保留完整输出及退出码，终止本次 Job 的剩余成员并关闭句柄，无定时轮询。记录 API 失败，区分已释放句柄与已观测成员归零。提前停止、取消或异常执行一次有界清理，确认成员退出并释放资源。
3. 不支持的平台、绑定不可用或失败时释放未绑定资源，保留真实启动错误。仅对仍由本次调用持有且有有效 PID 的进程使用绝对路径 `System32/taskkill.exe /F /T` 兜底。先停止业务解析、暂停读取，避免先杀启动器或销毁管道。等待清理再关闭管道。缺少 PID、已收到退出事件时不按旧 PID 发起终止。退出码 128 不能独立确认清理，也不能覆盖有效搜索结果。
4. 后绑定无法追溯先启动的后代。用启动器与受控延迟绑定反例单独验证实际后代，不把 Job 归零视为全树证明。创建时指定 Job 留作后续评估。

### POSIX 与公共契约

- 仅对本次独立创建并追踪的进程组使用 [stopOwnedProcessGroup](../packages/coding-agent/src/utils/shell.ts)。组长先退出时保留组归属，正常关闭后验证无残留，停止路径确认进程组消失后再取消追踪。清理失败应如实可见。
- 正常完成、达到上限、取消、启动失败和传输错误统一收尾。重复停止共享同一个清理结果。保留最后一个命中的尾部上下文，等待流关闭及已启动的异步清理再完成调用。取消保持 `Operation aborted`，无匹配、正则错误和启动失败分别报告。后续调用不继承旧状态。
- 检查启动拦截夹具和基准，区分搜索、辅助清理和禁止的发现探针。保留真实子进程与授权检查次数断言。

## 验证与交付

采用有针对性的场景组合。A 验证显示与去重。B 验证普通 Git、非 Git、嵌套仓库、worktree、通配符、反选及显式目标。C 验证自然结束、密集早停、静默取消、上下文、错误、包装程序、fd 取消、重复调用、短搜索先退出、后代先创建及 `close` 早于清理完成。用便携夹具覆盖 CI，Windows 本机另测原生程序与 Chocolatey，POSIX 在对应平台实测。上层抽测主代理、CodeMode 与托管子代理。

- 先跑最小失败回归，再按影响执行 `npm run check`、`npm run build:offline` 和相关测试。构建与依赖 dist 的测试串行。按 [测试文档](testing.md) 由 CI 执行完整分片。
- A/C 覆盖 `native-execution-policy`、`grep-context-stream`、`grep-context-allocation`、`grep-config-isolation` 和 `tui-hot-paths`。B/C 覆盖 `native-search-trust`、`tools-manager`、`read-path-spellings`。C 补跑 `source-invariants`、`bundled-extensions`、`shell-observation-hot-paths` 及相关子代理回归。
- 遵守 [热路径契约](performance/hot-path-allocation-contract.md)。运行 `grep-context.ts` 的 counts、profile、lifecycle 及路径排除基准。记录工作量、首次和热态、CPU、峰值与保留内存、流量、句柄与受控 GC。分别衡量正常完成、达到上限和静默取消，结果相同才比较耗时。
- 每项更新脱敏证据与 [文档索引](README.md)。C 补注 [历史 60.7 秒样本](evidence/subagent-permission-inheritance.md)，保留原始测量并说明启动器后代与管道的影响。冷缓存和实时扫描各自贡献尚未分离。
