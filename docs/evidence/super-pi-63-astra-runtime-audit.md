# Super Pi 6.3 Astra 缓存与运行性能审查

**历史审查**　2026-12-13，Windows，Node 26.13.0，main `8cdce6124`，启动器指向该版本的 dist。以下发现和建议仅对应当时的源码。后续验证见 [Astra 适配](codex-astra-63.md)和[指令缓存](codex-cacheable-instructions.md)。

## P0　模型识别与指令缓存

本机离线目录缺少 `gpt-6.3-astra`。[目录生成器](../../packages/ai/scripts/generate-models.ts)的 Codex 列表截至 6.2。实测仅给模型短名无法解析，带 `openai-codex/` 前缀触发[保守回退](../../packages/coding-agent/src/core/model-runtime.ts)。此时上下文 32,768、最大输出 4,096，关闭推理、工具、图像、显式缓存键、WS 续接和远程压缩。相同会话上下文在回退请求中得到 0 个直接工具。关闭客户端缓存能力本身无法证明服务端完全没有隐式命中。[能力表](../../packages/ai/src/model-capabilities.ts)上方注释仍称允许基础串行工具，与实现不符。

即使补全能力，[Codex 请求构造](../../packages/ai/src/api/openai-codex-responses.ts)只把 6.2 Astra / Sol 的稳定指令放入首条 developer。[OpenAI 缓存指南](https://developers.openai.com/api/docs/guides/prompt-caching)说明从 6.2 起，顶层 instructions 在可缓存断点之后。该问题限定于本次核实的官方 Codex 路由。

用真实订阅路由、编译后的 ModelRuntime 和独立传输所有者测试。临时借用 6.2 Astra 的客户端能力，实际请求 ID 为 `gpt-6.3-astra`，low，分别使用新会话。固定 320 行合成词表，共 18,432 个 ASCII 字符，只发简短请求、此前回复，不发工具、项目或个人数据。两组之间只调整指令位置，B 组用 onPayload 把指令移到首条 developer，顶层保留默认短句。8 次均回复 READY，各输出 5 token。

| 组别 | 首轮未缓存输入 | 第 2 / 3 轮未缓存输入 | 第 2 / 3 轮读取缓存 |
| --- | ---: | ---: | ---: |
| A　当前顶层 | 4,196 | 4,215 / 4,234 | 0 / 0 |
| B　首条 developer | 4,206 | 129 / 148 | 4,096 / 4,096 |

两组首轮均为 WS 全量，后续均为增量且历史前缀保留。A 组独立复测两轮，读取计数均明确上报为 0。B 组后两轮合计读取 8,192 / 8,469，约 96.73%。仅代表短合成对照，未测长期保留、在线压缩或真实任务命中率。

建议先核实订阅目录中的实际限制和工具能力，再补生成源、模型数据、指令放置和变更推理强度的兼容测试。保留自定义端点和显式禁用 developer 的分支。验收须覆盖全量、增量、断线、压缩、恢复、切模型和工具历史配对。不能直接沿用 6.2 的计价、上下文或长保留设置。

## P1　扩展和启动

[启动器](../../scripts/superpi.mjs)从 14 个包读出 21 个入口，另有 2 个本地入口、1 个隐藏内联扩展，隔离会话共加载 24 个，错误 0。用空工作目录、隔离 HOME、离线占位认证和 SP_TIMING=1，测进程启动到 RPC get_commands 成功。各预热一次，交错 6 轮，以下为中位数。

| 配置 | 文件入口 | 内联 | 返回的命令及模板数 | RPC 毫秒 |
| --- | ---: | ---: | ---: | ---: |
| 默认 | 23 | 1 | 36 | 651.8 |
| 诊断子集 | 12 | 0 | 20 | 606.0 |
| 关闭扩展 | 0 | 0 | 10 | 474.3 |

诊断子集保留记忆、目标、两种压缩、动态指令、状态栏、工具分类、三个守卫、会话管理和子代理。少了 16 个命令或模板，仅节省 45.7 毫秒。另用 120×40 ConPTY 全屏交错 4 轮，首个可识别界面标记中位数默认 789.3 毫秒、关闭扩展 620.4 毫秒。标记不能代表已处理首个按键。

独立分离 Node 编译缓存和 Jiti 转译缓存，每组 3 次，保持全部扩展，未清操作系统文件缓存。两者冷启动 2,007 毫秒，仅 Jiti 冷 1,972 毫秒，仅 Node 冷 875 毫秒，两者暖 695 毫秒。空缓存启动写入 155 个 Jiti 缓存文件。按加载顺序，冷导入中位数较高的是 Goal 251、OpenAI 压缩 183、子代理 165、资源生命周期守卫 159 毫秒，含首次使用的共享依赖。暖启动 CPU 采样也观察到 Jiti 别名规范化和模块路径检查。

建议优先验证随包预编译和按需导入重模块，保留源扩展热重载、模块唯一性、失败重试、守卫及权限边界。对等比较首次用工具和重载的耗时，避免把启动工作推迟到第一条操作。没有足够证据建议删除某一扩展。

## P1　长代码渲染

在 5,000 条既有历史、每 20 个更新合并一次的全屏组件基准中，每档运行 3 次。表中为各轮渲染到同步输出端 P95 的中位数，单位为毫秒，未包含终端模拟器实际绘制。

| 交付次数 | 文本约 UTF-16 单元 | 连续正文 | 连续 TypeScript 代码块 |
| ---: | ---: | ---: | ---: |
| 100 | 34,900 | 0.463 | 1.759 |
| 200 | 70,900 | 0.503 | 3.469 |
| 400 | 142,900 | 0.628 | 6.556 |

各组末尾标记和组内输出哈希一致，每次交付产生一帧，已完成项重绘 0，调度残留 0。200 次交付的独立分配采样约为正文 0.48 MB/次、代码 1.29 MB/次。CPU 栈集中于 [Markdown](../../packages/tui/src/components/markdown.ts) 行宽、图像判断与 [RetainedItem](../../packages/tui/src/components/retained-item.ts) 的 Kitty 行扫描和活动行快照。代码正文变化使整块签名无法复用。优先验证只重算变化行，覆盖跨行高亮、闭合围栏、宽度变化、图片与中英文混排。

独立生命周期测试经过 5 次缩放循环，受控 GC 前后基线堆约 22.63 / 22.68 MB，缩放时观测峰值 75.57 MB。清空后已缓存行、视口记录和 Kitty 行引用均为 0。不能据此排除所有长期泄漏。

## P1–P2　工具、技能和 MCP

- 离线完整扩展会话有 39 个目录工具，启用网页搜索后 40 个，加入 26 个模拟 MCP 工具后 66 个。初始激活 25 个，直接声明 7 个。发现并激活 MCP 入口及一个远端工具后，激活数变为 27，跨 4 次请求构造的系统提示和直接工具各自哈希不变。切换顶层控制或权威指令允许前缀变化。当前已包含 ast_search。
- 两份非 Astra 会话共 772 次 CodeMode，25 次外层失败，其中 24 次脚本错误、1 次辅助函数错误。7 次引用 r 失败均有上一脚本声明、本次未声明且已记录子调用的特征。当前隔离复现中，第二次列表查询成功后引用旧变量失败，下一脚本仍能读取已提交的 store 值。建议开头标明每次使用独立 VM，并在此类错误中指引复用结果引用，避免重做已完成的操作。
- 当前工作区发现 4 个技能，元数据段 2,311 UTF-8 字节，诊断 0。启动发现会读取文件解析元数据，默认仅将名称、说明、路径放入提示。两份会话未见直接读取 SKILL.md 的记录，无法据此判定技能无用。建议分别统计可见、显式调用和正文读取。
- 真实本地 Blender MCP 只做连接和目录发现。单次连接列出 26 个工具、24 份输出结构，约 1,484 毫秒。隔离磁盘缓存复读及注册约 0.9 毫秒，名称顺序一致，关闭后进程与作业句柄为 0。发现可后台执行，缓存不代表连接可用。保留按工作区隔离和重连校验。
- 用真实目录离线比较搜索。限定服务器后，scene / render 分别命中 3 / 4 个，场景 / 渲染均为 0。通用工具搜索 blender 渲染会选择 6 个候选，前两项是代码执行工具。另在通用目录中搜索“搜索记忆”还会选中网页搜索。仅涉及候选激活，未执行远端业务。建议先处理中文组合意图、服务器名降权、无命中时列名称，保留精确名称、歧义处理和授权约束。

## 复测

定向离线回归两批合计 607 项通过，无跳过。以下命令覆盖核心路径。启动复测可在隔离目录运行 `node scripts/superpi.mjs --offline --mode rpc --no-session`，写入一行 `{"id":"audit","type":"get_commands"}`，收到成功响应后关闭 stdin。按组隔离 TMP、TEMP、TMPDIR 和 NODE_COMPILE_CACHE，使用相同离线占位认证。线上合成对照另需授权和真实登录。

```powershell
node --experimental-strip-types --test tests/codex-request-body.test.ts tests/codex-transport-owner.test.ts tests/cache-overlap.test.ts tests/tool-prefix-stability.test.ts tests/bundled-extensions.test.ts tests/codemode-default-config.test.ts tests/skill-metadata-retention.test.ts tests/mcp-schema-cache.test.ts tests/mcp-background-activation.test.ts tests/tui-real-hot-paths.test.ts tests/provider-contract/openai-compaction-lifecycle.contract.test.ts
foreach ($n in 100,200,400) {
    node --expose-gc scripts/bench/tui-paced-real-leaf.ts --growing --timing-only --deliveries $n
}
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --growing --deliveries 200
node --expose-gc scripts/bench/tui-retained-lifecycle.ts --items 5000 --cycles 5 --runs 1 --warmup 1
```
