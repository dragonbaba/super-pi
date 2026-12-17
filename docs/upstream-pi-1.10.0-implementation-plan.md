# Super Pi 渲染与 Pi 1.10 吸收计划

起点为 Super Pi `70b665900`。[实测及反例](evidence/tui-render-pi-1.10-audit.md)覆盖 [Pi 1.9.1](https://github.com/earendil-works/pi/releases/tag/v1.9.1)、[1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0) 和[之后的 main 快照 5247176a](https://github.com/earendil-works/pi/tree/5247176afaea721d3de0caa93a088fc489505bc8)。下表的 # 指上游 PR。先在当时的本地 main 重查缺口，再决定适配方式。保留备用屏幕、RetainedContainer、默认 CodeMode、权限与 MXC 边界、提供商的历史归属和工具结果配对。

## 顺序和验收

编号统一以 SP110- 为前缀。B 建立基线或验收，C 已复现错误，P 已测热点，F 已确认能力缺口，V 仍需核实。编号跟踪工作范围，允许将有同一根因且必须一起验证的项合并交付。V 项先记录入口、反例或复现、成本和结论，成立再修，没有收益或已有等价路径则记录依据。不得跳过或建立空 PR。外部服务不可用时标明未验范围和恢复条件。

1. 一次只交付一个范围。由上一个合并后的 main 建分支。修复先保存失败测试，功能先明确调用方和兼容行为。验收涵盖下次调用和生命周期切换。
2. 先跑小范围测试，按影响执行 `npm run check`、`npm run build:offline` 及测试。构建与读取 dist 的测试分开。热路径变更先读[分配契约](performance/hot-path-allocation-contract.md)，走完整生产调用链，执行源码与 AST 约束、分配和释放测试。用同机同输入、同完成度、同输出做交替对照。计时与分配采样分跑，记录 CPU、堆峰值、驻留、GC、分配点、确定性计数、首轮与异常值。
3. 每次推送后针对该 SHA 手动请求 `@codex review`，列出重点。逐条复核反馈，修正后重跑受影响项并重新请求。合并前核对最终 SHA 已完成的审查、未解决线程为零和[当前 CI](../.github/workflows/ci.yml)全部分片成功。绑定 SHA 合并，核验远端，同步本地 main，清理本项分支，再开始下一项。

## A · 可重复基线

| 编号 | 类型 | PR 目标和验收 |
| --- | --- | --- |
| 01 | B | `test(tui): establish reproducible streaming, Unicode, editor and resize baselines`。覆盖标点密度、ANSI、组合字素、增长思考、Markdown、代码、编辑、历史改宽、面板、工具、队列与取消。记录完整性及分位数，见[复跑说明](evidence/sp110-01-render-baseline.md)。 |
| 02 | B | `test(tui): measure input responsiveness during streaming and terminal backpressure`。真实 CLI 加 ConPTY 和 headless xterm。分开首键、可交互、输入回显、滚动、取消、慢写及最长无进展区间。见[实测与复跑](evidence/sp110-02-cli-responsiveness.md)。桌面绘制和 IME 单列。 |

## B · Unicode 和终端控制序列

| 编号 | 类型 | PR 目标和验收 |
| --- | --- | --- |
| 03 | P | [加速 visibleWidth](evidence/sp110-03-unicode-width.md)。适配 #12883、#12990，验证 64 KiB 只读表。中文标点覆盖 U+3000..303F 并排除 302A..302F，验证 3,364 对、假名、框线、块元素、希腊及西里尔文。组合符、变体选择符、跨 ANSI、ZWJ 和未知输入保留完整回退。 |
| 04 | P | 在[换行、长词、截断、切片、选区、覆盖层与光标复用扫描](evidence/sp110-04-unicode-layout.md)。验证宽字符边界、样式、OSC 8、链接列和无效序列。 |
| 05 | P | [updateTrackerFromText 快速跳过无 ESC 区段](evidence/sp110-05-ansi-tracker.md)。覆盖重置、嵌套和截断序列。 |
| 06 | P | #13078。[四档容量与淘汰对照](evidence/sp110-06-width-cache.md)。采用 4,096 项、1 MiB 键数据总预算和持续 FIFO 迭代器。保留 1,024 单位键上限和 ownedTerminalFragment。 |

## C · 流式 Markdown

| 编号 | 类型 | PR 目标和验收 |
| --- | --- | --- |
| 07 | C/P | [让有默认样式的 Thinking 复用稳定前缀](evidence/sp110-07-styled-thinking.md)。复测 500 帧回退，验证斜体、配色、隐藏、再显示和正文切换。 |
| 08 | C/P | #12982 已进入 1.9.1。[限制 LaTeX 块预查到当前段](evidence/sp110-08-latex-lookahead.md)，100–800 段记录累计扫描量，验证空行、段内和跨行公式。 |
| 09 | P | 适配 #12982 的[行内解析复用](evidence/sp110-09-inline-lex.md)，补引用定义改变、未闭合语法和跨块失效。 |
| 10 | P | [消除稳定 token 树的重复 JSON 签名](evidence/sp110-10-token-comparison.md)。比较实际渲染字段，覆盖嵌套、替换、解析后的链接和代码。 |
| 11 | C/P | [解决长正文在 262,144 UTF-16 单位处的全量回退](evidence/sp110-11-large-stream.md)。覆盖 8,192 token、4 Mi 渲染字符和 4,096 尾部边界，保证有界推进及释放，避免稳定行反复复制。 |
| 12 | P | [长单段、列表和引用内部按变更重排](evidence/sp110-12-block-reflow.md)。用语法切换、宽度改变和嵌套重排对照全新输出。 |
| 13 | P | [表格单元格复用行内渲染、测宽和已完成行](evidence/sp110-13-table-layout.md)。10、100、400、1,000 行覆盖列宽、对齐、换行、样式和失效。 |
| 14 | P | [把延迟着色扩展到正文和思考中的已注册语法](evidence/sp110-14-code-paint.md)。比较 JS、Python、Rust、Bash、JSON、C 和未知语言。限制任务与字节，验证最终颜色、取消、旧结果、主题切换及释放。 |
| 15 | P | [分离解析、着色及按宽度排版](evidence/sp110-15-markdown-resize.md)。300 条历史往返改宽 12 次，减少 3,600 次重复着色，保留语法加载和主题失效。 |

## D · 编辑器、历史和帧调度

| 编号 | 类型 | PR 目标和验收 |
| --- | --- | --- |
| 16 | C/P | #13054。[导航、首末判断、翻页与渲染共享布局](evidence/sp110-16-editor-layout.md)，替代每次上键三次映射和一次布局。 |
| 17 | P | [编辑时增量更新脏行，按窗口取行](evidence/sp110-17-editor-edits.md)。覆盖直接载入、历史、粘贴标记、中文输入、光标列和窄屏。 |
| 18 | C | #13059。[Editor 与 Input 撤销按次数及估算驻留成本设界](evidence/sp110-18-undo-budget.md)。验证 1,100 次快照、超长文本、粘贴引用、撤销和清空。 |
| 19 | P | [历史缩放分开精确测高和可见项绘制](evidence/sp110-19-history-resize.md)。覆盖底部跟随、历史定位、图片、反复拖动和返回旧宽度。 |
| 20 | P | #13053。[按最近五帧中位成本双倍调度重内容帧](evidence/sp110-20-render-backoff.md)，16–100 ms 间隔。验证键盘、滚动、取消、慢写和末帧优先级。 |

## E · 首帧、固定开销和驻留

| 编号 | 类型 | PR 目标和验收 |
| --- | --- | --- |
| 21 | P | [分批准备非常用语法，统一发布](evidence/sp110-21-highlight-startup.md)。验证 20 到 191 种语法的事件循环阻塞、失败回退及首次高亮正确性。 |
| 22 | V | [32 次独立进程冷热对照](evidence/sp110-22-startup-latency.md)分离扩展、文件系统、终端和离线模型选择。未复现偶发 1.6 s 首键与 6.18 s 首屏，原因待异常当轮分段数据。 |
| 23 | P | #13061。[内置 Box 跳过背景采样，消除重复测宽](evidence/sp110-23-box-background.md)。保留第三方动态背景，验证隐藏面板、预览失败、启动回调和主题变更。 |
| 24 | P | #13060。[Spacer 与工具自绘复用稳定结果](evidence/sp110-24-stable-tool-rows.md)。保留普通 Container 返回新数组的约定，验证可变子行、进度、图片、异常及释放。 |
| 25 | P | [内置 Footer 查询消除逐帧分支复制](evidence/sp110-25-context-usage.md)。按分支和压缩代次复用位置，核对当前模型和消息身份。statusline 按事件读数。 |
| 26 | P | [消除 statusline 无变化的空闲重绘](evidence/sp110-26-idle-redraws.md)。验证 80/180 列、Git、分钟、动画和已提交中文输入，桌面 IME 留到 52。 |
| 27 | V | [长会话释放基准](evidence/sp110-27-session-retention.md)。取消、下一请求、主题、重载、切换和恢复后 2,216 个采样引用均释放，保留受控 GC 增长记录。 |

## F · 路径、平台和会话生命周期

| 编号 | 类型 | PR 目标和验收 |
| --- | --- | --- |
| 28 | C | [#13027 上下文去重](evidence/sp110-28-context-identity.md)。保留首个展示路径及继承顺序，修复嵌套工作树链接漏载，验证 junction 与大小写敏感路径。 |
| 29 | C | [#13027 公开扩展发现去重](evidence/sp110-29-extension-identity.md)。三个别名只执行一次工厂，保留 DefaultResourceLoader 和显式 noExtensions 行为。 |
| 30a | C | [74be1a01 扩展文件名保留 Unicode 空格](evidence/sp110-30a-extension-spaces.md)。核对公开发现、模块导入、项目可信度决定与重载。 |
| 30b | C | [CLI 附件只消耗一个 @](evidence/sp110-30b-cli-attachments.md)。同步查找先试原文，核对实际附加字节和文件 URL。 |
| 31 | F/C | [#13028 和 9a8fec8a 文件补全插入普通路径](evidence/sp110-31-file-completion.md)。提前到工具切换前，覆盖触发状态清理、撤销、历史及过期菜单。 |
| 30b 工具 | C | [#13028 工具路径保留字面 @](evidence/sp110-30b-tool-paths.md)。核对单次与批量读写、预览、收据、宿主及沙箱权限与 MXC worker，覆盖旧会话恢复及附件。 |
| 30c | C | [74be1a01、0eff2eb1、b6ec4209 读取和搜索先查字面路径](evidence/sp110-30c-read-spellings.md)。统一 CLI、宿主、Agent 和自定义后端的顺序，覆盖取消、权限及缓存命中。 |
| 30d 目标 | C | [编辑预览和实际执行使用相同后端与路径](evidence/sp110-30d-edit-targets.md)。验证原生、守卫、沙箱、SDK、取消、过期结果和队列。 |
| 30d 拼写 | C | [只在兼容命中时报告真实拼写](evidence/sp110-30d-read-notice.md)。编辑、覆盖与创建保留精确目标，覆盖授权、同名文件、快照、批次、模型投影及缓存。 |
| 30e | C | [子代理工作目录身份保留完整文件标识](evidence/sp110-30e-workspace-identity.md)。原生和兼容授权、消费及启动复核均使用 bigint，验证目录替换、撤销和下一次授权。 |
| 32a | F/C | [119d5c9e 终端链接与地址显示](evidence/sp110-32a-markdown-links.md)。未解析目标显示普通文本，支持项目配置和已有消息刷新。 |
| 32b | F/C | [119d5c9e、53128d97 本地链接与工具路径验证](evidence/sp110-32b-local-links.md)。在布局后按会话 cwd 检查文件，验证 file URI、百分号、UNC 和取消，保持精确写入。 |
| 33 | C | [#13081 后台包更新检查](evidence/sp110-33-package-ssh.md)。默认 SSH 采用批处理模式，保留显式传输配置。覆盖远端引用回退和失败后的下一次检查。 |
| 34 | F | [#13102 PowerShell 7 工具遥测默认值](evidence/sp110-34-powershell-startup.md)。Host 和 MXC 各 60 对，未复现每次节省 23 ms。按隐私功能吸收，保留显式偏好。 |
| 35 | C | [#13088 登录后目录刷新](evidence/sp110-35-login-refresh.md)。会话失效时清理刷新与登录界面，只在当前请求触发截止时间时提示超时，保留真实错误。 |
| 36a | C | [#13088 可用性查询使用同一凭据快照](evidence/sp110-36a-auth-snapshot.md)。避免并发登录触发额外 OAuth 刷新。 |
| 36b | C | [#13085、#13088 会话退出等待凭据写入](evidence/sp110-36b-runtime-settlement.md)。切换不阻塞，关闭时等待当前、退休及丢弃实例的未完成写入，保留外部实例所有权。 |

## G · 模型和工具能力

| 编号 | 类型 | PR 目标和验收 |
| --- | --- | --- |
| 37 | F | [#12969、ab248388 模型身份](evidence/sp110-37-model-identity.md)。默认和自定义提示、扩展和下一次请求同步所选模型，覆盖切换和前缀恢复。 |
| 38 | F | [#12992 已加载模型的 llama.cpp 模板能力](evidence/sp110-38-llama-levels.md)。按上报档位或开关展示，沿用 #12994 模板参数，验证取消与目录覆盖。 |
| 39 | F | [#12994 llama.cpp 请求与休眠、卸载恢复](evidence/sp110-39-llama-lifecycle.md)。保留同路由档位和窗口，验证 draft 与真实服务自动重载。 |
| 40 | F | [#13023 Qwen Token Plan 推理预算](evidence/sp110-40-qwen-budget.md)。按目录声明发送 effort 或预算，保留 Qwen 3.6–3.8、DeepSeek V4 关闭和 vLLM 字段兼容性。 |
| 41 | F | [d3a56cf9 待就绪命名空间](evidence/sp110-41-pending-namespaces.md)。按扩展实例登记和查询，覆盖就绪、失败、取消、替换和重载。 |
| 42 | F/P | [MCP 按服务登记待就绪状态](evidence/sp110-42-mcp-discovery.md)。验证 200 ms 慢服务下的即时目录、限定服务、同前缀冲突和注册失败后重连。 |
| 43 | F | [CodeMode 按需等待文档与调用](evidence/sp110-43-codemode-discovery.md)。验证归属、重名、超时、取消、重连、排队期间替换及 reachesTools 兼容。 |
| 44 | C | [c97567e5 嵌套工具的直接调用提示](evidence/sp110-44-nested-guidance.md)。仅在本轮提供 CodeMode 时给出调用示例，核对未就绪、停用和重载。 |
| 45 | F | [#13224 分类与图片目录](evidence/sp110-45-48-typed-models.md)。models.json 区分聊天、分类和图片模型，校验覆盖与目录隔离。 |
| 46 | F | [分类 API](evidence/sp110-45-48-typed-models.md)。独立分类提供商 API，验证请求、结果、错误与取消，不污染聊天选择器。 |
| 47 | F | [图片 API](evidence/sp110-45-48-typed-models.md)。复用 ImagesModels 接入图片模型配置，区分生成图片与聊天图片输入。 |
| 48 | V/F | [#13222 Clef 2](evidence/sp110-45-48-typed-models.md)。官方规格与模拟请求已核，账号实调待验证。 |
| 49 | F | [3770d41c OpenRouter 账号目录](evidence/sp110-49-openrouter-account.md)。按账号刷新模型目录，验证切换、失败和离线缓存隔离。 |
| 50 | V | [提供商复核及适配](evidence/sp110-50-51-provider-audit.md)覆盖 a777bd5f 登录回调默认值、05ef087b MCP OAuth fetch 注入、55477557 目录修正、c2a95128 生成时间、ad224e73 UA、#13015 Anthropic 工具名。保留本地有意停用的订阅路径。 |
| 51 | V | [复核结论](evidence/sp110-50-51-provider-audit.md)对照 [1.9 清单](upstream-pi-1.9.0-implementation-plan.md)。Google AI Ultra 待自有获批客户端与真实订阅验证。核查 MCP 特殊键直连、CodeMode 文档、包更新、hooks、llama draft、键位、回调，已有覆盖须有新反例。 |

## H · 集成和退役

| 编号 | 类型 | PR 目标和验收 |
| --- | --- | --- |
| 52 | V | [实测和边界](evidence/sp110-52-54-render-acceptance.md)覆盖 ConPTY、shell、慢终端、扩展、长会话和本地 MXC。桌面 IME、远端和订阅实测未覆盖。 |
| 53 | B | [固定候选 `195bf8552` 与 `70b665900` 对照](evidence/sp110-52-54-render-acceptance.md)。记录退化、首轮、输出、分配、CPU、交互尾延迟与释放。 |
| 54 | B | [交付核对](evidence/sp110-52-54-render-acceptance.md)汇总索引、测试、构建、审查、CI、合并与清理。 |

## 比较目标

同机规划目标，以毫秒计。Thinking 15,890 和 31,890 单位 P95 分别争取 2 和 5。长正文、密集格式、表格、JS 分别争取 10、16、8、3。千行上键和输入 P50 争取 2 和 5。300 条 Markdown 与 5,000 条 Text 改宽 P50 争取 16 和 33。启动后语法加载阻塞争取 10。保持空闲输入 P95 约 16–17 和同宽滚动约 0.073 的原测口径。重载输入到可见帧争取 P95 100、P99 250，并验证取消和收尾。不同机器、采样、组件与终端数据不能直接互比，CI 只锁定确定性行为。

## 已覆盖或不适用

#12991 的普通屏幕已退役。#13064 的普通容器合并、#13056 Mermaid 短路、#13103 Windows Bash 发现、#13024 缓存误报、#12979/#12980 MCP stdio 超时与作业回收、#12763 HTML 用量、Astra 双路、已核实的 Qwen off 和已注册嵌套工具引导均保留本地实现。Radius 和 p4 无本地对应需求。
