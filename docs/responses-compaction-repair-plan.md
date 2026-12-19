# Responses 压缩续接与全模型自动压缩修复计划

这是实施前的验收设计，代码行号固定在当时的基线 `cdbf7aef7`，见[原会话诊断、真实订阅对照和离线复现](evidence/codex-compaction-chain-2026-12-19.md)。原会话的重复触发和第二次压缩失败有不同成因。修复时先让替换历史真正生效，再防止服务端仍报高占用时反复压缩。其他 API 还要分别核对输入计量、检查点和摘要请求。

| 顺序 | 交付范围 | 完成条件 |
| --- | --- | --- |
| PR 1 | Responses 续接、统一请求构建、Azure 完整输入 | 对正确路由只构建一次模型可见历史，首轮替换后能正常续接，完整输入不带旧 ID |
| PR 2 | 全模型计量、连续检查点、机械裁剪升级与防循环 | 统计口径一致，二次压缩不复活内容，能区分压缩无效和真实增长。同步迁移依赖切点的前缀读取方 |
| PR 3 | 已启用的 provider-aware 摘要策略 | 同路由前缀和跨供应商独立摘要都经过宿主预算及隔离，异常结束不提交检查点 |

三个交付单元依次验收。PR 3 纳入跨模型验收范围。下列清单记录原定范围。实际结果和覆盖限制以[验证记录](evidence/codex-compaction-chain-2026-12-19.md)为准。

## 范围按实际派发路径划分

按 [ModelRuntime](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/model-runtime.ts#L885) 的内置派发、[策略匹配](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/openai-server-compaction/src/openai.ts#L78)、最终路由及当前启用配置判断。此基线离线目录共 1,671 项，覆盖 9 个 API。每次复测重新枚举，不用数量或名称作为生产白名单。

| 目录 API | 项数 | 已核实差异与验收重点 |
| --- | ---: | --- |
| openai-codex-responses | 9 | 5.6 Luna、6 Astra/Luna/Sol、6.1 Sol/Terra、6.2 Astra/Sol、6.3 Astra 共用原生传输。272,000 和 500,000 两档窗口，各跑 WS、SSE、顶层及首条 developer 指令。只有 6.3 Astra 有真实长上下文数据 |
| openai-responses | 147 | 直连 48 项有独立 WS 与 HTTP 回退。原生构建器 29 项产生 custom，19 项产生 function，7 项在给定样本下还产生延迟工具定义。其余 99 项逐路由核对兼容派发和普通压缩，禁止误套直连逻辑 |
| azure-openai-responses | 47 | 未选中原生远程压缩策略。开启 includeAzure 后，47 项均复现完整 input 与旧 ID 同发。核对开关、部署名和自定义 Azure 端点 |
| bedrock-converse-stream | 207 | Converse 缓存读、写与未缓存输入分列。分别校验正常总量、偏小总量和缺失总量 |
| anthropic-messages | 430 | 输入与缓存分列，长时缓存写入只能计一次。覆盖冷写、命中、流式用量更新与零输出 |
| openai-completions | 747 | 按适配器分离 prompt 中的读写缓存。覆盖兼容网关、重复流式统计、推理和零值字段 |
| google-generative-ai / google-vertex | 34 / 17 | prompt 含缓存。两个适配器都要验证缓存超过 prompt、思考输出和缺字段 |
| mistral-conversations | 33 | 核对缓存拆分、总量及分项回退，防止重复加缓存 |

另测同名不同 API、自定义 provider、替换内置派发、扩展关闭和切换。目录清点、适配器模拟、宿主集成、真实服务四类证据分开记录。通用策略按各自上下文窗口与阈值验收，按路由检查是否启用了特定摘要策略。

## PR 1　压缩窗口和请求构建联合验收

### 1. 分开处理压缩、首次续接、普通增量

- [ ] **压缩操作**仍须匹配最近一次成功的普通请求。保留前缀、响应项、模型、工具、请求设置、提示、缓存键、路由和身份校验。WS 有有效普通响应 ID 时可增量发送触发项。SSE 检查实际成功请求的前缀及响应项，包括已验证的音频省略形式。重启后没有活跃请求记录时沿用既有完整历史路径，禁止为建立缓存多发普通请求。
- [ ] **压缩成功**以完成事件及唯一有效的 v2 压缩项为依据。取消[压缩响应 ID 门控](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/openai-codex-responses.ts#L2739)，保留健康连接并失效旧普通基线，释放原请求体。压缩操作 ID 只作诊断，永不参与普通续接。计费完成但检查点未提交时沿用现有保护。
- [ ] **待发送替换窗口由 [CodexTransportOwner](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/openai-codex-responses.ts#L1177) 持有。** 每个活跃会话在当前代次只保留一个有效检查点标识、分支、模型、API、端点、账户及项目范围、压缩项摘要。连接只缓存普通续接。提交后激活，断线、WS 转 SSE 和发送前拒绝不消费窗口。并发请求和迟到回调须核对代次及检查点。首个普通响应成功即消费，即使没有普通响应 ID。revoke、reset、dispose、会话关闭、切模型、切路由、关闭扩展和 navigateTree 失效。重启、返回分支或重建 owner 时，按已提交检查点及当前匹配的请求视图恢复验证，禁止从旧连接猜测。无可用普通基线时重新发完整窗口。无匹配私有历史的请求不受旧窗口阻挡。
- [ ] **首个普通请求**由当前有效配置构造，省略 `previous_response_id`，发送当前指令、保留的用户项、唯一匹配的压缩项和压缩后新增内容。允许合法变更 reasoning、模式、工具集、tool_choice、temperature、instructions、developer 前缀及 stream_options。保留当前请求自身校验，不再与旧请求逐字段比对。压缩项可能位于不同索引，禁止固定下标。拒绝缺失、篡改、重复或夹带第二个不同压缩项，以及后置钩子重新注入旧 ID。对确需 v2 替换窗口的请求，在所有钩子之后、WS/SSE 发送前验证，包括断线重连。跨身份走既有可移植上下文，禁止发送不匹配的私有产物。保留旧 v1 历史的独立读取规则。
- [ ] **下一次普通请求**从首轮成功的普通响应建立新基线。设置和前缀相符才发送增量。没有普通响应 ID 时保持完整请求能力，不复用过期 ID。发送前取消、观测失败和校验失败保留可恢复状态。发送后失败、连接过期、切换、释放须清除失效连接状态，保留已提交检查点。将压缩后全量原因加入 CodexRequestTrace.fullReason，验证 /session 显示和旧记录读取。
- [ ] **WS 1009**仅对普通请求、确认上传因大小在产生响应前被拒、同一已校验的完整压缩窗口、无取消且当前派发允许回退时，才考虑现有 SSE 路径。复用序列化结果，只有实际 HTTP 正文字节严格小于被拒 WS 帧才回退一次。禁止扩大历史、重复触发钩子、重复执行工具或重发已产生输出及状态不明的操作。验证有无 zstd、更小、相等、更大、已开始输出、观察器失败、取消、SSE 失败及下一轮。压缩操作自身的失败单独处理。

### 2. 宿主统一提供压缩后消息的请求视图

当前[循环](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/agent/src/agent-loop.ts#L377)先执行 context 和转换，[SDK](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/sdk.ts#L390)在转换中消耗预算，随后 [prepareRequest](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/model-runtime.ts#L821) 才解析认证及请求头。选定的改法是把内置派发的请求准备提前到预算前，顺序如下。

1. 宿主从[当前分支](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/session-manager.ts#L473)标明检查点、保留尾部和后续消息的来源，兼容旧 firstKeptEntryId、排队消息和当前未落盘输入。执行一次 context 钩子并取得真实 modelTools。扩展只提供可用检查点及匹配条件。
2. 先完成自动压缩阻断和提交图片校验，再通过 SDK 的单请求准备入口解析实际 provider、内置派发资格、模型、认证快照或刷新、baseUrl、部署、请求头合并与 before_provider_headers。预览与压缩派发共用一次头钩子的结果。冻结准备结果并计算 [requestScope](../packages/openai-server-compaction/src/request-scope.ts)，另核对模型、会话、分支及代次。后续派发消费同一结果，禁止第二次解析认证、重复执行头钩子或以全局变量跨请求传递。自定义流保留自身契约。取消、代次变化和错误均释放本次引用。
3. 在预算前选定历史。匹配远端产物时仅投影检查点后的有效消息，并为当前指令、保留用户项及压缩项预留预算。加密项的实际上下文占用未知，单列估算与发送字节，用后续普通响应用量校准。本地摘要和旧尾部不再挤占后缀预算。身份不匹配或无有效私有路径时按可移植摘要、尾部及新增消息整体计算。保留原始持久来源供工具展示和关联，避免改写会话。预先验证用量代次，禁止切片后重新信任旧用量。
4. 保留提交图片的验证及 context 钩子语义，把 [prepareRequestImages](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/sdk.ts#L568) 从钩子后对全历史执行改到选定请求视图后，再做 convertToLlm、工具结果预算、blockImages、图片及音频策略。检查工具阶段的[音频容量预留](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/request-audio-budget.ts#L8)与发送阶段的最终校验。用同一模型、能力与工具集合构建目标请求。[splitDeferredTools](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/utils/deferred-tools.ts#L8) 只扫描本次实际发送的消息。压缩前已激活且仍可用的工具在加载记录被裁掉后进入顶层 immediate，压缩后新加载的工具保留一对搜索调用和结果。覆盖本次禁用、同名、重复加载、先使用后加载及可移植回退。
5. 选中 v2 窗口时，目标构建器插入保留项、唯一压缩项及后缀各一次，执行 before_provider_request，核对最终身份、边界和容量后发包。禁止钩子在预算后换路由或恢复被剔除的历史。普通请求、dryRun 和压缩预览共用准备和选择逻辑，每次独立请求各运行一次适用钩子。预览不能消费窗口或更新普通基线，保留各自输出预留。[预览](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/agent-session.ts#L2840)直接供[压缩派发](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/sdk.ts#L635)使用时，共用同一准备结果。异步准备放在同步预算预览标记之外，验证头钩子只执行一次，并发预览互不影响。

- [ ] **结构化归属。** 引用相同可走快路径，支持 JSON 深拷贝后按有序、可序列化的规范字段逐项证明前缀等价。钩子可能原地修改，须在钩子前固定可信边界并检测变更。禁止单靠引用、Symbol、文本查找或固定下标。无法证明归属的删除、重排、重复及篡改在发送前拒绝并保留检查点。不得为比对再次序列化整段历史。[getRequestUsageEpoch](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/agent-session.ts#L6395) 对复制品返回 null，[现有回归](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/tests/compaction-request-epoch.test.ts#L30)验证旧用量失效。消息归属匹配不能放宽用量信任。
- [ ] **限制保存内容。** 扩展只保留检查点引用、归属和必要的续接元数据。移除从 message_end 提前复制原始消息到 explicitHistory 再覆盖已裁剪 input 的路径。ToolInfo 缺少语法采样配置，before_provider_request 也没有完整工具集，不在扩展猜测。重启按当前分支重建，跨路由及无法证明来源的消息保留可移植语义，禁止补造私有签名。覆盖 bashExecution 的排除标志、branchSummary、自定义消息、模型切换后返回、拒绝后恢复与重复事件。
- [ ] **对齐消息形状。** 复用 [Responses 转换](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/openai-responses-shared.ts#L219)，覆盖普通及自定义工具、非 code 输入属性、ID、namespace、completed、原始 input、推理签名、阶段、Unicode、超长 ID、空输出、纯文本、多模态顺序和图片 detail。校验新增工具在生效时生成一对 tool_search_call/output，既有加载状态不会因切掉旧尾部而丢失。无 textSignature 时统一单回复、历史和 SSE 响应哈希的回退 ID，测试多条无签名消息，不能全部硬写 msg_pi_0。
- [ ] **保护媒体及预算。** 用真实 SDK 加入压缩后的超长工具结果、MCP 最终裁剪、图片禁用和音频拒绝。断言最终发送和预览均无被丢弃内容。已有原始会话录音策略保持不变，扩展不额外长期持有原录音或把它写入新检查点。验证音频省略哈希、已拒绝原因、后续新增录音与释放。替换 restoreAudioTail 前先证明这些行为等价。
- [ ] **覆盖直连 API。** [直连 WS](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/openai-server-compaction/src/openai-ws-stream.ts#L369) 的工具声明、历史转换、响应解析与 [HTTP 回退](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/openai-server-compaction/src/openai-ws-stream.ts#L750) 一起核对。优先复用 openai-responses-shared 的工具声明、消息转换和事件处理，共享前先核对 WS 事件与 HTTP 的差异。仅保留传输特有的封装、预热、续接和错误处理，禁止只替换一端。保留 GPT 失败即停止和非 GPT 的现有回退规则。覆盖 WS 预热、强制 HTTP、WS 切换 HTTP、压缩预览、工具加载、无语法能力及自定义端点。直连在匹配远程历史时原本抑制旧 ID，维持该安全行为。直连 HTTP 回退目前依赖通用补丁先加 ID 再切片。将两步移到同一传输内，校验后同时生成 ID 和增量，并保留 configuration_update。WS 也需在所有钩子后验证，单靠消息计数无法证明前缀时发完整输入并省略 ID。
- [ ] **Azure 保持完整输入。** [通用补丁](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/openai-server-compaction/src/index.ts#L1099)停止注入 previous_response_id。仅已验证实际前缀、响应、目标身份并真的切出增量的传输可附带 ID。contextLength 为 0、缺失或仅为正数都不足以证明。对 [Azure 适配器](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/azure-openai-responses.ts#L89)在钩子后检查完整输入与旧 ID 互斥，复用宿主准备结果，避免二次查认证。保留显式启用且路由支持的 store、context_management 独立行为，修正通知。覆盖两轮以上、工具续做、路由切换、钩子注入、Azure 域名的 openai-responses 别名、直连 HTTP 及扩展关闭。
- [ ] **错误归属。** 宿主传递有界的失败阶段、稳定错误码和是否已发送。区分请求预览、身份或配置变化、响应边界、非法历史、字节观察器、取消、网络、服务端拒绝及协议异常。预览阶段已分类的错误保持原类别。在 classifyGptCompactionFailure 单列本地前置拒绝，覆盖 InvalidContinuationPayloadError、CodexBodyObserverError、canonical payload 及 sessionId 校验、响应边界不唯一。按实际发送阶段判断，避免仅凭文本推断服务端责任。只记脱敏类别、计数和必要尺寸。

### 3. PR 1 的通过条件

- [ ] 把离线矩阵变成持久回归。每个内置 Codex 模型至少覆盖压缩前普通请求、压缩、WS 同连接首轮完整替换、下一轮增量、确有新增长后的第二次和第三次压缩。其余路线按各自协议验证完整或增量发送。并测无新用户输入的工具续做、WS 断线、SSE、恢复、模型与账户切换。正常函数与 CodeMode 分开测。检查实际帧、工具一次执行、前缀、哈希、用量与错误后的下一次请求。
- [ ] 更新 tests/codex-request-body.test.ts 中第 132、438、565、606 行附近的断言和 tests/provider-contract/openai-compaction-lifecycle.contract.test.ts 的恢复用例。同步 scripts/bench/astra-continuation.ts、tests/astra-continuation.test.ts、scripts/bench/astra-audio-lifecycle.ts 的帧及计数、scripts/bench/astra-evidence.ts 与 tests/astra-evidence.test.ts。历史摘要与校验值保持原样，新记录区分压缩请求为增量和首轮续接为全量。同步扩展 ARCHITECTURE.md、README、当前用法文档和索引。
- [ ] 候选冻结后以短指令和可丢弃工具输出复验真实服务，核对原始 input、cached、output、total 和随机标记。优先补一条非 Astra 订阅模型及有条件的直连路由。按实际窗口取阈值，不能用固定 231,200 或要求所有任务压到 419。没有凭据或未实际发送的路由明确标记为离线。

## PR 2　全模型计量、连续检查点与防循环

### 1. 统一输入和占用口径

- [ ] 由适配器按协议拆分互斥分项。可信输入为 `input + cacheRead + cacheWrite`，完整分项下的普通占用还包括 output。cacheWrite1h 属于 cacheWrite，reasoning 属于 output。总量禁止再次叠加缓存或思考。区分缺失、零和异常值。只报总量时用于容量判断，不能凭默认填零反推精确输入。保留原始用量与计费记录。
- [ ] [Bedrock](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/bedrock-converse-stream.ts#L737) 按 [AWS Converse 缓存说明](https://docs.aws.amazon.com/us_en/bedrock/latest/userguide/prompt-caching.html)汇总输入。[TokenUsage](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_TokenUsage.html) 未明确所有路由的 totalTokens 与缓存分项如何相加。完整分项时用四项之和作为占用下界，缺失或偏小的总量不能掩盖缓存，已含缓存的总量不再加缓存。异常差异标为不可精确比较。历史记录只在明确 Bedrock 来源的读取视图校正，不改写 JSONL。对照 [AI 估算](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/utils/estimate.ts#L39)、[会话](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/compaction/compaction.ts#L164)和 [harness](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/agent/src/harness/compaction/compaction.ts#L170) 三处读取方，禁止把 Bedrock 特例套给其他 API。
- [ ] [静默溢出及零输出 length](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/utils/overflow.ts#L154) 两处都使用含缓存写入的输入。保留 stop 严格大于窗口、length 零输出且达到 99% 的边界，验证限流、非零输出和缓存读写对换。
- [ ] [Google](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/google-generative-ai.ts#L229) 与 [Vertex](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/google-vertex.ts#L246) 对非缓存输入做非负钳制。按 [Gemini usageMetadata](https://ai.google.dev/api/generate-content) 区分已含缓存的 prompt、工具提示、候选输出及思考。缓存大于 prompt 等异常分项不可用于判定进展，避免钳制后再把失真的缓存值当可信输入。
- [ ] 逐 API 覆盖冷写、命中、混合、缺总量、仅总量、缓存子项、异常或重复事件、零值、超界及恢复。验证阈值、状态栏、余量和费用。200,000 窗口、85% 下，1,000 非缓存输入、160,000 读、20,000 写、500 输出应占 181,500，无论原始总量缺失、为 1,500 或 181,500 都应触发。

### 2. 二次压缩以已提交的可见尾部为准

- [ ] 修正 [prepareCompaction](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/compaction/compaction.ts#L918)。上一检查点有 retainedTail 时，供切分的序列为已物化尾部和检查点之后的分支记录，空数组也有效。previousSummary 单独承接一次，禁止将检查点再次计为整段尾部。仅旧格式没有尾部时按真实 firstKeptEntryId 恢复。借鉴 [harness](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/agent/src/harness/compaction/compaction.ts#L642) 的临时条目，避免扫描已裁掉的原文。
- [ ] 宿主在准备期提供同一视图的切点与来源。落在尾部时用已有真实检查点及尾部偏移定位，落在新记录时用真实条目 ID。临时索引和虚拟 ID 不写入 JSONL。保留兼容的真实 firstKeptEntryId 锚点和实际 retainedTail，切点落在旧尾部时不得再拿锚点回读整段。同步迁移 [buildOriginalPrefixMessages](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/provider-aware-compaction/src/index.ts#L130) 和[长度恢复补尾](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/agent-session.ts#L4764)，避免 PR 2 合入时消费者已失效。新切点无法证明时拒绝提交。
- [ ] 对摘要正文、切分回合前缀、新尾部、前缀摘要实际输入分别放置唯一标记。验证两次以上压缩、调大 keepRecentTokens、重启及分支切换后，已裁剪工具中段与已折叠失败源码始终缺席。工具配对、已完成子操作、用户消息保护、文件操作、旧摘要、音频省略、分支摘要和自定义消息保持正确，原始日志不变。

### 3. 阈值决策与恢复

沿用[现有代次统计](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/agent-session.ts#L802)和[自动压缩规则](auto-compaction.md)。在 [shouldAutoThresholdCompact](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/agent-session.ts#L856) 的 provider 决策处补保护，覆盖工具返回、回合结束和提示前检查。按以下顺序处理。

1. 保留禁用开关、已付费未提交保护、materialized 基线和独立的硬溢出恢复。最新有效用量加 trailingTokens 仍用于当前容量检查。仅达到本模型阈值才进入本次决策。
2. **机械裁剪允许升级。** [tool-result-prune-v1](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/agent-session.ts#L4702) 仅在 threshold、没有扩展结果且[裁剪条件](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/compaction/compaction.ts#L409)满足时尝试。扩展取消仍然停止。若裁剪后首个可信响应仍超线且未释放足够容量，允许一次正常摘要流程，跳过同轮再次机械裁剪。无可用新响应时维持原基线及容量保护，禁止为验证裁剪发探测请求。真实摘要失败按现有失败规则停止，不能循环升级。若裁剪后首次已回落，后续真实增长仍可走常规策略。手动和溢出路径不参与机械裁剪。
3. **只比较同一口径。** 对真正摘要或原生压缩，取压缩前最后一次同路由有效普通输入与压缩后首条有效普通输入。首条自身 usageTokens 达阈值且可信输入也达阈值，才判定是否无进展。排除长输出、压缩计费用量、旧尾部、取消、错误、无效分项和后续 trailingTokens。仍需检查新用户消息、工具返回、工具定义和指令变化是否足以解释增长。不要把含字符估值的 tokensBefore 当真实基线。
4. **给出有限决策。** 没有可解释的新增量且输入未下降，立即暂停本轮阈值自动压缩并提示一次。已证实输入下降但仍超线，最多允许一次追加真实压缩。连续两次首条仍超线且没有真实增长则暂停。只有总量或身份、分项不可比时标记未知，不以估值下降批准追加付费尝试。保留余量及独立溢出保护，余量不足时明确停止，不重放工具。只要已回落再增长、出现足以解释超线的新输入或输出、手动压缩成功、切模型或更改阈值策略就重新评估。手动失败不能解除保护。
5. **按分支推导。** 从当前分支 CompactionEntry、已有 contextAccounting、策略与前后普通助手记录推导首条响应及相邻代次结果。忽略其他分支，合并[沿用同一摘要的本地维护记录](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/compaction/normalize-checkpoint.ts#L14)，不能把它们算作新的真实压缩。按 provider、API、模型、可验证的请求范围、窗口和阈值判定可比性。旧记录缺少路由证据时按未知处理。需要的新字段仅随新条目追加最少非敏感信息。不另写可变计数文件或改历史。重启、fork、navigateTree 和恢复后结果相同。仅在策略已有分支遍历或恢复阶段推导，状态栏与 ContextUsageCursor 不新增扫描、临时对象或历史序列化。

| 固定场景 | 预期 |
| --- | --- |
| 原案总量 234,786 → 237,053，工具再增加 122 | 不因这 122 重复压缩。用输入分项对照判因，只有总量时保留未知 |
| 真实输入 230,000，尾部估算 15,000，摘要后真实输入 238,000 | 无可证实新增长时禁止把 245,000 当基线批准重试 |
| 首条 25,000，新增工具 215,000，或随后普通响应升至 240,000 | 允许因真实增长再次压缩 |
| 首条输入 195,000 加新输出 50,000 | 本轮长输出可以触发压缩 |
| 机械裁剪后仍超线，随后真实摘要仍无进展 | 先允许升级一次，再暂停同一状态的自动尝试 |
| 阈值等号、下降但仍超线、缺失计量、改策略、手动成功及失败、重启和分支切换 | 核对判定、付费次数、告警次数、下次请求及容量保护 |

## PR 3　让 provider-aware 摘要走宿主请求管道

- [ ] 按[显式启用的策略](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/provider-aware-compaction/src/index.ts#L249)选模式。deepseek-self-preserve-v1 在同模型同路由使用原前缀，kimi-self-preserve-32k-v1 保留 32,768 预留与独立摘要。superapi-claude 到 DeepSeek 和自定义回退先按既有跨供应商边界检查授权，再为目标准备独立摘要。默认关闭、未命中、拒绝共享、缺少目标模型或认证分别验证。
- [ ] 删除[以请求头删除标记切换模式](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/provider-aware-compaction/src/index.ts#L399)的逻辑。null 只负责在目标请求中删除相应头。跨供应商仅发送获准的摘要所需内容，禁止因删头附带源系统提示、完整工具表、私有前缀、源凭据或旧响应 ID。覆盖目标 baseUrl 覆写、同名不同 API、删头、钩子拒绝与分支变化。
- [ ] 迁移[现有 Kimi 契约](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/tests/provider-contract/openai-compaction-lifecycle.contract.test.ts#L1502)。当前断言带删除标记时切换为 original，用来保留 null 语义。先让独立摘要链完整传递并应用 ProviderHeaders，再改为两种情况都走 standalone。仍须验证只解析一次认证、支持纯请求头认证、目标环境和地址不丢失、取消及跨供应商拒绝优先于查认证。
- [ ] 策略提供目标、模式和指令，宿主按 PR 2 的切点和 PR 1 的单请求准备能力投影。原前缀模式走真实 modelTools、语法采样、延迟工具、上下文钩子、工具预算、blockImages、媒体策略及目标构建器。独立摘要在序列化前执行可见内容限制。两者均走目标认证快照、头和请求钩子、受支持的自定义流、取消及重试规则，移除裸 convertToLlm、手拼工具表及绕开宿主的 completeSimple。复用[辅助摘要作用域](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/supplemental-summary.ts#L49)的隔离和释放机制，显式保留同路由前缀所需缓存策略，禁止污染普通续接、预算与用量基线。
- [ ] [摘要完成检查](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/provider-aware-compaction/src/index.ts#L188)在追加文件列表前验证有非空正文且正常结束。覆盖 signal 已取消、返回 aborted 但 signal 未取消、error、length、toolUse、文本混合工具调用、只有文件列表、取消和迟到完成。均不得提交残缺摘要、执行工具或隐式改换供应商。同测通用摘要入口，保留已有的截断处理及工具拦截。
- [ ] 至少两次连续压缩并恢复。检查切点位于旧尾部内部、边界和新消息时的最终请求，验证同路由前缀一致、敏感内容没有越界、拒绝后没有发包、普通请求能继续正确使用自己的历史。

## 验证顺序

先运行新增的最小失败用例，再跑关联契约。按仓库规则在独立任务目录设置子进程临时环境。候选修正后重建受影响产物，构建与读取 dist 的测试串行。以下是实施时命令，当前未完成产品验收。

```powershell
npm run check
npm run build:offline
node --expose-gc --test tests/codex-request-body.test.ts tests/codex-transport-owner.test.ts tests/astra-continuation.test.ts tests/astra-evidence.test.ts tests/audio-history.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/provider-contract/openai-remote-compaction-fallback.contract.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts
node --expose-gc --test tests/tool-result-budgeted-model-view.test.ts tests/tool-result-contextual-budget.test.ts tests/compaction-request-boundary.test.ts tests/compaction-policy-epoch.test.ts tests/compaction-usage-epoch.test.ts tests/auto-compaction-save-recovery.test.ts
node --expose-gc --test tests/compaction-request-epoch.test.ts tests/compaction-tail-policy.test.ts tests/auto-compaction-percentage.test.ts tests/overflow-provider-boundary.test.ts tests/moonshot-long-cache-usage.test.ts tests/provider-aware-policy-config.test.ts
node --expose-gc --test tests/prefix-request-source-invariants.test.ts tests/tool-result-contextual-budget-source-invariants.test.ts tests/auto-compaction-hot-paths.test.ts tests/compaction-usage-epoch-hot-paths.test.ts
node --expose-gc scripts/bench/codex-request-body.ts
node --expose-gc scripts/bench/astra-audio-lifecycle.ts
node --expose-gc scripts/bench/compaction-usage-epoch.ts
node --expose-gc scripts/bench/compaction-request-epoch.ts
npm test
```

遵守[热路径契约](performance/hot-path-allocation-contract.md)。用同机等量正确工作负载分别报告首轮与稳态、帧数、JSON 与线上字节、分配位置、CPU、峰值及保留内存、监听器和受控回收结果。首轮替换窗口允许比旧小增量更大，不能以少发历史换取性能。
