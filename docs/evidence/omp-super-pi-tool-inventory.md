> 本文中的持久记忆功能、配置和指令仅作历史记录，已停止使用。现行用法见[独立技能和会话搜索](../../packages/extensions/skills/README.md)。

# 本机 OMP 与 Super Pi 工具清点

下表为历史快照。后续的工具变化见 [ast_search 验证](ast-search.md)和[结构改写评估](omp-rewrite-behavior-evaluation.md)。

2026-12-10，Windows。OMP 为全局安装的 19.4.11，Super Pi 为 `a305255c7`。使用隔离的 HOME、agent 目录和空工作目录，未加载个人 MCP、项目扩展或历史。OMP 选择 openai/gpt-4o 并使用占位认证来渲染提示，Super Pi 使用 OpenAI Responses 形状的离线模型与截获的第一轮上下文。两边均未调用真实模型。

| 统计口径 | OMP | Super Pi |
| --- | --- | --- |
| 核心静态注册表 | 30 个公开内建，另有 3 个隐藏工具 | 9 个基础定义，其余由运行时和扩展注册 |
| 干净会话目录和激活 | 会话提示列出 15 个名字 | 启动器传入 24 个扩展入口，全部加载。目录 38 个，其中 25 个激活 |
| 首轮模型直接可见 | 12 个工具描述 | 7 个工具 schema |
| 其余能力入口 | 当前会话把 ast_edit、debug、lsp 挂在 bash 命令层 | CodeMode 内调用已授权工具，tool_search 发现延迟工具，直接控制留在外层 |

OMP 的 30 个公开工具中，`omp --help` 列 16 个默认、14 个可选。默认表中的语义 find 需要本地 judge，本次会话未列出。隐藏项为 think、yield、goal。实测 12 个直接工具为 read、bash、edit、ask、eval、glob、grep、task、wait、todo、web_search、write。工厂可用性、子代理深度、设置和模型都会影响结果。

Super Pi 的 7 个直接工具为 ask_user、codemode、goal_blocked、goal_complete、subagent、subagent_tasks、tasks。默认激活的其余 18 个为 bash、copy、delete、edit、file_batch、file_result、find、grep、inspect_image、ls、lsp_diagnostics、lsp_fix、lsp_navigate、move、powershell、read、tool_search、write。目录里另外 13 个为 browser_exec、5 个 chrome_devtools 工具、mcp_search_tools、memory、memory_search、plan_mode_complete、plan_mode_question、session_search、skill_manage。web_search 另有扩展，本次没有 SearXNG 配置，注册条件未满足。一次会话的 38 个不代表产品上限。

## 按工作流核验

| 工作流 | Super Pi 已有能力和实际差异 | 优先级与验证方法 |
| --- | --- | --- |
| 识别同构代码、预览修改、验证 | OMP 的 ast_grep / ast_edit 共用语法模式，修改先形成提案。Super Pi 有文本 grep、LSP 符号和引用、精确文本 edit、批处理及诊断，目录中缺少任意语法模式查询和改写。 | 第一候选。先验证只读结构匹配与现有 LSP/grep 在真实维护任务上的互补性。修改阶段单独验证多文件预览、并发改写冲突和现有文件 revision 机制。 |
| 从行为描述找到实现 | OMP find 接自然语言，返回带分数的文件与行范围。Super Pi find 接 glob，对应 OMP glob。已有 grep、LSP 和只读子代理可组合。 | 第二候选。对不知道符号名的仓库问题预标目标文件与范围，盲测前五条命中率、查阅轮数、总耗时及模型成本。本次未取得 OMP judge 的实测质量。 |
| 多阶段任务保存当前步骤 | OMP todo 管理阶段、任务 ID、进行中项。Super Pi 有 Plan、Goal 和异步任务状态。代码中有对 update_plan 的分类和 Plan 限制，干净会话没有注册此工具。 | 先复现跨轮或恢复时漏项，再决定是否需要执行清单。已有状态持有者和用户批准的 PR 顺序都应保留。 |
| 静态导航接动态调试 | OMP debug 有 DAP 的断点、单步、变量读取。Super Pi 的三个 LSP 工具覆盖符号、诊断和修复，目录中没有 DAP 会话。 | 对实际需要单步的本地调试任务测试启动、断点、结束及进程清理，再据使用频率排序。 |
| 探索后带结论回到主任务 | OMP checkpoint / rewind 是会话上下文检查点。Super Pi 有子代理隔离、任务 checkpoint、树导航和压缩，生命周期与主代理主动收回探索上下文有区别。 | 后置。用相同探索任务比较下一轮输入 token、证据保留和已执行工具的历史一致性。context_notes / new_context 同属这组。 |
| 读取不同资料来源 | OMP read 支持 URL 正文、归档和 SQLite 等。Super Pi 原生 read 面向本地文本/图像，已有浏览器、网页搜索、shell、独立文件输出。 | 按高频资料类型验证。网页检索可先测搜索结果到正文的调用次数、提取完整性和延迟。归档、数据库另算。 |
| 并行执行与结果回收 | OMP task + wait 对应 Super Pi subagent + subagent_tasks / tasks，长结果还能经 CodeMode 读取。 | 核心能力已覆盖。 |
| 搜索、执行、交互、网络、记忆和代码托管 | read/write/edit、grep/glob、bash/eval、ask、web_search 可分别与 Super Pi 原生文件工具、CodeMode、PowerShell、ask_user、可配置搜索/浏览器搭配比较。OMP 的 retain/recall/reflect/memory_edit/learn/manage_skill 视后端而定，Super Pi 已有记忆、会话检索和技能管理。OMP 的 github/gitlab 为可选封装，本轮交付实际通过 gh 完成审查与合并。OMP 还有可选 security_scan。 | 按具体操作或缺陷评估。仅凭名字或数量不足以确定收益。 |

## 已复现的结构查询差异

同一份合成 TypeScript 文件含两个真正的 `store.get` 调用，其中一个跨行；另有一个字符串和一条注释含相同拼写。Super Pi 生产 `createGrepTool` 执行字面量 `store.get(` 返回 3 行，包含 1 个真实调用。OMP 所用 Bun 原生 `@oh-my-pi/pi-natives.astGrep` 使用模式 `store.get($KEY)` 命中 2 个调用，覆盖跨行，两条非代码文本均排除。这是匹配后端和文本工具对照，尚未运行模型 A/B 或写回。现有 LSP 适于已知符号的语义引用，结构查询另需用有代表性的模式评估。

## 复核入口

- OMP 使用 `omp --version`、`omp --help` 和在隔离目录运行的 `omp render-system --model openai/gpt-4o --no-project --no-rules --no-skills --tool-prompts`。分别统计输出中的 `# Tool:` 标题与 `Session tool names`。工厂和挂到 bash 的逻辑位于安装包 `pi-coding-agent/src/tools/registry.ts`。
- Super Pi 基础表见 [tools/index.ts](../../packages/coding-agent/src/core/tools/index.ts)，真实扩展参数来自 [启动器](../../scripts/superpi.mjs)。使用 [启动器参数夹具](../../tests/helpers/bundled-launcher.ts) 和 [离线 SDK 会话](../../tests/codemode-session.test.ts) 的方式装入所有入口，分别读取 `session.getToolCatalog()` 的 tools/activeTools 和一次截获的 `context.tools`。
- 检索口径见 [Super Pi find](../../packages/coding-agent/src/core/tools/find.ts)、[grep](../../packages/coding-agent/src/core/tools/grep.ts)、[LSP 能力](../../packages/lsp/README.md) 和 [搜索服务注册条件](../../packages/extensions/web-search/index.ts)。
