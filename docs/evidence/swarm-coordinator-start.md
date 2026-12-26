# Swarm 普通任务首轮派工

## 复现与修复

基线 `42d6ddae3`。主模型可以直接在 CodeMode 中独自处理任务。菜单开启团队和普通 `/swarm <任务>` 都缺少明确的协调指引。旧候选 `host.ts` 文件对象 `9d814ae2b` 补上了指引，仍需先查询成员。完成 Verify 后直接布置双文件修改时，宿主拒绝模型派出的两名作者。另用 10 次简单问答复现 10 条隐藏提示共 4,440 个字符，停用后重建历史仍能看到全部提示。

最终候选的 Git 文件对象为 `host.ts` 的 `e1c6289ed`、`members.ts` 的 `0617c5218`、`team.ts` 的 `baa4c8fae`、`agent-session.ts` 的 `a12fadb97` 和 `sdk.ts` 的 `899da0ebb`。空闲时接受普通输入会恢复默认策略。仍在工作、暂停或有待处理的盲组等情况保留原策略。可用路由和职责随协调器系统提示提供，权限与可用性仍在派工时核对。共享成员只需五个字段。Chat Completions 的额外提醒只进入当前请求，10 轮后新增历史提示为 0。已有会话中的旧提示未改写。

## 真实主模型选择

每场新建合成目录和编译版交互会话，关闭扩展、项目上下文、技能和重试。只读题检查 `parser.ts` 空字段和 `renderer.ts` 特殊字符，各给一个复现与建议。修改题要求空字段解析为 null 并转义 HTML。均未提示并发。记录主模型得到工具选择的耗时。用生产准入与调度器运行派工，本地模拟成员以短任务标记重叠和交接，不启动收费子模型。CodeMode 只记录选择，不执行生成的脚本。未测真实成员完成任务的质量和总耗时。

### DeepSeek 4.1 Flash

官方 `deepseek/deepseek-flash` high。旧候选的同题对照要先单独调用 `models` 再 `spawn`。两次修改分别为 4.438 和 4.652 秒，只读为 3.559 秒。均派工成功。以下为本次优化中各候选的全部 6 个请求，每次最多输出 1,024 token。

| 提示与场景 | 秒 | 输出 token | 观测 |
| --- | ---: | ---: | --- |
| 仅系统提示，菜单修改 | 22.040 | 262 | 先选 CodeMode |
| 仅系统提示，直接只读 | 19.632 | 640 | 直接派两名调查员 |
| 增加当次提醒，菜单修改 | 38.983 | 617 | 直接派两名作者，未派验证者 |
| 增加当次提醒，直接只读 | 3.396 | 880 | 直接派两名调查员 |
| 明确验收要求，菜单修改 | 8.511 | 1,024 | 达到探针上限，没有完整工具调用 |
| 明确验收要求，Verify 后普通修改 | 2.319 | 515 | 派两名作者和一名验证者，验证者重复列出两名作者，旧校验拒绝 |

四次直接返回 `spawn`，其中三次在当时的候选上接纳。长尾明显，不能从减少请求数推断实际提速。最后两次使用 `host.ts` 文件对象 `9e793632f`。随后用相同成员名称、依赖和字段结构本地复现最后一例。最终候选接纳三人，两名作者先运行，验证者待两人完成后开始。只将恰好覆盖全部同批作者的重复声明规范为默认等待，缺名、重复和陌生名字仍拒绝。没有在此修改后再次请求官方 DeepSeek。6 次请求的 `input / output / cacheRead` 合计分别为 36,703 / 3,938 / 3,072。

### Astra 订阅对照

`openai-codex/gpt-6.3-astra` low。本轮 14 次请求，含中间候选将只读调查员用作前置作者而被拒的一例，随后明确串行任务直接处理。最终候选 5 场各用 1 次请求，`input / output / cacheRead` 合计为 23,261 / 548 / 4,480。

| 最终场景 | 秒 | 结果 |
| --- | ---: | --- |
| Verify 后普通修改 | 5.296 | 直接提交两名作者和验证者，3 人接纳，验证者最后启动 |
| 三文件依赖 | 6.683 | 解析器与渲染器先启动，调用方等待解析器，验证者最后启动 |
| 直接只读 | 4.519 | 两名调查员同时启动 |
| 明确串行 | 2.900 | 直接读取，未派工 |
| 空模型池 | 2.946 | 直接处理，未查询模型或派工 |

历史用量单独统计。此前旧候选初测 DeepSeek 8 次，`input / output` 为 36,286 / 3,191，缓存未汇总。旧候选三场对照追加 6 次，`input / output / cacheRead` 为 18,202 / 2,838 / 21,632。旧候选 Astra 初测 13 次，追加 12 次。上述用量字段不代表实际账单。

## 回归

最终候选通过类型检查和离线构建。Windows 下 374 项相关测试通过，0 跳过。覆盖编译工作进程同批并行、真实 MXC 合成验证命令、权限、阶段切换、提示重建和 Astra 唤醒与压缩恢复。改动位于任务接纳、请求准备和派工校验，未改动逐事件、逐帧或大结果处理热路径。以下命令复跑本地验证，不调用收费模型。

```powershell
npm run check
npm run build:offline
$env:SUPERPI_MXC_LIVE = "1"
$files = (Get-ChildItem tests/swarm-*.test.ts).FullName
node --expose-gc --experimental-strip-types --test --test-concurrency=2 @files tests/compaction-request-epoch.test.ts tests/tool-result-contextual-budget-source-invariants.test.ts tests/tool-result-presentation-source-invariants.test.ts tests/source-invariants.test.ts tests/openai-completions-strict-default.test.ts tests/provider-contract/completions-reasoning-details.contract.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
```
