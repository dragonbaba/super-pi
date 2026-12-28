# 读取范围与验证摘要

## 问题与复现

Windows 工作区的三个验证请求在首条命令前中断。基线 `b81ca9092` 通过已授权的普通读取计算输入摘要，碰到 50 KiB 文本页截断便返回空摘要。只读重放使用原来的 8、5、4 个输入。三次均在第 3 个输入中断，两个文件分别为 58,695 和 60,187 字节。仅用可完整显示的输入作对照，三次均到达命令入口。另一份请求的目标版本已经过期，未读取文件。

## 修复与验证

- [普通读取](../codemode.md)可用 `preview:true` 单独查看本页范围。预检在本地检查内容，返回值不含文件正文、编辑凭据或续读游标。超限提示位于正文前，不占源文件行号。已知文件大小超限时，默认本地整文件请求在批量读取前报告大小。确切行界需检查文本后才能知道。显式限制、分行、UTF-8、单行超限和行内续读分别处理。
- [代跑验证](../native-swarm-design.md)通过原有授权通道识别宿主的验证请求。原生读取使用一个最多 256 KiB 的缓冲区流式计算完整输入摘要。前后两次读取分别检查文件身份、路径和长度。自定义读取不回退到直接访问本地文件。已阻断或过期的请求返回诊断，复用请求 ID 不会再次执行命令。
- 候选只读重放在命令入口截断执行，原三次请求均成功取得摘要，17 次输入读取无正文，版本已过期的请求仍被拒绝。两个超限文件的预检与实际页一致，分别从第 1,133 和 1,043 行续读。未在原项目重新执行命令。
- 本地模拟模型与实际宿主测试覆盖了超限输入、追加文件末尾、命令失败、重复验证及仅预检后编辑被拒绝。默认扩展下 CodeMode 预检后可正常读取、编辑。类型检查和 11 个包的离线构建通过，AOT 检查 5 个适配器，Bun 对可选的 `supports-color` 给出警告。扩展回归 1,059 通过、42 跳过、0 失败，含未运行的真实 MXC 与平台相关用例。热路径检查 140 通过。

- 空文件预览曾显示 `1-0`，末尾换行时可能反复指向同一空行。未截断的预览现按选中的源文件行计算范围。覆盖空文件、LF 与 CRLF 结尾、单独选中空行、跨空行续读和零行预览。
- 100,000 字节的单行文件通过两个别名读取，原提示没有标明请求路径。现按请求时的拼写显示带引号的路径，避免将其拼入命令。Windows 实测删除首个别名后，两次读取第二个别名均只显示当前名称。另验证了窗口提示后的首行、续读行和超过 2 MiB 的编辑，保留不可续用的文件版本必须重新读取的约束。

## 分配和生命周期

同机三轮，基线与候选每轮在同一个 10 MiB 文件的开头和中间交替读 240 次，每次 18 行、1,151 个字符且续读游标可用。另测 16 次全文件摘要并中途取消 1 次，完整摘要均与一次性计算结果相同。采样包含测试框架。表中峰值与回收后堆取三轮最大值。

| 场景 | CPU ms，按运行顺序 | 采样分配 B/轮 | 峰值堆 B | GC 后堆 B | 每轮回收弱引用 |
| --- | --- | ---: | ---: | ---: | ---: |
| 基线窗口 | 360 / 359 / 391 | 12,281,904–14,672,168 | 8,126,768 | 6,291,288 | 720/720 |
| 候选窗口 | 328 / 344 / 390 | 12,508,400–13,203,088 | 8,112,760 | 6,313,120 | 720/720 |
| 完整摘要与取消 | 94 / 93 / 109 | 1,829,520–2,049,872 | 7,722,848 | 6,271,736 | 34/34 |

首次采样偏高，第三轮候选窗口采样略高于基线。窗口主要分配在 `readWindow`、文件读取和查找换行，摘要主要在文件读取和异步文件系统调用。两种工作量不同，不比较提速。单独的窗口分配基准完成 24 次读取，整文件副本和行数组项均为 0。中止和错误路径回收 11/11 个弱引用。四种工具更新场景末帧均正确，未留调度任务。

## 复跑

以下命令适用于已安装依赖的隔离副本。原项目只读重放及对照采样为附加探针，仓库回归使用合成文件。

```powershell
$env:SP_SWARM_RUNTIME = 'bun-aot'
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=2 tests/native-file-revisions.test.ts tests/native-file-service.test.ts tests/read-evidence-result-boundaries.test.ts tests/read-windowing.test.ts tests/tool-result-read-recovery.test.ts tests/codemode-default-config.test.ts tests/committed-file-revisions.test.ts tests/evidence-ledger-read.test.ts tests/evidence-ledger-boundaries.test.ts tests/evidence-ledger-benefit-path.test.ts tests/read-spelling-notice.test.ts tests/mutation-contract-recovery.test.ts tests/file-batch.test.ts tests/batch-path-semantics.test.ts tests/batch-result-boundaries.test.ts tests/batch-review-boundaries.test.ts tests/file-change-recovery.test.ts tests/read-path-spellings.test.ts tests/swarm-preview.test.ts tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-runtime.test.ts tests/swarm-worker.test.ts tests/swarm-admission.test.ts tests/swarm-panel.test.ts tests/evidence-ledger-session.test.ts tests/evidence-ledger-source-invariants.test.ts tests/worker-dock.test.ts tests/bundled-extensions.test.ts tests/skill-metadata-retention.test.ts tests/codemode-r2-description.test.ts tests/codemode-independent-batch.test.ts tests/codemode-session.test.ts tests/tool-result-presentation-ui.test.ts tests/tool-loop-repeat.test.ts
npm run test:hot
node --expose-gc --experimental-strip-types scripts/bench/read-windowing.ts allocation
node --expose-gc --experimental-strip-types scripts/bench/read-windowing.ts gc
npm run bench:tui-tool-leaf-allocations
```
