# Astra 在原生压缩后仍越过阈值的对照验证

2026-12-19，Super Pi `cdbf7aef75d69670b0f2e4e07de887fd7f2bc730`，Node 26.13.0，内置订阅 `openai-codex/gpt-6.3-astra`，Ultra，WebSocket，`remote_compaction_v2`。编译适配器 SHA-256 为 `09ef3d7cb72a09840eeff87ae686a3815bbec92424db3108761aab17e7ac7ebd`。只发送合成数据，没有执行模型生成的工具。真实对照在修改产品前完成。下方三个交付单元分别记录本地离线验收。

## 两次压缩的原因

原会话在 234,786 tokens 时生成并保存压缩项。20,699 是本地摘要和尾部估值。下一次普通请求的记录为 `websocket-delta`、`history=compaction`。该响应报告 237,053 tokens，工具结果估计再加 122，超过 272,000 × 85% = 231,200。[工具返回后的检查](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/coding-agent/src/core/agent-session.ts#L1524)因此再次触发压缩。

[传输层](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/openai-codex-responses.ts#L2742)把压缩响应 ID 保存为续接依据。[增量选择](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/openai-codex-responses.ts#L2140)定位压缩项后将它和之前的历史一起裁掉，实际只发送该 ID 和后缀。下面验证这条路径对服务端报告输入量的影响。

## 真实订阅对照

两次独立实验，各发 7 帧。每组只压缩一次，共用同一压缩项、模型、会话、指令和工具。A 沿用压缩响应 ID。B 在原连接省略 ID，显式发送短历史。C 在新连接发送与 B 字节完全相同的帧。A+、B+ 各再用上一条普通响应 ID 续接一次。表中每格依次为服务端原始输入、其中缓存读取、输出、总量，单位为 token。缓存读取已包含在输入中。

| 步骤 | 1,600 行工具输出 | 15,500 行工具输出 | 大组发送字节 |
| --- | ---: | ---: | ---: |
| 压缩前 | 23343 / 0 / 23 / 23366 | 231844 / 0 / 27 / 231871 | 764144 |
| 压缩操作 | 23452 / 23264 / 63 / 23515 | 231957 / 231765 / 54 / 232011 | 1409 |
| A | 23607 / 23264 / 14 / 23621 | 232103 / 231765 / 36 / 232139 | 1533 |
| A+ | 23704 / 23528 / 24 / 23728 | 232221 / 232024 / 21 / 232242 | 1485 |
| B | 391 / 0 / 34 / 425 | 382 / 0 / 37 / 419 | 5698 |
| B+ | 506 / 0 / 7 / 513 | 505 / 0 / 12 / 517 | 1485 |
| C | 391 / 0 / 36 / 427 | 382 / 0 / 36 / 418 | 5698 |

两组各 6 次普通回复全部精确回显预期值，客户端总量与原始响应一致。A、B、C 均能恢复只在旧工具输出中提供的随机标记。大组 A 与 A+ 持续超过阈值。B、C 输入均为 382。压缩操作本身的消耗单独记录。为观察 A+，实验直接驱动传输层，未让会话调度器在 A 后再次自动压缩。

复现实验时使用 `ModelRuntime` 内置订阅、`createOpenAICodexTransportOwner` 和 `websocket-cached`，禁止 HTTP 回退。把从零开始的 `Row {i}: amber blue green, score {i%1000}, checked.` 逐行放进模拟 CodeMode 输出，末尾追加随机标记，保持用户和系统指令简短。普通回复后用 `owner.compact` 触发压缩。用 `buildRemoteCompactionV2History` 和 `applyRemoteHistoryPayloadPatch` 加入新问题，要求同时回显旧标记和新随机值。按 A、A+、B、B+、C 顺序发出，B 重新从相同压缩窗口开始，不带 A 的两次回复。检查实际发送帧的 ID 归属、压缩项个数、字节及完成事件用量。该实验使用一次性进程内探针。

## 工具返回后直接续做

另一次 4 帧实验仅在内存中让适配器在原有压缩边界校验通过后返回完整压缩窗口。一次真实 CodeMode 调用请求配一次模拟结果，随后压缩，无新用户消息。压缩前、压缩操作、首轮续做、再下一轮分别为 23384 / 0 / 372 / 23756、23873 / 23305 / 60 / 23933、406 / 0 / 32 / 438、522 / 0 / 10 / 532。首轮同连接发送 5,966 B，无旧 ID，有一个压缩项，未明文附带两个随机值，模型准确返回两者。下一轮增量 1,498 B，回显成功。

## 第二次失败与根治验收

[扩展重建](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/openai-server-compaction/src/remote-compaction.ts#L585)把 CodeMode 的自定义工具对转成普通函数对。[原生匹配](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/ai/src/api/openai-codex-responses.ts#L2217)无法找到上一响应。离线模拟中原实现停在第 3 帧，报响应边界不唯一并归类为 `provider_native_failed`，仅恢复原生工具对后第 4 帧成功发出。原会话只记录了分类，未保留原始异常。

修订后的[跨模型修复与验收计划](../responses-compaction-repair-plan.md)取代原四阶段建议。压缩请求的配置一致性检查与压缩后第一次普通请求的检查分开处理。

以下命令对应修复前离线基线，实测 4 项通过。它不执行上面的真实对照，且旧断言允许出现上述问题。

```powershell
node --test --test-name-pattern='native Astra retains CodeMode pairs|Astra probe preserves the third user|Codex post-compaction preflight|Codex post-compaction boundary rejection' tests/codex-request-body.test.ts tests/astra-continuation.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
```

三组共 18 帧，合计输入 1,072,973（含缓存 788,915），输出 898。每种规模一次，仅覆盖该路由当时报告的用量和合成任务连续性，未测其他路由、实际服务端内部存储或完整产品修复。

## PR 1 离线验收

修复使压缩操作与普通请求的续接相互独立。提交后由宿主选取对应路由的检查点和新增消息，复用工具、媒体和消息转换。Azure 始终发送完整输入。直连 OpenAI 遇到远程检查点或音频时保留完整输入。

在 Windows 上，9 条原生 Codex 路由分别连续两次压缩，均在同一连接发送替换历史并恢复普通增量。覆盖无压缩响应 ID、改指令和工具、WS/SSE 下普通和自定义工具、JSON 深拷贝、头钩子计数及拒绝恢复。Azure 开关各 47 个模型 × 2 轮，共 188 次模拟派发，完整输入与旧 ID 同发为零。此处使用离线传输，前文真实订阅验证的是协议选择。

类型检查、12 个包离线构建及下列三组 208 + 145 + 255 项本地测试通过。请求体分配探针每轮 6 组各 32 个请求。基线和候选的 WS 全帧均为 524,690 字节，增量均为 343 字节。两次均释放 36/36 个跟踪对象，剩余监听器及跨响应保留帧为零。每增量新增闭包、Promise、数组及完整请求副本均为零。采样分配主要来自序列化和前缀哈希。基线每请求 3.27–3.30 MB，候选 3.27–3.30 MB，最高堆占用 56.86 → 56.88 MB。未开计量的 WS 请求对中位耗时 4.30 → 4.34 ms，首次未压缩 SSE 的 p95 从 5.56 到 5.74 ms。该探针记录挂钟时间，未分离 CPU 时间。无性能提升结论。

直连 WS 使用同步入口向共享解析器交付分片。64 个分时帧全部送达，测量区间 Promise 初始化由中间异步队列方案的 388 次降至 0。旧格式和 retainedTail 检查点均验证宿主投影、JSON 深拷贝和钩子篡改。音频探针完成 65 次普通请求和 2 次压缩，CPU 453 ms，峰值堆 106.4 MB，结束时 57.1 MB。跟踪的 68 个对象全部释放，剩余监听器为零。

```powershell
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=2 tests/codex-request-body.test.ts tests/codex-transport-owner.test.ts tests/astra-continuation.test.ts tests/astra-evidence.test.ts tests/audio-history.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/provider-contract/openai-remote-compaction-fallback.contract.test.ts tests/provider-contract/mid-conversation-effort.contract.test.ts
node --expose-gc --test --test-concurrency=2 tests/prefix-request-source-invariants.test.ts tests/tool-result-contextual-budget-source-invariants.test.ts tests/auto-compaction-hot-paths.test.ts tests/compaction-usage-epoch-hot-paths.test.ts tests/source-invariants.test.ts tests/compaction-request-epoch.test.ts tests/compaction-request-boundary.test.ts tests/tool-result-budgeted-model-view.test.ts tests/tool-result-contextual-budget.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts tests/provider-contract/model-capability-authority.contract.test.ts tests/bundled-extensions.test.ts tests/image-review-boundaries.test.ts
node --expose-gc --test --test-concurrency=2 tests/allocation-cleanup-hot-paths.test.ts tests/codemode-hot-paths.test.ts tests/provider-tool-args-hot-paths.test.ts tests/codex-header-overrides.test.ts tests/prefix-request-attribution.test.ts tests/request-image-budget-hot-paths.test.ts tests/request-image-budget-session.test.ts tests/provider-contract/capability-downgrade.contract.test.ts tests/provider-contract/codex-sse-framing.contract.test.ts tests/provider-contract/openai-custom-tool-generation.contract.test.ts tests/provider-contract/openai-service-tier-pricing.contract.test.ts tests/provider-contract/responses-reasoning-replay.contract.test.ts tests/provider-contract/responses-terminal-tool-calls.contract.test.ts tests/provider-contract/streamed-tool-argument-ownership.contract.test.ts
node --expose-gc scripts/bench/codex-request-body.ts
node --expose-gc scripts/bench/astra-audio-lifecycle.ts
```

## 跨模型离线复核

同一基线，用内存凭据仓库、离线内置目录和模拟 WS/SSE。未发送新订阅请求。以下矩阵由一次性探针在修复前运行。

- 9 个内置 Codex 模型各 15 项。基线均复用压缩 ID，同连接更改工具会拒绝，缺少压缩响应 ID 会重连。恢复检查点后，普通函数分别带与不带 namespace，扩展历史使 WS 退回全量，SSE 二次压缩在发送前拒绝。CodeMode 在 WS 和 SSE 二次压缩均被拒绝。改用相同请求的原生调用对后上述对照均恢复。135 项符合各自预期，包含预期失败。
- 另对 9 个模型在内存中模拟首轮发送完整压缩窗口，使用原生普通函数调用对。每个模型 9 项正例均同连接全量后恢复增量，3 项反例均在发送前拒绝。共 108 项。只验证发包形状，未覆盖生产版的身份切换、服务端设置支持或 1009 回退。
- 48 个直连 OpenAI 目录项的构建器对照中，29 个原生 CodeMode 为 custom，扩展 WS 声明及压缩历史仍为 function。其中 7 个在给定新增工具时还丢失原生搜索调用与结果。其余 19 个原生为 function。47 个 Azure 项只在开启 includeAzure 时获得扩展续接资格，另 1,567 项均未命中该远端策略或续接判断。目录匹配不代表线上能力验证。
- 模拟已裁剪且去图的输入，历史替换重新带回超预算文字和图片。空数组输出在扩展为 []，原生为 (no tool output)。已有占用算法在 25,000 + 215,000 新工具结果、首条 25,000 后续 240,000、195,000 输入加 50,000 输出时都允许压缩。防循环必须区分这些增长。

复核期间另跑现有 51 项离线测试，全部通过。该命令复跑现有行为，不包含上述临时矩阵。

```powershell
node --expose-gc --test --test-concurrency=2 --test-name-pattern='opaque replay|opaque history|post-compaction|post-checkpoint audio|local retained tails|API WebSocket and HTTP fallback|SSE compaction accepts|direct Responses WebSocket|direct WebSocket continuation|manual Codex compaction|materialized loop guard|current-epoch|wrong-model|threshold compaction|1009|SDK Codex generation|^gpt-6.* preserves stable' tests/compaction-usage-epoch.test.ts tests/compaction-policy-epoch.test.ts tests/compaction-request-boundary.test.ts tests/audio-history.test.ts tests/codex-request-body.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
```

## 跨 API 的自动压缩与摘要复核

同一基线，Node 进程内模拟响应、内存会话与占位认证，未发起真实服务请求。离线目录的 1,671 项分属 9 个 API，详见[范围表](../responses-compaction-repair-plan.md#范围按实际派发路径划分)。以下是针对性反例，不能按目录总数推算线上故障率。

| 路径 | 输入与观测 |
| --- | --- |
| Azure | 实际 Azure 适配器、扩展生命周期钩子和模拟 SSE，每个模型连续问答两轮。在 fetch 边界检查序列化请求体。includeAzure 开、关各 94 个请求，第二轮均保留两个用户输入。开启时 47/47 同时带首轮响应 ID 和 context_management，关闭时 0/47。未测试 Azure 服务端如何处理重复历史 |
| Bedrock | 直接驱动 handleMetadata，输入 1,000，输出 500，读缓存 160,000，写缓存 20,000。总量缺失或报 1,500 时，AI 与会话估算均为 1,500，200,000 窗口的 85% 阈值未触发。报 181,500 时估算与触发正常。[AWS 缓存说明](https://docs.aws.amazon.com/us_en/bedrock/latest/userguide/prompt-caching.html)确认总输入须含读写缓存。[字段定义](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_TokenUsage.html)要求 totalTokens，缺失属于健壮性测试，未证实线上各路由总量都偏小 |
| 静默溢出 | 同一 200,000 窗口，stop 输入 200,001，length 零输出时输入 198,000。均保留 1,000 未缓存输入，其余放 cacheRead 时两例均检出，换成 cacheWrite 后两例均漏报 |
| Google / Vertex | 仅替换流式 SDK 返回值。prompt 100，候选输出 6、思考 4，总量 110。缓存 80 时，34 + 17 项的非缓存输入均为 20。异常缓存 110 时均为 −10。此为异常网关夹具，[正常协议](https://ai.google.dev/api/generate-content)的 prompt 已包含缓存 |

**重复压缩。** 内存分支放入带中段标记的 66,016 字符成功工具结果和五组较新问答。使用 60,000 估算、100,000 窗口和 50% 阈值触发 prepareToolResultPruneCheckpoint，省略 59,767 字符。提交后标记在 retainedTail 和实际会话视图中均消失。追加一组问答，按原始分支再调用 prepareCompaction。

- keepRecentTokens 为 128 时标记回到 messagesToSummarize，为 4,096 时回到 turnPrefixMessages。在原工具回合之前另加一组含 48,000 字符回复的问答，保留预算 33,000 时标记进入新 retainedTail。
- 第一组在 1,024、4,096、14,000 时，buildOriginalPrefixMessages 从 buildContextEntries 查找旧切点均抛出 `original compaction prefix boundary is unavailable`。在 128 时前缀构造可成功，仍存在摘要吸收旧内容的问题。
- 单独构造一个失败 CodeMode 调用及其结果。在 128 预算下 normalizeUnconsumedCompaction 已折叠源码。追加六组问答再压缩，维持 128 时未复现，提高到 4,096 时原始源码标记进入 messagesToSummarize。未执行任何工具。

**摘要模式与结束原因。** 显式启用三个预设并模拟允许跨供应商摘要，比较目标认证 headers 有无 null 删除标记。DeepSeek 两次都走原前缀。Kimi 及 superapi-claude 到 DeepSeek 在无标记时走独立摘要，带标记时均改用原前缀并带上样本工具。此实验观察策略传参，未发现绕过项目授权的证据。单独给 compactWithOriginalPrefix 注入带部分文本的结果，signal 未取消。stop、aborted、length、toolUse 均返回文本，仅 error 被拒绝。尚未用真实服务检验检查点提交。预算与钩子绕行由[调用链](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/packages/provider-aware-compaction/src/index.ts#L399)核对，需在宿主集成测试中验收。

本轮 41 项相关离线测试和 3 项生命周期契约通过。[现有 Kimi 契约](https://github.com/dragonbaba/super-pi/blob/cdbf7aef75d69670b0f2e4e07de887fd7f2bc730/tests/provider-contract/openai-compaction-lifecycle.contract.test.ts#L1502)明确期望带 null 时切换到原前缀。修复必须保留其认证快照和删头保证。上表及连续检查点反例由一次性探针复现，尚待加入持久回归。

```powershell
node --expose-gc --test --test-concurrency=2 tests/compaction-request-epoch.test.ts tests/auto-compaction-percentage.test.ts tests/provider-aware-policy-config.test.ts tests/overflow-provider-boundary.test.ts tests/compaction-tail-policy.test.ts tests/compaction-usage-epoch.test.ts tests/compaction-policy-epoch.test.ts
node --expose-gc --test --test-name-pattern='provider-aware self summaries|native SDK compaction consumes one auth snapshot|manifest-loaded compaction packages preserve selection' tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
```

## PR 2 离线验收

Bedrock Converse 的三个总量样本均得到 181,500 tokens，达到 200,000 窗口的 85% 阈值。旧记录没有改写。Google 34 和 Vertex 17 项的异常缓存样本中，未缓存输入均由 −10 变为 0。缓存读写交换后的静默溢出和零输出截断判断一致。模拟分支上，首次真实输入仍高且未下降时暂停重复压缩，首条输出计入新增内容，机械裁剪后可以升级。首条 25,000 后新增 215,000 的工具结果允许再次压缩。

保留目标 32、128、256、512、1,024、4,096、14,000、20,000 的重复切分均能构建前缀，摘要、回合前缀和新尾部均无已删除中段。旧源码和音频省略不影响归档。两组本地测试 130 和 267 项通过。未连接真实 Bedrock、Google 或其他订阅。

同机 4 次查询探针基线与候选都读取 329,509 tokens，历史序列化、标识编码、保留会话和设置对象均为零，峰值堆 48.95 → 48.91 MB。候选另跑 256 次，峰值 49.07 MB，释放后 47.93 MB，采样分配约 197 KB，主要来自内存采样、占用返回值和测试断言。CPU 计数低于当前时钟分辨率，无法比较速度。

```powershell
npm run check
npm run build:offline
node --test --expose-gc --test-concurrency=2 tests/compaction-policy-epoch.test.ts tests/compaction-request-boundary.test.ts tests/compaction-request-epoch.test.ts tests/compaction-tail-policy.test.ts tests/compaction-usage-epoch.test.ts tests/compaction-usage-epoch-hot-paths.test.ts tests/auto-compaction-hot-paths.test.ts tests/auto-compaction-percentage.test.ts tests/auto-compaction-save-recovery.test.ts tests/overflow-provider-boundary.test.ts tests/request-input-estimate.test.ts tests/audio-history.test.ts tests/provider-contract/bedrock-incremental-arguments.contract.test.ts tests/provider-contract/gemini-signed-history.contract.test.ts
node --test --expose-gc --test-concurrency=2 tests/pi087-length-recovery.test.ts tests/provider-aware-policy-config.test.ts tests/moonshot-long-cache-usage.test.ts tests/model-cost-accounting.test.ts tests/compaction-instructions-lifecycle.test.ts tests/compaction-instructions-allocation.test.ts tests/compaction-custom-instructions.test.ts tests/tui-resume-compaction-history.test.ts tests/tui-context-usage.test.ts tests/source-invariants.test.ts tests/allocation-cleanup-hot-paths.test.ts tests/provider-tool-args-hot-paths.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/provider-contract/openai-remote-compaction-fallback.contract.test.ts
node --expose-gc scripts/bench/compaction-usage-epoch.ts
```

## PR 3 离线验收

以 `9301424ee` 为基线。修复前，删头标记会改变摘要模式，独立调用也会接受被取消或截断的正文。宿主测试还复现了跨供应商上下文钩子拿到源模型、拒绝后继续派发以及纯文本模型的自定义流拿到图片的问题。

候选通过 208 项生命周期与摘要测试和 289 项预算、媒体、能力与分配检查。DeepSeek 连续压缩的切点先落在尾部偏移 1，重载后落在偏移 0，最后落入新历史。下一条普通请求只看到新摘要、保留尾部和新问题。自定义流确认原前缀使用 long，Kimi 和跨供应商独立摘要使用 none。模拟 HTTP 请求确认目标地址、凭据和删头生效。钩子拒绝、分支变化和注入旧续接 ID 均无派发。迟到、取消、截断、空正文和混入工具调用的结果均未生成检查点。 复现时等待中的上下文、请求头、请求体钩子收到取消信号的数量为 0/3，传入本次摘要的信号后为 3/3，随后普通压缩成功。

同机策略选择探针各 32 次，显式预设与配置文件两组均复用 32 份认证快照，额外查询为零。每组 177 个追踪引用和 36 个准备回调全部释放，销毁后注册数为零。显式预设基线和候选每次采样分配约 15.0 和 11.2 KB，p95 为 0.060 和 0.043 ms，主要分配点为扩展上下文、探针及策略执行。配置文件组每次约 25.5 KB，p95 为 0.131 ms，包含路径构建和文件读取。探针使用合成回调，未测线上缓存命中、完整推理耗时或峰值堆。此次变更在请求准备与摘要完成时执行，没有新增逐增量回调。

```powershell
npm run check
npm run build:offline
node --test --expose-gc --test-concurrency=2 tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/provider-aware-policy-config.test.ts tests/compaction-tail-policy.test.ts tests/compaction-custom-instructions.test.ts tests/compaction-instructions-lifecycle.test.ts tests/compaction-instructions-allocation.test.ts tests/provider-contract/branch-summary-options.contract.test.ts tests/provider-contract/openai-remote-compaction-fallback.contract.test.ts tests/auto-compaction-save-recovery.test.ts tests/pi087-length-recovery.test.ts
node --expose-gc --test --test-concurrency=2 tests/prefix-request-source-invariants.test.ts tests/tool-result-contextual-budget-source-invariants.test.ts tests/auto-compaction-hot-paths.test.ts tests/compaction-usage-epoch-hot-paths.test.ts tests/source-invariants.test.ts tests/compaction-request-epoch.test.ts tests/compaction-request-boundary.test.ts tests/tool-result-budgeted-model-view.test.ts tests/tool-result-contextual-budget.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts tests/provider-contract/model-capability-authority.contract.test.ts tests/bundled-extensions.test.ts tests/tool-result-presentation-source-invariants.test.ts tests/request-image-budget-session.test.ts tests/tool-result-budget-status.test.ts tests/allocation-cleanup-hot-paths.test.ts tests/moonshot-long-cache-usage.test.ts
node --expose-gc scripts/bench/provider-request-preview.ts --provider-aware
node --expose-gc scripts/bench/provider-request-preview.ts --provider-aware --policy-file
```

## 补修与冻结候选复验

基线 `924aa96f3`。直连 OpenAI 的 WS 与 HTTP 两条路径在函数工具、语法工具、无有效签名文本和推理档位四组样本中，8 项都未能按预期续接或保留档位。Codex 跳过已取消回复或补齐孤立调用后，WS 两组失去增量，SSE 两组拒绝压缩。阈值 231,200、旧输入 234,000、本地估算 230,000、实际输入 237,000、输出 1,200 的样本会再次压缩。仅有总量或不可核实输入时结果相同。默认摘要、DeepSeek 和 Kimi 在切点为零时均请求重新摘要。

修复后统一按实际转换游标记录助手回复，排除合成工具结果。以上 12 项传输测试全部通过。旧通知在两次成功增量后仍为零，现按成功派发去重提示一次。阈值样本分别暂停或报告未知。空队列不生成本地摘要，匹配的远端检查点可以单独替换。跨账户不复用。覆盖手动、自动、恢复、后续正常请求及可见的 Bash、自定义消息和分支摘要。

### 冻结候选的 Astra 实机复验

2026-12-19，Windows，Node 26.13.0。以基线加代码及测试生成 Git 树 `34c26f6446a2a6e2b5d810f1ff9b5943400b6866`，离线构建的 Codex 适配器 SHA-256 为 `2babfd5e83589e68b7b5cd5331d69acba533063bcfd665cc9ade0a8c6507d6db`。一次真实内置 `openai-codex/gpt-6.3-astra` 订阅，Ultra，`websocket-cached`，窗口 272,000，85% 阈值 231,200。预检首次未加载认证状态，发送零帧。恢复正常的本地状态加载后执行以下四帧。表内为服务端原始数据，缓存读已含于输入。

| 同一连接的请求 | 输入 | 缓存读 | 输出 | 总量 | 实发字节 | 续接依据 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 初始合成工具输出 | 231,761 | 0 | 26 | 231,787 | 763,606 | 完整历史 |
| 原生压缩 | 231,807 | 231,748 | 78 | 231,885 | 856 | 初始响应 ID |
| 提交后的替换窗口 | 324 | 0 | 33 | 357 | 5,309 | 一个压缩项，无旧 ID |
| 下轮普通请求 | 387 | 0 | 14 | 401 | 992 | 新普通响应 ID |

使用一次性进程内探针，调用编译产物的 `owner.stream`、`owner.compact` 和扩展的规范请求与历史构建器。沿用上文 15,500 行合成 CodeMode 结果，末尾放随机标记。首轮要求复述标记，再压缩并给替换窗口和下轮各追加一个不同的随机值。校验三次回显、连接身份、帧内 ID 归属、标记没有明文重发和完成事件用量。3/3 精确回显。没有 HTTP 回退、工具执行或原会话上传。该探针手动驱动一次检查点替换，未在真实订阅运行会话调度器、其他模型或直连 OpenAI。实测后仅调整直连 OpenAI WS、测试和文档。重建后的 Codex 适配器及共享转换器校验值与实测时一致。

### 补修离线验证

直连历史的初始推理档位为 `none`，当前请求改为 `high` 时，HTTP 请求加密推理内容，WS 漏发 `include`。统一沿用请求构建器的 `include` 后，两条路径重置续接再完整回放均保留了加密推理项。

类型检查、12 包构建、两组 288 和 204 项测试通过。相同机器、每组 32 次、六组传输样本，WS 完整帧 524,690 字节、增量 343 字节，前后相同。请求分配采样约 3.27–3.30 MB，主要为序列化及哈希，峰值堆 56.95 → 56.90 MB。未计量 WS 请求对 p50 为 4.94 → 4.48 ms。36/36 引用释放，逐增量新增回调、Promise、数组和完整副本均为零。直连 WS 的 64 个分时帧全部交付，测量区间新增 Promise 为零。音频样本 65 次请求、2 次压缩，CPU 468 ms，峰值堆 106.53 MB，结束时 57.26 MB，68/68 引用释放。256 次状态查询没有历史序列化和遗留会话，峰值堆约 49.09 MB，CPU 低于时钟分辨率。无提速结论。

```powershell
npm run check
npm run build:offline
node --test --test-concurrency=2 --expose-gc tests/codex-request-body.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts tests/compaction-policy-epoch.test.ts tests/compaction-tail-policy.test.ts tests/compaction-usage-epoch.test.ts tests/overflow-provider-boundary.test.ts tests/provider-aware-policy-config.test.ts tests/provider-contract/mid-conversation-effort.contract.test.ts tests/provider-contract/openai-remote-compaction-fallback.contract.test.ts tests/auto-compaction-save-recovery.test.ts tests/compaction-request-boundary.test.ts tests/codex-transport-owner.test.ts tests/compaction-custom-instructions.test.ts tests/compaction-instructions-lifecycle.test.ts tests/audio-history.test.ts
node --expose-gc --test --test-concurrency=2 tests/prefix-request-source-invariants.test.ts tests/tool-result-contextual-budget-source-invariants.test.ts tests/auto-compaction-hot-paths.test.ts tests/compaction-usage-epoch-hot-paths.test.ts tests/source-invariants.test.ts tests/compaction-request-epoch.test.ts tests/compaction-request-boundary.test.ts tests/tool-result-budgeted-model-view.test.ts tests/tool-result-contextual-budget.test.ts tests/provider-contract/model-capability-matrix.contract.test.ts tests/provider-contract/model-capability-authority.contract.test.ts tests/bundled-extensions.test.ts tests/provider-contract/openai-service-tier-pricing.contract.test.ts tests/provider-contract/responses-reasoning-replay.contract.test.ts tests/provider-contract/responses-terminal-tool-calls.contract.test.ts tests/provider-contract/openai-custom-tool-generation.contract.test.ts tests/provider-tool-args-hot-paths.test.ts tests/allocation-cleanup-hot-paths.test.ts tests/compaction-request-boundary.test.ts tests/compaction-instructions-allocation.test.ts tests/astra-continuation.test.ts tests/astra-evidence.test.ts
node --expose-gc scripts/bench/codex-request-body.ts
node --expose-gc scripts/bench/compaction-usage-epoch.ts
node --expose-gc scripts/bench/astra-audio-lifecycle.ts
```
