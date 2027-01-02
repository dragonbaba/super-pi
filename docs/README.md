# Super Pi 文档导航

这里按读者要完成的任务组织 Super Pi 文档。根目录的 [README](../README.md) 是当前源码运行方式、能力状态和限制的入口；[English README](../README.md) 与 [中文 README](../README.zh-CN.md) 共享同一组事实。

文档的当前、已交付历史、退役历史与待核对状态见[文档状态](documentation-status.md)。

## 开始使用

- [项目首页（English）](../README.md)：定位、快速开始、认证、模型选择、目标项目启动方式和边界。
- [项目首页（简体中文）](../README.zh-CN.md)：中文对等版本。
- [本地构建](building.md)介绍构建入口、依赖顺序、内置扩展预编译、增量清理与目录迁移验证、会话界面路径、并发控制和失败处理。
- [Kimi 与 OpenCode Go 离线构建修复](evidence/offline-kimi-opencode-catalog-2026-11-19.md) 记录模型目录刷新后的编译错误、修复及验证。
- [OpenCode 默认模型](evidence/opencode-served-defaults.md)记录 Zen 和 Go 的服务目录核验、自动选择和恢复行为。
- [DeepSeek 与 OpenCode 模型目录](evidence/deepseek-opencode-model-catalogs-2026-12-09.md)记录官方模型核验、旧条目清理和离线验证。
- [模型目录时效审计](evidence/model-catalog-freshness-2026-12-09.md)记录各提供商的已确认下架项、刷新机制和待复核差异。
- [OpenAI Codex 订阅模型目录](evidence/openai-codex-catalog-2026-12-09.md)记录旧模型退役、隐藏模型和官方目录核对结果。
- [GPT-6.3 Astra 订阅与 API 目录验证](evidence/codex-astra-63.md)记录路由选择、上下文上限、实际输入支持和分层价格。
- [Astra 音频请求验证](evidence/astra-audio-requests.md)记录订阅的三种音频输入、API 离线验证和缓存边界。[长会话与压缩](evidence/astra-audio-lifecycle.md)记录音频省略校验、断线重建和资源释放。
- [Astra 订阅音视频复测](evidence/astra-subscription-media-2026-12-26.md)对比原生 `video_read` 与 CodeMode 片段读取，记录原生音频验证和拒绝后的续聊修复。
- [OpenRouter 生图请求路由](evidence/openrouter-image-endpoint.md)记录模型端点、旧目录记录、图像响应和内存验证。
- [离线模型目录恢复](evidence/recovered-model-catalog.md) 记录静态目录新增条目和现有模型参数的来源及校验。
- [沙箱路径与网络](execution-environments.md#路径网络与工具安装)：工作区绝对路径、来宾 cwd、全局网络开关和依赖安装。
- [Coding-agent 说明](../packages/coding-agent/README.md)：全屏退出、Windows PowerShell、扩展观察者和运行时细节。
- [Windows PowerShell 与操作中断](evidence/host-powershell-interruption.md)记录工具可用性、终端中断回放和渲染开销。
- [终端对话框与会话树键盘输入](evidence/dialog-key-decoding.md)覆盖 Kitty、xterm、删除键改绑和输入性能。
- [只读 AST 搜索](evidence/ast-search.md)记录适用任务、真实模型对照、性能及验证方式。
- [连字符开头的文件名补全](evidence/fd-completion-pattern.md)覆盖实际 fd 搜索和忽略规则。
- [WSL 图片粘贴和 Git 分支更新](evidence/wsl-terminal-defaults.md)记录环境识别、挂载盘监听和探测次数。
- [GNU Screen 终端色彩](evidence/screen-color-mode.md)记录终端能力识别和实际输出的 ANSI 颜色格式。
- [Markdown 引用前景色](evidence/markdown-quote-colors.md)覆盖嵌套列表、HTML、公式、窄屏换行和渲染开销。
- [CodeMode 诊断来源](evidence/codemode-diagnostic-origin.md)记录异常传播、独立失败和非零退出的验证。
- [CodeMode 调用与后台任务查询](evidence/codemode-task-status-guidance.md)记录从完成通知查询原任务的回归验证。
- [前台 Shell 的时限与输出收尾](evidence/shell-deadlines-and-drain.md)记录默认参数、明确限时、迟到输出和未关闭管道的回归验证。
- [CodeMode 首次 Bash 调用与宿主权限确认](evidence/codemode-bash-host-temp.md)记录 Git Bash 临时文件与确认框默认选项的验证。
- [模型能力参考](model-capabilities.md)：模型输入模态、工具调用、推理、[GPT-6.3 Astra 思考模式与会话统计](model-capabilities.md#gpt-63-astra-agent-modes)、上下文、缓存和 provider 能力。
- [DeepSeek 思考模式的历史回传](evidence/deepseek-thinking-history.md)覆盖带工具的连续请求与模型切换边界。
- [Claude Chat Completions 签名回传](evidence/completions-reasoning-details.md)覆盖流式分块、会话恢复和模型切换。
- [Gemini 签名编码](evidence/gemini-signature-encoding.md)记录同一模型下一次请求对 URL-safe Base64 的回传。
- [Provider 短暂故障的重试](evidence/provider-transient-recovery.md)覆盖 Google 响应异常、网关 SSE 中断和 Bedrock 节流。
- [WebSocket 1012 与跨提供商重试](evidence/provider-disconnect-recovery.md)记录 Codex 按轮重连、断流与认证失败的区分、工具执行次数和传输量。
- [Codex WebSocket 连接时限](evidence/codex-websocket-lifetime.md)记录换线和压缩历史的早期对照。[响应途中断线恢复](evidence/codex-websocket-interruption.md)记录当前的换线余量、会话重试和未执行工具的显示。
- [请求体字节上限](evidence/decoded-request-body-limit.md)记录 OpenCode Go 返回字节数时的重试和缩减行为。
- [Pi 1.7 回放与压缩](evidence/pi-170-replay-compaction.md)记录工具调用回放、压缩判定和长会话恢复的变更及验证。
- [会话内思考强度](evidence/pi-170-thinking-effort.md)记录支持路由的请求前缀和离线性能对照。
- [流式分隔符扫描](evidence/pi-170-fragmented-input.md)记录 Codex SSE、RPC JSONL 和终端粘贴的扫描量、分配及回收结果。
- [分支摘要配置](branch-summaries.md)：输出额度、历史输入预留、推理预算和空结果处理。
- [Responses 压缩修复计划](responses-compaction-repair-plan.md)与[订阅对照和跨模型复现](evidence/codex-compaction-chain-2026-12-19.md)记录压缩后续接、用量和摘要策略验证。参见[冻结候选的 Astra 实机复验](evidence/codex-compaction-chain-2026-12-19.md#冻结候选的-astra-实机复验)。[按供应商选择摘要](../packages/provider-aware-compaction/README.md)说明同路由缓存和跨供应商授权。
- [自动压缩百分比](auto-compaction.md)默认 85%，按供应商和模型保存。文档说明缓存计量、状态栏阈值和[压缩后仍达阈值时的处理](auto-compaction.md#压缩后仍然达到阈值)。
- [底部状态栏](../packages/statusline/README.md)说明推理档位、上下文和用量显示。[工具事件回归](evidence/statusline-tool-activity.md)记录移除工具计数后的布局与刷新检查。
- [压缩后上下文钩子验证](evidence/responses-context-hooks-2026-12-20.md)覆盖工具执行后的自动续接、重启恢复、请求预览和跨账户回退。
- [Swarm 唤醒后的 Codex 压缩](evidence/codex-wake-compaction.md)记录工具续接时的指令一致性、压缩前校验和中断后的会话恢复。[唤醒后的工具发现](evidence/swarm-wake-prefix.md)验证下一轮请求仍保留协调说明。

源码交付的最短路径是：在仓库根目录运行 `npm.cmd ci` 安装依赖、`npm.cmd run build:offline` 构建本地运行时，再通过 `npm.cmd run superpi` 启动。更新源码后的重建和 `--offline --version` / `--offline --help` 检查见[中文首页](../README.zh-CN.md#更新已有源码后重新构建)。`.task-tmp` 是开发临时目录，与 `packages/*/dist/` 构建产物分开。包内 README 如果保留面向独立 npm 包或上游 Pi 的安装片段，应视为包级参考；源码 checkout 的正式入口以根 README 和 `scripts/superpi.mjs` 为准。

## 模型、认证和 provider

- [AI/provider API](../packages/ai/README.md)：provider 集合、模型目录、认证解析、工具调用、图片输入和自定义 provider。
- [新增内置 provider](../packages/ai/README.md#adding-a-new-provider) 的贡献者指南涵盖模型目录、认证、传输协议和契约测试。
- [模型能力参考](model-capabilities.md)：能力字段和模型目录说明。
- [CLI 帮助源码](../packages/coding-agent/src/cli/args.ts)：CLI 参数、`--list-models`、`--mode`、工具范围和环境变量清单。
- [认证命令源码](../packages/coding-agent/src/cli/auth-command.ts)：`auth check`、`auth print-api-key` 和 `auth print-bearer-token` 的职责与参数。
- [按模型解析 CLI 凭据](evidence/model-only-credential.md)覆盖环境变量、自定义模型、OAuth 类型与同名模型。
- [Super Pi 配置资源](../.sp/config/README.md)：仓库随源码加载的 package 列表与个人配置边界。

`/login` 用于交互式 provider 认证，`/model` 用于选择模型；`auth print` 命令会输出凭据，适合明确的外部集成，不应作为首次配置教程中的普通步骤。

## 工具、权限和项目上下文

- [Shell 命令何时需要确认](execution-environments.md#shell-命令何时需要确认)说明完全权限下的直接执行、显式规则、受限模式和 Auto 的只读判断。[Shell 权限回归](evidence/host-shell-authorization.md)记录复现和验证结果。
- [批量编辑和写入示例](codemode.md#批量编辑和写入)说明 `edit`、`write` 的两种模式和沙箱快照。[权限与批量写入回归](evidence/host-output-and-batch-guidance.md)记录验证结果。

- [Codemode 使用说明](codemode.md)涵盖脚本变量作用域与结果恢复、中文联网主题与不联网查询的工具选择、可选工具与媒体格式发现、运行前提与文件版本检查、长输出保存和分页、顶层任务工具、树状卡片、图片、[音频引用](codemode.md#音频引用)与[本地 WAV 读取验证](evidence/astra-local-media.md)、[Windows 解码器查找](codemode.md#音频引用)、[压缩音频与轨道探测验证](evidence/astra-local-decoder.md)、[视频片段](codemode.md#视频片段)和[音画时间验证](evidence/astra-timed-frames.md)、批处理核验和分支存储。
- [CodeMode 图片和分页回归](evidence/codemode-image-pagination.md)记录大图传递、末页判断和文本预算。
- [CodeMode 执行前预防](evidence/codemode-preflight-guidance.md)记录模型说明与会话回归验证。
- [CodeMode 脚本诊断与命令退出状态](evidence/codemode-runtime-diagnostics.md)记录语法错误、已执行命令的输出恢复和非零退出回归。
- [CodeMode 源码运行边界](evidence/codemode-runtime-source-boundary-2026-11-17.md)：取消独立源码字符拦截，保留 VM、时间、协议和取消边界，验证完整长脚本与失败后的下一次执行。
- [自动压缩百分比验证](evidence/auto-compaction-percentage-2026-11-17.md)：供应商/模型隔离保存、触发边界、缓存前缀及查询/footer 分配和释放证据。
- [压缩边界与保留尾部](evidence/compaction-request-boundaries-2026-11-18.md)：失败长脚本的边界精简、自动压缩预览预算、请求用量代次、失败后的停止与恢复及跨供应商前缀验证。
- [压缩后恢复历史](evidence/resume-compacted-history-2026-11-18.md)：恢复完整当前分支的界面历史，保留摘要、避免重复尾部，并验证归档和模型请求不变。
- [批量目录保留受保护元数据](evidence/file-batch-protected-retention-2026-11-18.md)：继续普通后代、报告保留路径、校验沙箱回执，并消除旧会话中重复的子调用错误。
- [CodeMode 输出数据契约](evidence/codemode-output-contract-2026-11-17.md)：执行事实与展示/解析错误分离，原始捕获和 MCP 数据分页，完成项不重放及引用生命周期。
- [CodeMode 纯文本溢出恢复](evidence/codemode-text-recovery.md)记录写入失败后的执行状态和模型端恢复路径。
- [CodeMode 批读示例与模型对照](evidence/codemode-batch-guidance-2026-11-19.md) 记录下一轮可见的正文、部分失败和三文件任务的实测轮次。
- [CodeMode 独立批量调用](evidence/codemode-independent-batch-2026-11-17.md)：逐项完成、只汇总失败诊断，保留普通权限/取消/调度和成功项不重试。
- [命令入口与重复预检退役](evidence/command-interface-retirement-2026-11-17.md)：移除重复 rg/Git 前端、参数解析和路径预检，统一使用原生检索与普通 shell。
- [恢复会话后的当前工具契约](evidence/current-tool-contracts-2026-11-17.md)：历史名称精确查找、停止重复发现、隔离临时快照索引，并保留固定请求前缀与已完成结果。
- [恢复会话时的模型与本机搜索](evidence/resume-model-and-local-search-2026-11-18.md)记录首条消息前的模型恢复与 Windows 本机搜索自动发现验证。
- [压缩后的用量校准与请求余量](evidence/compaction-usage-epoch-2026-11-17.md)：校验当前压缩代次的供应商用量，修复连续工具调用和新请求的阈值检查，避免历史参数反复序列化。
- [CodeMode 存储容量恢复](evidence/codemode-store-recovery-2026-11-17.md)：查看键名和占用、独立清理、失败写入不提交以及成功工具不重放。
- [后台任务](background-tasks.md)介绍 Swarm 主控的后台命令、任务结果、并发调度、取消和会话生命周期。[后台命令回归](evidence/swarm-background-shell.md)记录接纳、排队和清理结果。[显示与性能验证](evidence/background-task-display.md)记录回放和内存检查。[成员工具验证](evidence/delegated-shell-guidance.md)覆盖前台参数、误调用恢复和原生搜索选择。
- [子代理权限继承与 `auth.json` 防护](evidence/subagent-permission-inheritance.md)记录托管子代理退役 `child-guard` `tool_call`、`read` 拒绝规则覆盖、父侧 `auth.json` 精确拦截与祖先搜索排除、脱敏只读探针与离线回归结果。
- [宿主搜索实施计划（已完成）](native-search-implementation-plan.md)记录路径显示、非 Git 工程忽略规则和进程生命周期三个 PR 的交付范围。
- [grep 路径与统计验证](evidence/grep-relative-path-display.md)覆盖同名文件、双点前缀目录、跨根路径与上下文。
- [宿主搜索忽略规则验证](evidence/grep-non-git-ignore.md)覆盖仓库外搜索、worktree 标记、反选与嵌套仓库。
- [宿主搜索进程收尾验证](evidence/native-search-process-lifecycle.md)覆盖启动器后代、取消、早停与资源释放。
- [搜索清理异常验证](evidence/native-search-cleanup-diagnostics.md)覆盖二次错误、部分结果和进程组关闭。
- [搜索停止与预览验证](evidence/native-search-stop.md)覆盖管道重置、发现期间取消和多行警告。
- [子代理用量核算](evidence/subagent-session-usage.md)记录父会话统计、缓存命中率、后台完成以及增量渲染的验证结果。
- [并发提示接纳](evidence/concurrent-prompt-admission.md)记录用户输入与后台完成同时到达时的排队、上下文归属和图片草稿恢复。
- [会话树可编辑消息](evidence/tree-editable-targets.md)记录当前叶节点返回编辑器、分支摘要范围以及长历史上的遍历成本。
- [人工交互持续等待](evidence/human-approval-wait-2026-11-14.md)：TUI/RPC 忽略旧对话超时，原生审批、沙箱联网及项目信任持续等待；取消后的迟到答复不授予联网权限，旧测试及工具提示同步修正。
- [Auto 风险筛选与会话排查](evidence/session-auto-risk-review-2026-11-15.md)：普通操作免去模型审查，风险元数据沿 CodeMode 子调用传递；记录文档续页错误和历史缓存证据的边界。
- [会话故障与远端压缩核实](evidence/session-lifecycle-compaction-2026-11-16.md)：浏览器工作目录占用、子代理入口误导、压缩失败诊断、批量文件逐项预检与失败汇总，以及真实 Codex 压缩验证的边界。
- [恢复会话后手动 Codex 压缩](evidence/codex-resumed-compaction-2026-11-16.md)：无旧运行实例的成功请求记录时，直接提交完整历史进行原生压缩；保留已有连接的严格一致性检查和工具不重放边界。
- [原生压缩与 CLI 钩子超时](evidence/native-compaction-deadline-2026-11-16.md)：原生压缩操作脱离 30 秒安全钩子期限，保留 veto 截止、provider 超时、主动取消和实际收尾所有权。
- [搜索工具解析与重复探测](evidence/search-tool-resolution-2026-11-16.md)：按可执行文件元数据解析 rg/fd，去除版本探测子进程，保留真实搜索验证并指导模型复用环境事实。
- [子代理执行期限与编排指引](evidence/subagent-lifetime-2026-11-16.md)：移除总执行计时器，保留等待/通信/清理边界；用现有纠偏、检查点和完成通知复用成功成果。
- [子代理后台接纳与完成唤醒](evidence/subagent-background-admission-2026-11-18.md)：后台条件、前台调用和空闲主代理唤醒验证。
- [Codex 续传、缓存计量与 PowerShell 行结构](evidence/codex-cache-turn-routing.md)覆盖轮内重连、用量缺报、长保留和跨脚本统计读取。
- [Codex Astra 与 Sol 的指令缓存](evidence/codex-cacheable-instructions.md)记录 6.3 Astra 在线压缩前后的命中、32 轮离线工具与续接回归、6.2 路由对照和相邻请求诊断。
- [Astra 特殊思考模式验证](evidence/astra-thinking-modes.md)记录同任务时钟提醒、压缩后追加说明、Ultra 工具允许列表与定向委派的脱敏观测、离线校验及历史数据限制。
- [Windows 桌面操作](windows-computer-use.md) 包含驱动配置、按需发现、窗口选择和会话交接。另见[UIA 控件复用与批处理实测](evidence/windows-uia-2026-12-26.md)、[DeskDive 实测与 MCP 工具目录修复](evidence/desktop-driver-2026-12-26.md)、[驱动对比与单屏验收](evidence/windows-computer-use-2026-11-19.md)和[早期能力核实](evidence/computer-use-assessment-2026-11-16.md)。
- [脚本输出与缓存诊断](evidence/session-script-cache-2026-11-16.md)：区分成功命令与截断 JSON 后处理错误，修正记忆查询误激活浏览器；显示记录的缓存用量和响应绑定的客户端变化。
- [固定工具入口与按需契约](evidence/tool-prefix-guidance-2026-11-16.md)：稳定普通本地/MCP 工具前缀，区分注册名与脚本别名，明确发现状态、当前契约和其他缓存边界；对照 Codex、Claude 与 OpenCode。
- [跨 provider 工具前缀矩阵](evidence/provider-prefix-matrix-2026-11-16.md)：全部十类 API 的实际发送回归，稳定工具与规则顺序、能力和 Skills 提示，覆盖真实替换及 MCP 刷新。
- [会话管理](../packages/extensions/session-management/README.md)说明 `/manage-sessions` 的选择、占用保护和清理流程。[命令变更验证](evidence/session-commands.md)覆盖当前会话和历史会话两个入口。
- [连续请求的缓存用量](evidence/cache-turn-profile.md)说明 `/session-status` 浮层的浏览方式，以及未命中输入与输入净增长的统计范围。
- [复制/移动的缺失父目录](evidence/post-review-file-parents-2026-11-13.md)：复用 write 的建目录身份清单、共享父目录和失败回执。
- [历史计划　文件操作、CodeGraph 退役与旧记忆清理](file-ops-codegraph-memory-cleanup-plan.md)：按 B → A → C 交付；B 在 #296、A 在 #297 已审核、通过原有 CI 并合并，见[B 的证据](evidence/codegraph-retirement-2026-11-12.md)和[A 的证据](evidence/file-operations-v3-2026-11-13.md)。C 的批量清理实现及本机验证见[C 的证据](evidence/memory-bulk-cleanup-2026-11-13.md)，最终交付状态见[PR #298](https://github.com/dragonbaba/super-pi/pull/298)。当前文件工具接口见[会话权限与沙箱](execution-environments.md#文件结果的完整性)。
- [任务历史持久化](task-history-persistence-plan.md)：有界记录、重启后的中断状态及不自动重跑的恢复边界。
- [默认 Codemode 方案](codemode-default-execution-plan.md)：默认工具入口、官方 1.0.0 借鉴、PR 划分和性能契约；[执行记录](codemode-default-execution-log.md) 给出实际验证及限制。
- [Project Context](../packages/project-context/README.md)：项目身份、`AGENTS.md` 导航、根目录 `.spignore` 和轻量索引状态。
- [LSP](../packages/lsp/README.md)：诊断、source fix 和符号导航的配置与边界；[冷启动导航就绪验证](evidence/post-review-lsp-readiness-2026-11-14.md)说明加载信号、超时标注与源码定义。
- [LSP 诊断中途退出测试](evidence/lsp-partial-exit-fixture.md)记录已确认文件与未完成请求的界限。
- [LSP 提示与测试稳定性](evidence/lsp-hints-cli-budgets-2026-11-14.md)：完整参数传递链清理、保留 MXC 清理等待、有界启动/关闭预算及动态 read 提示预算断言。
- [工具分类](../packages/tool-classification/README.md)涵盖首轮顶层工具、按需发现和 Plan 模式的工具范围。[离线验证记录](evidence/stable-direct-controls.md)
- [SearXNG 网页搜索](web-search.md) 支持自动连接 Windows 本机实例或手动指定自建 JSON API，再通过 `tool_search` 发现 `web_search`。[验证记录](evidence/searxng-web-search-2026-11-18.md)覆盖 Codemode、查询复用和 Windows 多会话退出。
- [Dynamic instructions](../packages/dynamic-instructions/README.md)：工作区规则和 Skills catalog 的增量更新。
- [技能发现与使用记录](evidence/skill-discovery-and-usage.md)说明文件头读取、刷新边界以及 `/session-status` 中可见、展开和读取的统计口径。
- [Goal mode](../packages/goal/README.md)：持续目标、预算、暂停/恢复和实验队列。
- [Plan mode](../packages/plan-mode/README.md)：只读探索、结构化提问、计划确认和实现交接。
- [MCP bridge](../packages/mcp-bridge/README.md)涵盖服务与工具名目录、[MCP 音频](codemode.md#mcp-音频)、中文连写检索、精确发现、stdio、Streamable HTTP、SSE 和可信 server 边界。[全局配置 schema](../packages/mcp-bridge/schemas/mcp.schema.json) 和[项目配置 schema](../packages/mcp-bridge/schemas/project-mcp.schema.json) 支持编辑器补全与校验。
- [MCP 握手失败诊断](evidence/mcp-initialize-diagnostics.md)记录初始化拒绝、目录阶段错误及重新连接的区分。
- [原生技能与旧技能迁移](../packages/extensions/skills/README.md)介绍 `/skills` 和 `skill_manage`。[会话搜索](../packages/extensions/session-search/README.md)说明怎样使用 `session_search` 定位记录。[持久记忆移除验证](evidence/native-skills-session-search.md)记录替换范围和检查结果。
- 历史资料包括[旧开关](evidence/hermes-memory-off.md)、[扫描验证](evidence/post-review-memory-scan-2026-11-13.md)和[取消边界](evidence/memory-add-cancellation-2026-11-14.md)。这些操作已退役。

这些包的加载和可用性由 `.sp/config/settings.json`、全局/项目配置、项目可信度和 CLI 选项共同决定；源码中存在不等于每次运行都启用。

## 图片、终端和嵌入

- [图片和终端体验](../README.zh-CN.md#图片和终端体验)介绍图片草稿、[短音频附件与模型切换](codemode.md#音频附件)、提交、音视频文件识别和终端输入边界。
- [Astra 本地音视频读取设计](astra-media-design.md)保留实施前的约束与验收目标。[录屏验收](evidence/astra-media-acceptance.md)记录实际验证范围，当前用法见[视频片段](codemode.md#视频片段)。
- [请求图片预算](request-image-budget.md)：完整历史 OpenAI 兼容请求的工具图预算、质量设置和有限 413 恢复；[后续执行方案](codemode-batch-revision-image-budget-plan.md)记录文件修订与批量语义工作。
- [Auxiliary Vision](../packages/extensions/auxiliary-vision/README.md)：文本模型的可选图像描述、配置和文件范围。
- [TUI](../packages/tui/README.md)：终端组件和布局包参考。
- [RPC protocol](../packages/protocol/README.md)：运行时协议、帧边界和验证。
- [RPC client](../packages/client/README.md)：远程 session client、lease 和 transport。
- [RPC server](../packages/server/README.md)：实验性 server core；不提供独立 coding-agent 服务。
- [SDK 源码入口](../packages/coding-agent/src/core/sdk.ts)提供嵌入式会话和扩展绑定。[OpenAI API 视频会话](astra-video-api.md)介绍单独启用的客户端读取、微秒区间、4K 缩放与静音、托管文件引用、请求预算和压缩。

## 开发和性能契约

- [Bun AOT 分阶段实施与验收](bun-aot-plan.md)说明 Swarm Worker 的默认构建、性能门槛和 Node 回退。[同机实测](evidence/swarm-aot.md)覆盖单人与四人对照、子代理、CodeMode 与主 CLI。
- [缓存、传输与渲染审计](evidence/system-cache-performance-audit-2026-11-16.md)：压缩后规则恢复、混合 WebSocket 帧顺序、终止等待者、大 Markdown 崩溃及同机分配/释放对照，包含全部 provider 的压缩后前缀验证。
- [渲染热路径核实](evidence/render-hot-paths-2026-11-16.md)：选区/覆盖层、ASCII Markdown 与帧 UTF-8 计量的分配及 CPU 对照，视口和资源释放证据。
- [压缩历史、工具渲染和搜索的性能复测](evidence/history-render-search-performance.md)记录分支访问、结果对象分配、搜索上下文和错误输出的内存边界。
- [CodeMode 语法错误诊断](evidence/codemode-syntax-diagnostics.md)：原源码位置、折叠投影和引用释放的回归证据。
- [Codemode 折叠输出与 Windows 浏览器冷启动](evidence/codemode-preview-browser-cold-start-2026-11-18.md) 记录零子调用输出预览、渲染基准与 Browser Harness 冷启动验证。
- [项目初始化和索引排除](evidence/project-context-init-and-ignore.md)：初始化失败边界、排除范围和只读状态查询的核实。
- [大项目索引构建](evidence/project-context-streaming-index.md)：定量内存边界、交互线程响应和发布恢复的核实。
- [流式代码块与活动行](evidence/tui-streaming-code-rows.md)分别测量纯代码、正文与代码混排、JavaScript 高亮、活动行变化和帧队列。
- [视口空清理优化](evidence/tui-empty-viewport-cleanup.md)：稳定视口与工具卡的分配对照和释放证据。

- [测试与文档清理核实](evidence/test-doc-cleanup-2026-11-14.md)：失效验证入口与链接修正；R0 冻结断言及七项未通过验收目标保持完整。
- [Responses 审计的当前复跑入口](evidence/responses-claude-audit-2026-11-12.md#当前离线复跑入口)：reasoning、图片预算和实际传输的正式回归，不依赖旧任务目录；历史真实中转探针单列。
- [LSP 大批量诊断修复记录](evidence/post-review-lsp-diagnostics-2026-11-14.md)：88 文件的 tsserver OOM 复现、16 文档滑动窗口、到期就绪余量、逐文件失败与部分结果续查。
- [TypeScript 同步诊断记录](evidence/typescript-synchronous-diagnostics-2026-11-14.md)：同代码诊断等价性、6/11 条差异来源、同步请求与发布回退、1/4/16 并发及冷/热内存测量。

- [性能文档索引](performance/README.md)涵盖性能设计、`test:bench-gate` 的双平台确定性检查、`bench:compare --gate` 的指标与退化检查、验证和历史候选。
- [Super Pi 性能优化与进一步验证方案](super-pi-performance-followup-plan.md)：PF00–PF08 的基线复核、启动/关闭、TUI、前缀与缓存检测，以及性能和 PR 门禁；PF00、PF01、[PF02-A 版本入口](performance/pf02-version-entry-validation.md)、[PF02-V 验证前置](performance/pf02-task-temp-validation.md)、[PF02-B 默认扩展启动](performance/pf02-bundled-startup-validation.md)、[PF03 复杂 Markdown](performance/pf03-complex-markdown-validation.md)、[PF04-A 缓存统计口径](performance/pf04-cache-overlap-validation.md)、[PF04-B 请求响应归因](performance/pf04-request-attribution-validation.md)、[PF05 增量统计](performance/pf05-incremental-stats-validation.md)、[PF06 同次前缀构建去重](performance/pf06-prefix-dedup-validation.md)、[PF07 关闭与活动资源](performance/pf07-shutdown-validation.md)已交付；[PF08 集成与交付](performance/pf08-integration-validation.md)记录最终本地验证、构建、PR 状态入口及保留的 V/E 限制。
- [Hot-path allocation contract](performance/hot-path-allocation-contract.md)：provider、工具、交互、渲染和大结果路径的修改要求。
- [Tool-result presentation](performance/phase5b-budgeted-model-view.md)：显式启用的结果展示流程；模型 Token 预算投影还需配置正整数 `budgetTokens`，没有生产默认预算。
- [Token estimator](performance/phase5a-token-estimator.md)：估算口径与限制。
- [CodeMode 卡片构造实测](evidence/codemode-card-construction-2026-11-19.md) 记录默认树省去的组件、内存占用和历史渲染验证。
- [TUI responsiveness](performance/tool-progress-tui-responsiveness.md)：进度、背压和取消的设计记录。
- [源码贡献检查](testing.md)：check、build:offline 和完整 test；test:hot 等子集用于定向验证，不在完整测试前重复执行。

生产代码贡献应先读取适用的 `AGENTS.md` 和性能契约。性能文档中的 benchmark 数字属于特定版本、环境和 fixture 的验证记录，不能直接当作产品承诺。

## 历史、来源和评估

- [工程审计整改与复验计划](engineering-audit-remediation.md)汇总前八批实施记录、[第二轮专项整改](engineering-audit-remediation.md#第二轮复核与整改)、[会话历史与 Swarm 驻留审计](evidence/session-history-residency.md)、性能对照和[整改后两小时连续验证](evidence/swarm-endurance.md#审计整改后复验)。
- [Native Swarm 长期验证与交付计划](native-swarm-verification-plan.md)说明候选与证据、回执回收、依赖失效、持续观测、唤醒、补审、恢复和工作区隔离。查看[实施顺序](native-swarm-verification-plan.md#6-实施顺序与阶段出口)和[长期压力测试](native-swarm-verification-plan.md#74-长期压力测试)。当前能力见[团队模式使用方法](native-swarm-design.md#在交互式会话中使用)。
- [Swarm 后台命令通知归属](evidence/swarm-shell-wakes.md)记录暂停时的额外请求、交接合并、任务切换和通知队列的性能。
- [Swarm 主控进程连续观测](evidence/swarm-continuous-observation.md)记录 RSS 取样、断流与失效判断、计时器清理和性能验证。
- [Swarm 验收条件与缺项](evidence/swarm-criteria.md)记录来源关联、执行事实与候选稳定性的区分、过期证据和性能对照。
- [Swarm 首次验证的来源关联](evidence/swarm-initial-source.md)记录真实模型首轮遗漏来源、宿主补全、跨任务重交和编译成员复验。
- [Swarm 主控上下文与压缩](evidence/swarm-coordination-context.md)记录要求增量、压缩期间的交接、工具配对及发送边界测量。
- [Swarm 答复与验收记录](evidence/swarm-delivery-history.md)说明分支回放、写入失败、条件覆盖及进度追问的处理。
- [Swarm 验证命令中断恢复](evidence/swarm-verification-recovery.md)记录首次执行前的写入、原始回执配对以及缺失终态的处理。
- [Swarm 明确续做](evidence/swarm-explicit-recovery.md)记录分支提示如何传给当前主控，以及切树和后续请求的失效检查。
- [Swarm 成员文件中断恢复](evidence/swarm-file-recovery.md)记录进度答复后的写入、缺失结果与显式停止时的分支回放。
- [Swarm 分支内的多批派工](evidence/swarm-branch-dispatches.md)验证后续派工、只读重开和切树对未收尾写入的影响。
- [Swarm 验证覆盖摘要](evidence/swarm-coverage-display.md)记录输入区、成员页和时间线的显示规则、窄屏核对和刷新成本。
- [Swarm 两小时派工与恢复验证](evidence/swarm-endurance.md)记录连续派工、重交去重、自动压缩、回执轮换和团队释放的实测结果与复验命令。
- [Swarm 长会话的开销与恢复](evidence/swarm-long-session.md)记录五轮归档、历史读取优化、共享任务中断、重开与 Windows 终端实测。
- [Swarm 失败归因与复验历史](evidence/swarm-verification-history.md)记录混合退出、主控归因、回执轮换、返修保护和面板性能。
- [Swarm 返修进展与主控裁决](evidence/swarm-repair-progress.md)记录反例、验证回执、重复路径、独立工作和长时间运行的开销。
- [Swarm 补审与失效](evidence/swarm-review-coverage.md)记录作者中断后的独立补审、报告可用性和成员面板开销。
- [Swarm 主控发帖与渲染验证](evidence/swarm-post-receipts.md)记录回执轮换、跨回合重试、连续投递和成员页重绘对照。
- [Swarm 验证回执轮换](evidence/swarm-verification-receipts.md)记录持续验证、两端收件确认、取消清理和旧编号防重放。
- [Swarm 验证身份与执行事实](evidence/swarm-verification-evidence.md)记录任务切换、部分执行、回执过期、重复失效提示及收件页开销。
- [Swarm 用户修订与依赖](evidence/swarm-task-revisions.md)记录用户来源、条件替换、依赖失效、跨任务隔离和定向回归。
- [Swarm 报告分页与收件确认](evidence/swarm-report-pagination.md)记录真实会话游标报错、按正文位置续读和投影开销。
- [Swarm 共享报告保留](evidence/swarm-report-retention.md)记录字节回收、连续翻页、旧地址查询、盲组保护和面板刷新。
- [Swarm 成员轮换与派工重试](evidence/swarm-member-turnover.md)记录连续交接、同名重用、旧地址保护、收件依赖和派工开销。
- [Swarm 盲组与接管链归档](evidence/swarm-terminal-archives.md)记录揭示续页、预览正文、失败恢复、补审关系以及混合交接和渲染开销。
- [Swarm 跨任务重交](evidence/swarm-request-retries.md)记录派工回执与模式切换、并发重交、同编号跨动作隔离和会话日志复核。
- [Swarm 阻塞与验证申请](evidence/swarm-decisions.md)记录同轮解除、退回修订、协调器接管和底栏告警的回归验证。
- [Swarm 失败恢复](evidence/swarm-recovery.md)记录成员请求诊断、恢复时调整文件范围、接手与再次失败的验证。
- [Swarm 盲组揭示后的失败恢复](evidence/swarm-revealed-failure.md)记录同角色接手、验收、组间隔离和底栏告警的回归验证。
- [Swarm 交接后的请求中断](evidence/swarm-ready-interruption.md)记录交接备注送达后的断线、网关错误、显式恢复和补审提示。
- [Swarm 批量派工拒绝](evidence/swarm-batch-recipients.md)记录不可用成员定位、匿名目标和整批投递验证。
- [团队模式使用方法](native-swarm-design.md#在交互式会话中使用)介绍 `/swarm 任务`、团队管理和停止。[成员模型选择](evidence/swarm-model-selection.md)记录 `/swarm models` 菜单入口和保存验证。[输入框上方的工作进度与中断提示](evidence/native-swarm-worker-dock.md)记录顺序派工、子代理共用面板、刷新频率和分配测量。[只读调查交接与面板收起](evidence/swarm-quiet-handoff.md)说明未交卷和真实阻塞的处理。[调查工具与长行搜索](evidence/swarm-investigation-tools.md)记录并发查询、权限和命中片段验证。[持续编排验证](evidence/swarm-coordinator-rounds.md)记录新问题分工、批量返工、压缩后恢复目标与收尾条件。[工具排队与并发](evidence/swarm-workspace-waits.md)记录队首归因、单文件并发和面板开销。[成员脚本并发读取](evidence/swarm-batch-reads.md)记录同一批次的耗时、取消和两轮派工验证。[成员顺序和统计](evidence/swarm-role-order.md)解释自动排序和底栏计数范围。[协调器文件冲突回归](evidence/swarm-coordinator-edits.md)说明如何核对成员分工、按整批目标排队和保护盲审。
- [Native Swarm 设计与实施契约 v1](native-swarm-design.md)规定动态团队、异构验证、读写屏障和主界面展示。[评测规程](native-swarm-evaluation.md)列出五个历史案例、后端对照和协作质量门禁。[初始复核](evidence/native-swarm-review.md)记录现有行为。[P0-A 离线后端实测](evidence/native-swarm-p0a-backend-benchmark.md)说明 Windows 首选常驻子进程的依据及代价。[P0-B 宿主验证](evidence/native-swarm-p0b-host.md)覆盖原生授权、回放、用量和热路径。[P0-C 运行时实测](evidence/native-swarm-p0c-runtime.md)覆盖编译入口、进程上限、凭据撤销、读写屏障与板面。[P0-D 离线预览](evidence/native-swarm-p0d-preview.md)覆盖交互式 `/swarm`、盲测、父端代跑、模型选择、单行状态与停止。
- [P0-D 双模型小样本](evidence/native-swarm-p0d-live-smoke.md)记录合成题上的真实模型分工、验证回填、主答复中的内部信息与资源采样边界。
- [P0-D 自然调度小测](evidence/native-swarm-p0d-natural-smoke.md)记录 Explore 未组队、Verify 的自主选模与忙时交付，以及停止后真实 Ultra 请求的恢复情况。
- [P0-D.1 自主 Explore 复验](evidence/native-swarm-p0d1-explore.md)记录顶层调用、异构盲组、连续查询耗尽预算与控制错误回放差异。
- [Coordinator 回合交接](native-swarm-design.md)第 5.3 节说明默认交还、显式等待、连续空查询和私有唤醒的条件。[单作者写入后的回合交接](evidence/native-swarm-writer-handoff.md)记录工作区冲突和便笺参数错误的复现与回归。
- [P0-D.2 自主 Explore 复验](evidence/native-swarm-p0d2-explore.md)记录一次真实空闲唤醒、异构盲组揭示、无轮询交接及区间反例验算。
- [五题双向验收与两题先导](evidence/native-swarm-oracles.md)记录历史输入、独立修复对照、跨模型首轮发现与未完成的评测阶段。
- [P0-D.5 候选补丁评分](evidence/native-swarm-p0d5.md)记录五题等价变体、S3 适配补测和 S4 执行中长行存活量的离线验收。
- [P0-D.6 单模型 S4 校准](evidence/native-swarm-p0d6-s4.md)记录真实工具调用、预算中断、续做交付、独立评分和历史回归差异。
- [P1-A.1 共享返修](native-swarm-design.md#52-定向协作与容量)说明如何定向请求作者修复、按版本回填并交给原验证者复查。
- [Swarm 首轮派工](evidence/swarm-coordinator-start.md)记录 DeepSeek Flash 和 Astra 的直接派工实测、策略切换和请求提示的历史隔离。[精简成员参数](native-swarm-design.md#32-成员身份与动作)说明共享成员默认值与职责边界。
- [共享工作区调度](native-swarm-design.md#42-共享工作区读写屏障)说明并行作者、可选 `after`、文件冲突和审查时机。[四人派工回归](evidence/swarm-parallel-dispatch.md)记录编译工作者、排队提示和分配测量。[双读者并行搜索](evidence/native-swarm-reader-paths.md)记录 Bash 路径列表的租约判断和授权边界。
- [共享作者工作时的协调器编辑](evidence/swarm-author-integration.md)记录追加消息提醒、批次执行前的冲突提示、拆批处理与审查交接。
- [后台命令与编辑排队](evidence/swarm-background-edits.md)记录成员全部交接后的编辑准入、排队取消和文件版本复核。
- [验证回填与审查交接](evidence/swarm-verifier-handoff.md)记录 `verify` 后的自动交还、稳定读租约提醒和交接后 CodeMode 读写回归。
- [成员命令占用与单独中止](evidence/swarm-command-owner.md)记录 Windows 管道卡住时的诊断、等待提示、单文件读取与中止后的交接。
- [成员模型响应与恢复](evidence/swarm-model-response.md)记录流式进度、慢响应警告、单次请求中止与恢复验证。
- [读取范围与验证摘要](evidence/swarm-read-range.md)记录原生读取预检、截断范围、完整输入校验与重放测试。
- [Swarm 二进制输入校验](evidence/swarm-binary-inputs.md)记录混合输入的只读复现、原始字节摘要和文件变更检测。
- [P1-A.3 手动 Boost](native-swarm-design.md#51-独立首轮)说明首轮盲组和揭示条件。[失速处理](native-swarm-design.md#54-失速处理)说明派活去重、上限与慢响应提醒。
- [P1-A.4 返修交接](native-swarm-design.md#52-定向协作与容量)与[完成唤醒](native-swarm-design.md#53-coordinator-唤醒与合并p0-c-内核p0-d-接入父会话)说明同批重复请求、过期撤回和省略 `wait` 时的行为。
- [P1-A.4 自主验收](evidence/native-swarm-p1a4-acceptance.md)记录真实 Boost 盲测、Build 请求耗尽、聊天区展示和 MXC 代跑结果。
- [Swarm 思考显示](native-swarm-design.md#71-可信展示身份)说明首帧折叠、历史回放和 `Ctrl+T` 的作用范围。
- [Build 首批组队](native-swarm-design.md#42-共享工作区读写屏障)与[静默后的处理](native-swarm-design.md#53-coordinator-唤醒与合并p0-c-内核p0-d-接入父会话)说明一次提交团队、按可用名额启动和等待条件。[团队与普通子代理回归](evidence/swarm-batch-capacity.md)核对释放名额、长任务、检查点和完全权限脚本写入。
- [P1-A.7 自主 Build 复验](evidence/native-swarm-p1a7-build.md)记录串行交付、异构验证、MXC 代跑、默认折叠及请求上限截断的收尾。
- [P1-A.8 成员交接](native-swarm-design.md#52-定向协作与容量)说明作者就绪便笺、按页确认工作、补跑及返修条件。
- [P1-A.8 Build 同题复验](evidence/native-swarm-p1a8-build.md)记录首场费用预留拦截，以及修正驱动后用 34 次请求完成双作者交付、MXC 代跑、异构复核和最终汇总。
- [P1-A 真实返修专项](evidence/native-swarm-p1a-repair.md)记录未通过的交接、未确认收件页的复现及对验证者反例的独立实测。
- [P1-A.9 收件与代跑](native-swarm-design.md#52-定向协作与容量)说明如何确认旧页、从 `pendingChecks` 找到代跑请求，以及验证者何时直接返修。
- [P1-A.9 真实返修复验](evidence/native-swarm-p1a9-repair.md)记录 35 次请求内完成的返修、复查、两项 MXC 代跑与独立隐藏检查。
- [Swarm 派工与驻留回收](evidence/swarm-spawn-residency.md)说明 `spawn` 的可选请求 ID、重复回执、满员时的安全休眠和输入区计数。
- [Swarm 供应商故障分类](native-swarm-design.md#61-后端与状态机)说明如何判别限流、额度不足、请求拒绝和临时故障，以及盲组揭示前的可见范围。
- [Swarm 读取权限、断连交接与成员重名](evidence/swarm-access-and-handoff.md)记录宿主授权、验证输入、保留工具结果和旧报告的回归验证。
- [Swarm 供应商请求验证](evidence/swarm-opencode-session.md)记录 OpenCode 会话头、Cloudflare 路径、Azure 部署名、Copilot 账户地址和扩展请求头的对照结果。
- [P1-B.1 空闲回收](native-swarm-design.md#63-安全切模和休眠)说明普通等待的五分钟期限、排空、定向唤醒与冷启动交接。
- [P1-B.2 管理面板](native-swarm-design.md#72-状态栏面板用量)说明团队开启后用 `/swarm` 查看成员、时间线、证据和人工介入方式。[性能与释放证据](evidence/native-swarm-p1b2-panel.md)记录反复启闭、受控 GC 与同机渲染测量。
- [S4 真实工具对照](evidence/native-swarm-s4-paired-tools.md)记录同预算下单模型和异构盲审的补丁得分、交付状态、用量及中文报告超限复现。
- [S4 异构盲审复验](evidence/native-swarm-s4-retest.md)记录 13,640 B 报告完整交付、补丁 5/5 通过和费用预检中断最终汇总的原因。
- [P1-A.5 沙箱代跑](native-swarm-design.md#43-宿主代跑验证协议p0-d)说明原生 MXC 执行回执的来源核对及结果判定。

- [扩展升级评估与实施计划](extension-upgrade-plan-2026-12-11.md) 记录 LSP、Goal 的实测收益和其余扩展的升级取舍。

- 历史对照包括 [OMP 工具清点](evidence/omp-super-pi-tool-inventory.md)、[OMP 19.4.11 本机审查](evidence/omp-19.4.11-local-audit.md)、[结构改写与行为检索评估](evidence/omp-rewrite-behavior-evaluation.md)和 [Astra 6.3 运行性能审查](evidence/super-pi-63-astra-runtime-audit.md)。结论仅适用于各自标明的基线。

- [Pi 1.11.0 吸收计划](upstream-pi-1.11.0-implementation-plan.md) 按六个独立 PR 记录复现、性能验证与交付顺序，Claude 5.6 最后处理。
- [Pi 1.9.0 吸收计划](upstream-pi-1.9.0-implementation-plan.md) 给出五个串行 PR 的范围、复现条件、订阅验证和逐项合并门禁。

- [Pi 历史修复补漏实施与收尾（2026-11-04）](upstream-pi-history-followup-plan.md)：H00–H10 已合并，记录独立 PR、审查/CI、性能与资源回执；历史来源覆盖不等于全部语义审计，V/F 条目继续按证据处理。
- [Pi 1.5.0 差异评估（2026-11-03）](upstream-pi-1.5.0-diff-assessment.md)：固定版本的历史差异与候选分类，当前交付结果以实施记录为准。
- [Pi 1.5.0 逐项实施记录](upstream-pi-1.5.0-implementation-plan.md)：已交付任务的根因、最小改动、性能门禁和验收映射，后续补漏见 H00–H10 记录。
- [OpenCode v2 与 Claude Code 借鉴任务计划](opencode-v2-claude-code-task-plan.md)：后台通知与续跑复核、Codemode 实现及同机性能对照、分阶段任务、性能门禁、最小必要测试和 Codex 审查流程。
- [Pi 1.1.0 复核与任务清单](upstream-pi-1.1.0-task-plan.md)：固定版本对照、已复现缺口、待验证项、实施顺序和性能验收要求。
- [Pi 0.84.1 → 0.86.1 定向评估](policy-diagnostics-pi-0.84.1-0.86.1-assessment.md)：当前 Super Pi 与固定上游 tag 的差异记录，不是整体升级。
- [独立化状态记录](../MIGRATION.md)：历史迁移收尾和当前数据边界。
- [来源与许可证](../NOTICE.md)：Pi 和其他保留来源的归属。
- [性能/修复记录](repairs/session-clean-timeout-boundaries.md)：历史验证材料，不是新用户安装指南。

历史记录中的旧 worktree 路径、临时命令、候选分支和验收环境只用于理解当时实现，不应复制到新项目执行。无法从当前入口和源码确认的能力，不作为当前承诺。

## 贡献文档

文档修改应保持：

- 示例目录、凭据和 session 内容使用虚构或脱敏值。
- 命令与当前 `package.json`、CLI parser 和正式 launcher 一致。
- 英文和中文首页共享同一章节结构、命令、启用状态和限制。
- 仓库内链接使用相对路径，并在提交前检查大小写和锚点。

欢迎从 README、包说明和性能契约开始，再按实际影响选择 `npm.cmd run check`、构建和测试范围。项目采用 [GPL-3.0-only](../LICENSE)；分发义务、旧版 MIT 授权及保留的上游声明见 [NOTICE.md](../NOTICE.md)。
