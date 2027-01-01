# Codemode 使用说明

Super Pi 默认通过 Codemode 执行普通工具。模型直接调用 `codemode`，在脚本内调用 read、bash、edit、MCP 等工具。tasks、subagent_tasks、subagent、ask_user、Plan/Goal 等编排和控制工具保持直接调用。CodeMode 的 `ALL_TOOLS` 只列脚本可用工具；`describeTools` 对已激活的顶层工具返回 `TOOL_DIRECT_ONLY`，应按模型收到的顶层 schema 调用。`tool_search` 激活未激活工具，并报告准确名称或类别中已激活的工具；搜索为空不代表顶层工具不存在。工具白名单、Plan mode、权限和取消规则继续生效；`--no-tools` 可以禁用工具。

误把已激活的脚本工具当作顶层工具调用时，`TOOL_NESTED_ONLY` 表示该次操作没有执行。仅当本轮提供 `codemode` 时，提示才会给出 `await tools["name"](args)` 写法。未就绪或停用的名称不会因此被激活。

## 基本调用与树状卡片

中文查询按原文顺序识别检索范围，允许英文、数字前缀和重复词。例如 `Pi 查询对话记录`、`查询聊天机器人聊天记录` 会选择 `session_search`。单独的“历史”不会限定为会话。“查找浏览器历史记录”优先匹配浏览器。分词器拆开的“物联网”“车联网”“互联网”会按完整词匹配。

“查询多端联网同步架构文档”和“查询互联网协议”优先匹配专用工具，没有匹配时才考虑可用的 `web_search`。“查询不联网时的本地缓存策略”和“请勿联网，查询缓存策略”仍可匹配缓存工具，找不到时也不会推荐网页搜索。“请联网查询无需联网的缓存策略”明确要求上网查资料，其中“无需联网”描述的是缓存策略。“查询同步架构，请联网后再查询”也会选择网页搜索。这里的中文判断只影响当次工具发现，不执行搜索、不停用已激活的工具，也不改变沙箱网络权限。

用 `tool_search` 查询“搜索历史记忆”或“查找最近的会话”会选择会话搜索工具 `session_search`。“联网搜索”优先选择已配置的网页搜索。对于已在目录中的服务器，像 `blender 场景渲染` 这样的组合查询只选择 `mcp_search_tools` 入口，把同一查询交给它可取得具体候选。中文能力词支持连写、标点和有限的中英文映射，匹配更多不同能力词的工具排在前面。指定服务器但找不到能力词时，已就绪的目录会同时返回首批可见名称。可改用英文或按名称浏览。精确查询不扩展同义词。发现和激活都不会代替执行授权。

### 执行前检查

**脚本和返回值。** `code` 从第一行起使用 JavaScript。新会话直接执行已知操作，无需先列出 `ALL_TOOLS`。不确定某个工具是否可用时，在同一段脚本内检查 `"read" in tools` 等具体名称并继续执行。把 shell 命令放进当前已激活工具的 `command` 字符串内，使用对应 shell 的语法。需要消费返回值时先用 `const` 接住，再用同一个变量名读取内容或状态。

```js
const result = await tools.bash({ command: "pwd" });
text(result.content[0]?.text);
```

每次脚本都在新的虚拟机中运行。上次的 `result` 或 `r` 在本次没有定义。跨脚本传递少量标识时，可以在成功的脚本中调用 `store("task", id)`，下次用 `const id = load("task")` 取回。失败的脚本不会提交存储变更，已执行的工具操作仍然有效。

遇到 `ReferenceError` 时先查子调用记录和退出状态。有 Data 引用就用 `readOutput`，有 Output 路径就分页读取。两者都没有时查看已有记录并核实当前状态。不要用上次脚本的 `show` 引用，也不要为了恢复输出而重跑已完成的操作。

**执行前提。** 依赖陌生解释器、模块或批处理输入时，先在实际工作目录和环境中验证一个代表性输入。用同一个解释器探测导入。根据 `details.shellExecution.exitCode` 和代表性产物决定是否扩大执行范围。先保留生产命令的退出码，再从日志取样。

**修改的版本。** 修改已有文件前获取目标的当前原生读结果，或按[读取与修改](#读取与修改)复用可延续的自提交版本。对同一目标依次读取、计算和修改。若中间有其他操作可能改动目标，重新读取并匹配原文。沙箱编辑继续按该工具的 schema 传入 snapshot。

**输出范围。** 先确定下一步需要哪些字段、行或失败样本。已知行范围时直接用 `tools.read({ path, offset, limit })`，其中 `offset` 从 1 开始。批量查询可以一次完成，向模型返回计数、相关失败和路径。预计报告或日志很长时，在首次执行时让生产者写入任务文件，保留退出码和路径，再按需读取。结构化输出按[原始输出与结构化数据](#原始输出与结构化数据)取字段或页；分页时沿用返回的 `nextOffset`。

**先确认文件范围**　需要事先知道哪些内容会省略时，调用 `tools.read({ path, preview: true })`，可以带上计划使用的 `offset` 和 `limit`，或传上一次实际读取返回的 `cursor`。预检沿用读取权限，在本地计算本页范围，只返回提示，不返回正文、图片、续读凭据或可编辑版本。它会产生一次读取开销。范围已经明确时直接读取即可。文件可能在两次调用之间变化，以实际读取为准。

普通文本单页最多 2,000 行或 50 KiB。请求行数超限时，原生读取调用栏预先标出超过一页的行段。默认从文件开头读取本地文本时，已知文件超出字节上限就先发出大小提示。行数和 UTF-8 边界可能让实际页更短。发生截断时，正文前列出实际可见行、缺失行和下一次的 `offset`。超过 256 KiB 的本地文件使用最多 16 KiB 的窗口。窗口提示里字节从 0 起算，区间右端不包含在内。续读使用同一路径和返回的游标，行内截断时不要改用下一行。只有范围提示的预检不能代替编辑前的实际读取。

### 运行与查看结果

后台完成通知仅供模型使用，TUI 在状态栏汇总进度和终态。需要查看保留结果时，将通知中的查询参数传给顶层 `tasks`，子代理也可使用已暴露的顶层 `subagent_tasks`。任务 ID 包含末尾序号。用户可通过 [后台任务命令](background-tasks.md) 主动查看详情。

已授权的 Git 和文件操作可直接执行。遇到尚未满足的前置条件时，先报告事实并完成其余可做的步骤。只有用户的决定会改变后续执行时才调用 `ask_user`。单题使用 `question`，同时需要决定的独立事项可以放入一次调用的 `questions` 数组（1–3 题，每题有独立 ID）。依赖前一个答案的追问留到下一轮。每题可提供 2–3 个具体方案，界面在末尾追加「自定义回答…」。开放题直接填写文字。

终端用 ↑↓ 选择，进入自定义选项后直接输入。Enter 保存本题，最后一题的 Enter 提交整组。多题时 Esc 返回上一题并保留草稿，第一题按 Esc 停留原处；单题按 Esc 取消。提交前的选择和输入只留在面板内。旧单题调用仍返回 `{id?, text}`，组调用返回 `{answers: [{questionId, id?, text}]}`。RPC 沿用 select/input 请求逐题收集，返回修改时可沿用已填写的答复。

`code` 是非空 JavaScript 字符串，不设独立字符硬上限；结构化参数与原生源码调用一致。完整源码交给 VM 编译和执行，不自动截断或拆分。沿用 256 MiB QuickJS 堆上限和现有执行时间、取消及桥接配额，语法或资源失败报告实际结果，成功子调用绝不自动重放。VM 堆上限不代表整个 Node 进程的内存上限，桥接参数、返回值和 store 配额也不是源码上限。脚本保持为工具调用和小型变换，文件内容使用文件工具。

VM 解析失败时，工具结果和折叠卡片会显示失败原因与「脚本尚未开始执行」。如果 QuickJS 提供位置，结果会标出原脚本的行和 UTF-8 字节列。展开卡片可查看短源码片段。`String.raw` 模板仍以反引号为边界。嵌入含有反引号的 Python 或 Markdown 时，可以用普通 JavaScript 字符串逐行拼接。

```js
const python = ["print('Markdown: `code`')", "print('done')"].join("\n");
```

若 QuickJS 在反引号后的字符处报 `expecting ';'`，检查这个反引号是否属于嵌入的文本。例如，.NET 泛型类型名中的反引号需要原样保留。可以在外层 JavaScript 用普通引号表示整行，多行用 `join("\n")` 连接。

```js
const line = 'Lookup("Box`1");';
```

Bash 的 `${n}` 应在 Shell 中展开。外层 JavaScript 模板（包括 `String.raw`）会提前求值；如果 `n` 只在 Bash 中定义，就会在调用工具前报 `n is not defined`。用普通 JavaScript 引号包住命令可保留 Shell 表达式。

```js
const command = ['n=demo', 'echo "${n}_end"'].join("\n");
await show((await tools.bash({ command })).ref);
```

在宿主机上执行普通前台 Bash 或 PowerShell 命令时，默认省略 `timeout`。构建和测试也一样。只有任务明确要求到时停止时才指定秒数。该期限覆盖整条命令，持续输出不会重置计时。CodeMode 的 `timeout_ms` 以毫秒计，等待子工具的时间不计入其中。[后台命令和移交](background-tasks.md)及沙箱有各自的时限。

`SHELL_START_FAILED` 若提示 `Invalid timeout`，说明参数在进程启动前被拒绝。若遇到 `SHELL_INTERRUPTED`，先查看中断原因和已经产生的结果。如果本地 Shell 在截止前已经退出，提示会注明退出码或信号，以及到期时仍在等待输出的情况。若显示 `SHELL_OUTPUT_INCOMPLETE`，进程已有退出码，但输出流没有正常结束。检查 `details.shellExecution.exitCode` 和 `details.shellExecution.output.complete`，核实实际状态后再决定是否重试。

遇到 `unexpected end of string` 时，先检查外层 JavaScript 字符串的起止符。模板中 `${value}` 的右花括号只结束插值，整个模板仍需一个反引号闭合。报出的字节列可能落在插值末尾。若报错行较长，展开详情可同时看到报错位置附近和该行末尾的源码，中间省略处用 `…` 标记。

文件内容检索优先使用已注册的 `grep`，文件名和目录枚举使用 `find` / `ls`；复杂命令使用所请求的 Bash 或 PowerShell，让程序返回真实结果。不单独解析 rg/Git 参数、预检命令中的路径或运行额外的版本/可用性子进程。原生 grep/find 固定使用主工作区及附加工作区外已安装的 rg/fd 真实路径，检索本身不启动安装器；缺少可信程序时使用已知可用的其他接口或按原有授权进行安装。不要重复执行 `rg --version`、帮助查询或可用性检查；环境事实核实一次后复用，只有安装、PATH 或执行环境确实变化时才重新核实。修改文件前仍须确认实际文件和匹配，遵循原有工作区授权与版本保护。

工具名称和参数以当前目录与 schema 为准，旧会话调用、压缩摘要和保存文档不是当前工具契约。已知有效工具直接复用；只在需要未激活工具时发现。先用 `"tool_search" in tools` 检查本脚本能否发现 Pi 工具。可用时，用 `tools.tool_search({query:name,exact:true})` 核对历史名称，只匹配完整注册名，不因其中的关键词激活其他工具。查无匹配后，选择当前可用的同类能力；目录未改变前不重复查找，不猜兼容别名，也不重跑历史成功项。默认不传 `exact` 时仍按能力或类别搜索。顶层控制工具按直接 schema 调用，MCP 工具发现仍由其当前注册服务器目录负责。

独立调用使用 `batch` 的字符串工具名描述符。`tools.NAME` 不存在且不属于脚本启动时的待就绪组时，会在读取属性时同步抛错；即使用 `Promise.allSettled([tools.NAME(...)])`，异常也会在数组构造期间发生，早于组合器调用。未捕获的 Script 异常结束执行并取消仍未完成的子调用，已经完成的效果保留且不自动重试。

```js
const result = await tools.read({ path: "package.json" });
await show(result.ref);
```

工具返回 `{ content, details, isError, ref, outputs }`。`ref` 是宿主为本次脚本签发的展示引用；`show(ref)` 展示未被脚本改写的原生结果。`text(value)`、`console.log(value)` 和 `return` 用于报告计算结果，已有图片文件用 `tools.read` 后 `await show(result.ref)` 预览。手头已有完整 PNG Base64 字符串时用 `image("data:image/png;base64," + pngBase64)`，`exit()` 成功结束脚本。

工具省略 `details` 时，脚本会收到独立的空对象 `{}`，`show(ref)` 和历史记录仍保留原始结果。混合批次按 `item.tool` 区分工具，仅对 Shell 结果读取 `item.result.details?.shellExecution?.exitCode`。缺少退出码时，命令是否成功仍未知。

### 音频附件

在交互终端里输入 `/audio "录音片段.wav"`，等编辑器显示文件名和时长，再输入问题并回车。可以使用当前工作目录下的相对路径。读取受内置 `read_media`、当前执行环境和读取规则约束。支持官方 GPT-6.3 Astra 的 ChatGPT 登录和 OpenAI API 两条用户音频路由。只选定文件时不发模型请求，单纯粘贴路径仍为文字。

- 每份草稿限一个单声道或双声道 PCM16 WAV。宿主或 MXC 读取全部样本，去掉附加元数据。无需 FFmpeg。重建后的 WAV 最多 12 MiB、20 分钟，还受[请求累计音频预算](evidence/astra-audio-requests.md)约束。长文件可改用下面的分段工具。
- 请在会话空闲时使用。音频不与图片草稿混发，不进入引导、跟进或压缩队列。`/audio-clear` 或清空输入区可取消待提交的音频。会话替换会丢弃草稿。切换模型会取消读取或解除旧音频草稿，保留编辑器正文并提示重新选择。切换失败时保留草稿。即使行首有空格，`/` 和 `!` 命令也不会带上音频或图片。路径含空格时请加引号。
- 预检失败时可重试同一份快照，修改本地文件不会修改草稿。会话接受提交后即移除草稿，音频可随会话保存。提交标记只表示已进入本地会话。网络或模型拒绝后请先检查消息记录，避免重复发送。
- 遇到 `Audio input is not supported by this model.` 时，可直接继续发文字。同一路由的后续请求会将拒绝前的音频替换成说明，保留视频画面和工具调用关系。保存的会话不变，之后仍可主动提交新音频。见[订阅音视频复测](evidence/astra-subscription-media-2026-12-26.md)。

### 音频引用

扩展工具返回 `AudioContent` 时，宿主在本次脚本内保留 WAV。脚本收到文本说明和 `ref`，调用 `await show(result.ref)` 才将音频块加入父结果。引用过期后无法再次使用。宿主保留和展示的音频各限 16 MiB Base64 字符，独立于图片限额。展示空间不足时请缩短片段。恢复文本只记录音频来源说明，不保存音频字节。

粘贴路径只会输入文字。要让模型听一小段本地录音，可说明文件路径和时间范围。若目录尚未激活该工具，先用 `tools.tool_search({query:"read_media",exact:true})` 发现，再在新脚本执行。以下示例取第 2 秒到第 5 秒之前的样本。

`read` 和 `@文件` 遇到可识别的音视频文件头时只返回类型、字节数和读取提示。`tool_search` 也接受 `读取 mp4`、`combat.mkv` 等格式和文件名查询。后缀用于发现工具，实际读取仍检查文件头、权限和路由能力。

```js
const path = "capture.wav"
const info = await tools.read_media({path, mode:"info"})
text(info.details)
if (info.details.nativeWav && info.details.toolAudio && info.details.durationSeconds >= 5) {
  const clip = await tools.read_media({path, mode:"clip", start:2, end:5, version:info.details.version})
  await show(clip.ref)
}
```

`info` 识别媒体文件头。单声道和双声道 PCM16 WAV 可直接获取时长、采样率和声道数。区间以秒计，默认从 0 到所选音轨末尾。工具按采样时刻选择左闭右开区间，重建 WAV 时去掉其他数据块，无需 FFmpeg。传回 `version` 可检查文件身份、长度和时间戳的变化。它无法证明文件内容完全相同，也不能用于编辑。

安装支持 `fd` 协议的 ffprobe 和 FFmpeg 后，`info` 可列出更多容器的轨道和时长。对纯音频文件，`clip` 默认从首条音轨开头计时，也可传 `audioTrack` 指定 `info.details.tracks` 中的流索引。区间按解码后样本计算。输出转为 16 kHz 单声道 PCM16，适合听语音，左右声道信息会丢失。容器时长可能是估算值。若解码提前结束，结果会注明实际结束时间。

工具从工作区之外的绝对 PATH 目录查找解码器。仅安装可信来源的程序。工作区内的副本不参与查找。解码器通过文件描述符接收已核验的文件，输入协议仅允许 `fd`。探测和片段解码共用 30 秒，轨道探测输出上限 256 KiB。较晚的区间可能耗时较长。程序缺失或探测失败时保留文件头信息。MXC 使用沙箱内可用的程序，无法解码时不会切换到主机。

Windows 从主目录启动或授权主目录时，也会识别 PATH 中标准 WinGet 的 `Links` 和 `Packages`、Scoop 的 `apps`。默认 `scoop\shims` 入口需要对应的 `.exe`，实际运行 `scoop\apps\ffmpeg\current\bin` 下的程序。最终文件必须位于相应安装树中，其他项目目录和授权目录的排除规则继续生效。自定义安装位置可放在工作区外。

当前仅 ChatGPT 登录的官方 Astra 支持工具音频。不支持音频的目标用文字说明省略的音轨。执行受读取权限、CodeMode 容量和[请求音频预算](evidence/astra-audio-requests.md)约束。使用 MXC 时在沙箱内读取。音频可随原始会话保留。摘要和旧版 RPC 显示省略说明，恢复时不会重新打开文件。

### MCP 音频

启用结果恢复预算后，MCP 服务可以通过标准 `audio` 块返回 `audio/wav` 或 `audio/x-wav`。在 ChatGPT 登录的官方 Astra 上，CodeMode 宿主校验来源和 WAV 结构，保留单声道或双声道 PCM16 样本，去掉文件附加信息。脚本只看到说明。对成功结果使用 `await show(result.ref)` 才会附加声音。该引用只在当前脚本有效，重复展示会重复占用预算。已有音频历史、MCP 响应大小、宿主附件和展示上限都生效。

公开 API 路由的 CodeMode 工具结果、失败调用和不支持的格式不会附加声音。可信宿主应用可单独启用 [OpenAI API 视频会话](astra-video-api.md)。MCP 原始音频、二进制资源和服务端 `_meta` 不写入 CodeMode 的文本或临时文本文件。本地来源恢复另有容量和生命周期。已展示的声音可保存在会话中，旧版 RPC 返回文本说明。服务主动写入普通文本或结构化字段的内容仍可见，请只连接可信服务。详见 [MCP 限制](../packages/mcp-bridge/README.md)。

### 视频片段

给出本地录屏路径和需要检查的时间范围即可。路径会作为文字发给模型。`read_media` 在本机读取文件，CodeMode 通过 `show` 把选中的帧和音频加入请求。比如在一段 1280×720 录屏中检查命中特效，可在工具激活后运行以下脚本。

```js
const path = "capture.mp4"
const info = await tools.read_media({path, mode:"info"})
const clip = await tools.read_media({
  path, mode:"clip", version:info.details.version,
  start:13.8, end:14.3, fps:30, audio:true,
  crop:{x:120, y:80, width:640, height:360}
})
await show(clip.ref)
```

- 时间从容器起点算，精确到微秒。第一条视频轨以显示方向为准，先旋转再按像素裁剪，PNG 预览最长边 640 像素。默认每秒 1 个采样位，`fps` 为正整数。上例有 15 个采样位。改成 0.6 秒就有 18 个，超过 CodeMode 的 16 张上限。已有展示会减少剩余容量。裁剪能减少字节数，不能减少采样位。
- 每个有画面的采样位取一帧，时间边界按源时钟的半个刻度处理，始终排除结束时刻。不会复制帧填补空档。工具中的 `slot` 从 0 开始，父结果的时间表按实际图片顺序从 1 编号。以时间表核对音画，不能用图片序号直接推算时间。
- 视频起止时间先四舍五入到微秒，画面和音轨共用这个左闭右开区间。取整后区间为空时会拒绝读取。含起始偏移的 MKV 从播放起点计时，使用 `info` 的 `durationSeconds` 选段。
- 默认无声音。`audio:true` 请求首条音轨，`audioTrack` 可另选流索引。音频起点可能晚于画面。无声、缺帧或路由不支持时查看返回说明。图像被禁用时不会抽帧。部分容器时间戳不连续，解码器会拒绝无法对齐的音轨，可改用更短区间或只取画面。
- 图像和音频分别受展示上限约束，组合产物最多 16 MiB。解码需要本机 FFmpeg 支持文件描述符、PNG 和帧清单。这里使用本地采样，未调用服务端视频工具。会话可保留展示内容，临时图片按现有 CodeMode 图片恢复规则处理。

### 原始输出与结构化数据

`content` 是展示块数组。处理小段已读文本时，先检查块的 `type === "text"`，再取 `.text`；已知旧文本的替换可直接交给 `edit`。展示内容可能包含尾部截断、诊断和分页提示，不能当作数据文档。原生前台 Bash/PowerShell 的原始组合输出和 MCP `structuredContent` 单独返回 `outputs: [{ ref, format, complete }]`。读取数据用 `readOutput`，无需重新执行生产命令：

```js
const result = await tools.bash({ command: "node report.cjs" });
const page = await readOutput(result.outputs[0].ref, {
  format: "json", path: ["results"], offset: 0, limit: 20,
});
text(page); // { data, complete, nextOffset, sourceComplete }
```

处理连续行时，用一次 `offset/limit` 读取装得下的一页。读取多个分散的 JSON 字段时，可用一次 `paths` 调用。宿主校验并解析文件一次，按请求顺序返回 `data` 数组。所有选中值共享本次返回预算，任一字段缺失会使本次读取失败。下一次调用会重新校验文件。连续读取同一文件的 JSON 页时，每个活动分支最多复用一个已解析文档和一个校验缓冲区。仅缓存不超过 4 MiB 且逗号与左括号（`[`、`{`）合计不超过 65,536 的文档，超出时照常读取。末页、失败、切换引用、驱逐和分支重置会释放缓存。

```js
const { data: [firstId, lastId, status] } = await readOutput(result.outputs[0].ref, {
  format: "json", paths: [["results", 0, "id"], ["results", 343, "id"], ["status"]],
});
```

PowerShell 管道会枚举脚本块输出的数组。传递键值统计时，为每行生成具名对象，并用 `-InputObject` 把整个数组交给 JSON 序列化。这样零行、一行和多行都能用同一段 JavaScript 读取。

```powershell
$rows = @($map.GetEnumerator() | ForEach-Object {
    [pscustomobject]@{ key = $_.Key; count = $_.Value }
})
ConvertTo-Json -InputObject $rows -Compress
```

在 CodeMode 中用 `const { data } = await readOutput(result.outputs[0].ref, { format: "json" })`，再用 `data.filter(row => row.key.startsWith(prefix))` 选择行。若生产者是 `Group-Object`，对应字段为 `$_.Name` 和 `$_.Count`。

`path` 是精确字段名或数组下标；`offset/limit` 对选中的数组或字符串分页。不传选择参数返回完整的小值，超出既有桥接预算时选择更小的字段或页。MCP 数据默认 JSON；shell 默认 text，只有输出确为一个 JSON 文档时才选择 JSON，因为 stdout/stderr 合并捕获。JSON 要求 `complete: true`，被截断的保存文件、不确定的捕获和无效 JSON 会明确报数据错误，原始执行状态保持不变。后台 shell 的日志随任务结束清理，不签发这种引用。

分页以 `nextOffset === null` 为结束条件。仍有下一页时 `complete` 为 `false`，到末页才反映源捕获状态。分页另附 `sourceComplete`，对应 `outputs[i].complete`。即使原始捕获完整，第一页也可能只含部分数据。`offset` 必须是非负安全整数，`limit` 必须是正安全整数。传入零长度会报错。

**从已有输出看图**　有文件就直接 `read` 图片。若已完成的前台命令只输出一张完整的单行 Base64 图片，可在当前脚本或后续脚本中使用下面的写法。先检查命令状态，使用已返回的原始输出引用。不要打印编码文本、发送第一页残图或重跑命令。

```js
const captured = await readOutput(ref)
if (captured.complete === true && captured.nextOffset === null) {
  image({type: "image", data: captured.data.trim()})
}
```

单张完整捕获的 PNG、JPEG、GIF 或 WebP 编码及脚本图片按每方向累计 8 Mi 个 UTF-16 代码单元的桥接预算计量，仍受原始文件捕获和消息开销约束。普通文本输出和单个 JSON 值继续限制在 1 Mi 个代码单元内。会话沿用工具图片处理设置，默认按需缩放。需要检查像素细节时，优先看局部。详见[图片和分页回归](evidence/codemode-image-pagination.md)。

数据引用与 `show` 的脚本内展示引用分开：数据引用可在当前活跃分支的后续脚本使用，也不会随脚本失败或 store 未提交而消失。脚本摘要和 `details.codemode.calls[].outputRefs` 保留引用。会话分支持有最多 256 项和 1 Mi UTF-16 内联数据，大数据使用私有捕获文件；淘汰、分支恢复、reload 和关闭使引用失效。保存文件沿用原生命令的 5 MiB 上限或 MCP 既有的 10 MiB 传输边界及临时文件寿命。文件身份、长度或摘要变化会拒绝解析。模型不能向此接口提交任意文件路径；历史结果不授予修改文件所需的当前读取证据。扩展改写/脱敏原生展示后，旧的原始数据通道失效；无数据引用的工具通过其已有结果接口读取。

Bash / PowerShell 正常结束时返回原始输出和 `details.shellExecution.exitCode`，非零退出码本身不会抛工具异常，也不需要 `allowFailure`。例如搜索无匹配和编译失败都可能返回非零，含义由调用方根据结果判断；`isError: false`、`CODEMODE_OK` 或后台 `completed` 仅表示工具调用完成，不能作为编译或测试通过的证明。启动失败、超时、取消、输入/输出不完整等工具故障仍按错误返回。保存生产命令的退出码后再截取日志，并返回保存的退出码。批处理先用一个代表性输入核实版本和依赖，确认产物后再扩大范围。自写批处理应按任务约定为失败项返回非零，分别报告成功、预期跳过和失败数；分项和总数使用相同的产物类型。

脚本直接传播辅助调用异常时，结果标明辅助调用名。独立的未处理调用保留自己的诊断，即使两次异常的文本相同。摘要单列非零退出的命令数，并逐项保留退出码和有界诊断。脚本报错后仍可使用列出的 `Data` 引用或 `Output` 路径恢复已有输出；退出码和展示裁剪各自记录。无法定位的输出引用报告 `OUTPUT_REF_UNAVAILABLE`，读取期间失效的引用报告 `OUTPUT_EXPIRED`。

原生模式中，第一次修改已有文件需要有效读取版本。Shell 或模板刚生成的文件也需先用 `read` 取得当前版本。自己干净成功的 `edit`/`write` 会在 `details.revisionContinuation="available"` 时自动保留新版本，下一次精确文本编辑或覆盖无需补读；新建文件也适用。旧 ID 失效，新行锚仍须通过相应 `read` 获取，不能把提交版本当作已经展示的 `LINE#ID`。外部变化、冲突、淘汰、超过 2 MiB 或延续不可用时再读取确切目标。缓存最多 128 份、合计 8 MiB；提交后的日志/观察失败、取消和生命周期切换不会保留可误用的新版本。单次写入的既有 1 MiB 上限保持不变。

MXC 沙箱覆盖已有文本文件或执行 `edit` 时，显式传入读取或自己干净修改返回的 SHA-256：

```js
const r = await tools.read({ path: "notes.txt" });
const written = await tools.write({ path: "notes.txt", content: "updated", snapshot: r.details.snapshot });
await tools.edit({ path: "notes.txt", snapshot: written.details.snapshot, edits: [{ oldText: "updated", newText: "continued" }] });
```

新建文件的 MXC `write` 不带 snapshot，成功后同样返回新哈希。`r.ref` 仅用于展示，不能作为 `snapshot`。哈希过期时读取并核对内容，不能忽略版本检查。MXC 跨调用按内容哈希表示版本，同内容的外部替换沿用既有语义；本次修改期间的固定身份和内容检查仍生效。成功项不回滚，失败或不确定项没有新哈希，不自动重放。

`copy`、`delete`、`move` 和 `file_batch` 不设目标数量上限，新调用共用 v3 会话记录。copy/move 可传 `items`，delete 可传 `paths`，与单值形式互斥；`file_batch` 支持 copy 与递归 delete。组装批量前，先用当前读取或干净自提交版本确认源文件和唯一匹配；新建与覆盖要明确区分。不确定时先 `dryRun`，核对失败项后再提交。工具会在任何修改前检查全部项，再进行所需授权。

### 批量编辑和写入

`file_batch` 的每个 `write` 项都要自己写明 `mode`。读取文件只提供版本依据。即使刚读过目标，工具也不会推断写入意图。局部替换用 `edit`，无需填写 `mode`。布尔字段 `overwrite` 用于 `copy`，不能代替 `write` 的 `mode`。

下面的宿主机示例假设已读取并核对 `guide.txt` 与 `summary.txt`，确认 `draft` 只出现一次，且 `new.txt` 不存在。实际调用只保留任务需要的操作。

```js
await tools.file_batch({
  operations: [
    { operation: "edit", path: "guide.txt", edits: [{ oldText: "draft", newText: "ready" }] },
    { operation: "write", mode: "overwrite", path: "summary.txt", content: "ready" },
    { operation: "write", mode: "create", path: "new.txt", content: "new" }
  ]
})
```

在 MXC 沙箱中，给每个 `edit` 和 `mode: "overwrite"` 项附上对应文件的 `snapshot`，值取自该文件最新的 `read` 结果或已确认的修改结果。新建项不带快照。缺少模式会在整批写入前报 `TOOL_ARGS_INVALID`，修正参数时不必重跑前面已完成的命令。

`file_batch` 的文件缺失、原文缺失、匹配不唯一等明确未修改失败按项记录，其余独立项继续。成功只反馈计数，正文提炼失败项的序号、路径和原因；详细回执仍可分页查询。已完成且只有这类失败的批量在 CodeMode 中返回 `CODEMODE_PARTIAL`，自动展示诊断并继续脚本，无需为此设置 `allowFailure`。这不代表所有文件都成功；修正时只提交失败项，成功项绝不自动重试。取消、授权失效、结果未知和日志故障仍停止。具体目录、链接、跨工作区和停止规则见[文件结果的完整性](execution-environments.md#文件结果的完整性)。

工具先返回完整计数和 `resultRef`。最多 16 个且符合字节预算的小结果附 `details.items`；其他结果标记 `itemsOmitted: true`，须通过 `tools.file_result({ref: result.details.resultRef, cursor, limit: 128})` 按 `nextCursor` 翻页。终态为 `succeeded`、`failed_no_change`、`partial`、`state_unknown`、`cancelled` 或未启动；仅干净成功的文本修改提供可继续使用的新 snapshot。分页限制只控制返回量。`resultRef` 绑定当前会话分支，不能作为 snapshot、文件路径或 Codemode 的展示 `ref`。dryRun 只有汇总与有界样本，没有执行记录引用。

目标已创建后的写入、stat、关闭或发布校验失败，move 已产生目标但未完成源删除，或临时候选未能清理时，MXC 返回 `requiresVerification:true`。这些不确定修改不能靠捕获异常变成可提交 store 的普通部分完成；先核对当前文件。创建前拒绝、旧哈希和目标冲突等明确未进入发布的失败仍可正常处理。

文件修改派发后若回执传输丢失、JSON 损坏、身份不匹配或快照事实无效，也按需要核验处理：可能已经发生修改，不能当作“未执行”或自动重放。派发前的明确配置/校验失败，以及工作进程返回的有效拒绝事实保留原有处理方式。

需要短暂等待时可用 `await new Promise(resolve => setTimeout(resolve, 1000))`。

工具的 `content` 由展示块组成。通过[原始输出与结构化数据](#原始输出与结构化数据)的 `readOutput` 读取受信来源；无数据引用时再使用工具已有的结果接口或保存路径。不要解析截断尾部、删除显示标记猜补缺失内容，或重新运行已成功的命令。`details.spillFileCapped` 表示日志也不完整。流已排空与返回文本完整是两件事；CodeMode 的 `resultComplete` 表示捕获完成，`outputTruncated` 单独表示原生 shell 返回文本截断。脚本后处理失败仍会显示错误并撤销本次 store 写入，成功的命令及副作用不会回滚。

工具树的短预览、CodeMode 的整体展示预算和生产者捕获是三个边界。预览裁剪后可查看详情；遇到 `CODEMODE_DISPLAY_LIMITED`，按摘要中的 `Output` 路径分段读取。脚本整轮展示达到预算时，结果会提示用 `read` 找回溢出文件。后续模型预算只保留完整的恢复提示；预算不足时通过 continuation 读取原文。溢出文件保存失败时保留已记录的脚本和子工具状态，若数据引用仍有效，可用 `readOutput` 读取已捕获内容。引用标记 `complete: false` 或保存文件标记已达上限时，只能从该来源读取已保留的部分。需要完整长输出的任务应在执行前安排保存位置。
`setTimeout(callback, ms, ...args)` 返回数值 ID，`clearTimeout(id)` 可取消它。每次脚本最多创建 256 个定时器，延时必须是 0～300000 ms 的有限数值；回调必须是函数。等待计入脚本 `timeout_ms`，即使同时存在待完成的工具调用。脚本返回、`exit()`、失败或取消时释放剩余定时器，未等待的回调不会延长已完成脚本的生命周期。没有 `setInterval`。对 `SANDBOX_CLOSED` 等终态错误，等待后重复工具调用不能恢复工作区。

`image(...)` 和 `show(ref)` 展示的图片会在脚本结束后尝试保存为私有临时文件，结果中的 `Image files: read .../images.json` 指向清单。下一回合用普通 `read` 读取清单，按其中的绝对路径读取、复制或移动图片；文件操作仍受原有工具权限控制。清单中的 `image` 是本次结果里从 1 开始的图片序号，重复图片共用文件。

每次调用最多处理前 16 张图片，单张最多 8 MiB、解码输入合计最多 16 MiB，支持 PNG/JPEG/GIF/WebP；同次调用按内容去重，不建立跨会话缓存。文件在 POSIX 上为 `0600`，Windows 上使用创建时即生效的当前用户私有 DACL。保存失败或超限时仍保留原有图片、已完成工具结果和脚本状态，并报告未保存数量；不要重跑已完成操作恢复图片。若图片文件占用的空间导致文本恢复写入失败，会回收本次图片文件并重试一次文本保存，图片附件仍保留。独立的 CodemodeSandbox API 仍只返回内容块。

文件跨会话关闭保留，同机恢复会话可继续使用历史清单路径。它们没有应用自动过期定时器，由用户或系统临时目录清理；跨机器迁移会话不迁移文件，文件被清理后路径可能失效。需要长期保存时及时通过普通工具复制到目标位置。临时目录路径过长、无法放入脚本输出预算时，文本会明确提示省略路径，完整位置仍在保存的结果元数据 `details.codemode.imageFiles` 中，原始图片和脚本状态保留。后续模型投影会完整保留清单提示前缀；若连同恢复提示也无法放入模型预算，则整体省略，通过 continuation 读取原文，避免输出不能使用的半截路径。脚本内的 `ref` 仍仅在当前调用有效，`image()` 不返回文件路径。

一张父卡片对应一次 Codemode 调用，树中每一行对应一次子工具调用。折叠时显示工具、路径或命令、状态、耗时和失败原因。成功脚本若没有子调用且有输出，折叠时显示前两行，第三行用 `+N` 标记剩余行数。长行按终端宽度裁切。展开可查看脚本和详细输出。相同输出无法唯一归属某个调用时保留在脚本输出区。

多个独立调用、且中途不需要模型判断时，使用 `batch` 明确声明各项独立。普通项失败后其余项继续；摘要只返回完成计数及失败项的序号、工具、结果引用和原因，所有原始结果在 `results[index].result`。修正时只提交失败项，成功项不自动重试。单调用照常使用；有依赖的修改 → 运行 → 检查按顺序 await，失败先核对实际状态。同一文件的修改优先合成一次 `edits[]`。宿主只对可信读取允许最多 4 个并发，写入顺序执行；MXC 保持自己的串行 owner。扩展覆盖的工具不因自己声称“只读”就自动得到并发权限。

```js
const result = await batch([
  { tool: "read", args: { path: "package.json" } },
  { tool: "read", args: { path: "README.md" } },
]);
if (result.summary.failed) text(result.summary);
for (const item of result.results) {
  if (!item.result.isError) await show(item.result.ref);
}
```

已知要对照哪些文件或区间时，一次读取，把判断所需的正文一起展示给模型。若路径和精确替换内容已知，可在同一脚本批读并核对唯一匹配，再调用一次 `file_batch({operations})`，每个文件一个 `{operation:"edit",path,edits:[{oldText,newText}]}`。宿主已记录原生读取的版本，精确替换省略 `snapshot`；沙箱读取返回 `result.details.sandbox === true` 时，每项另传该文件的 `result.details.snapshot`。遇到不熟悉的工具，可在一次 `describeTools` 中查询多个名称。

MCP 服务声明 `outputSchema` 时，`describeTools` 同时展示结构化输出的 JSON Schema。它描述远端 `structuredContent` 的字段；脚本仍通过 `ToolResult.content`、`outputs` 和对应的读取辅助函数访问结果。扩展可从 `pi.getAllTools()` 查询这个可选字段。旧缓存缺少该字段时，重新连接服务后即可取得当前声明。

每项使用普通 `callTool` 桥接、权限、调度、取消和既有调用预算。描述符的 `review: true` 仅传递该项通常的风险审查请求。取消、权限失效、结果未知、要求验证和观察/日志错误仍会失败或停止，不能把这些状态当作普通失败继续。`completed` 表示工具调用完成；命令是否通过仍须检查其真实退出码或应用状态。`Promise.all`、`Promise.allSettled` 和合法 JavaScript 保持标准语义；`batch` 不解析命令，不推断依赖，不授予额外权限。独立 CodeMode 库宿主须提供 `callTool` 才能使用此助手。

## 读取与修改

在 Auto 权限档，普通读取、查询和常规构建/测试无需额外请求审查；宿主自动识别原生文件变更、部分 shell 文件变更和 destructive MCP 声明。主模型判断不透明的 shell、MCP 或自定义调用会删除/覆盖数据、修改项目或应用状态、安装软件、修改系统设置、改写 Git 历史或向外部发送私有数据时，必须在执行前使用 `await callTool(name, args, { review: true })`。可以同时传入 `allowFailure: true` 并检查原始失败结果。`review` 仅请求审查本次调用，不传给底层工具，不覆盖明确的权限规则或边界；被拒绝后不得换一种调用形式重试。完整规则见[执行环境与权限](execution-environments.md)。

已有文件第一次编辑用 `read` 获取可靠原文和相应版本，可在同一个脚本内读取、计算并编辑，不要求 `show()` 或额外模型轮次。权限核验独立于文件版本：

```js
const original = await tools.read({ path: "example.txt" });
// 依据 original 的实际内容选择 oldText，提交时仍验证文件身份与哈希。
await tools.edit({
  path: "example.txt",
  edits: [{ oldText: "old value", newText: "new value" }],
});
// 自己干净提交的版本可继续精确文本修改；新行锚需要对应的 read。
```

小文件可整份读，大文件读取足够的连续函数或段落，尊重实际窗口和长行边界。搜索、计数、同时看几个片段也可使用适当 shell 命令；shell 读取不自动签发原生文件修订。已有且无已知变更的内容、自己的干净提交版本无需预防性重读；冲突、淘汰或延续不可用时再读。伪造 ref、旧分支 ID 和未经读取的新行锚不能作为版本证据。

脚本内允许再次调用已经结束的读取或检查，用于变更后验证；并行重叠的相同子调用仍受去重约束。失败循环、原生同批重复调用和变更保护不会因此关闭。

## 失败与结果记录

普通子失败默认抛出。`try/catch`、`Promise.allSettled` 正常处理失败并让脚本正常结束后，父调用为 `isError:false`，使用 `CODEMODE_PARTIAL`，逐项保留原始失败和 succeeded/failed/handledFailures/unhandled 计数。`callTool(name,args,{allowFailure:true})` 则直接返回真实 `isError`，仍需检查。全部子调用失败但已处理时，只表示脚本完成，不宣称子任务成功。

未捕获/丢弃的失败 Promise、未结束子调用、取消、超时、记录或观察失败仍使脚本或运行失败；需要用户输入的暂停保留原控制效果。判断依据是 VM 拒绝通知与宿主调用身份，没有新增源码解析或 Promise 改写。未捕获错误终止依赖链，但已发出的兄弟调用和 `finally` 可能已经执行；以实际回执为准，不能笼统称“后续没有执行”。多步操作不构成事务，成功副作用不回滚、不自动重放。

`describeTools`、`show` 等宿主辅助调用也返回 Promise；结束时仍未结算或未正常处理的辅助失败会阻止 store 提交，并报告具体调用。辅助调用中的 `callTool` 按原调用身份与子事实匹配，不重复计数。进度观察、变更调用日志和批次项目中的核验要求同样保留系统失败语义，不因脚本捕获而清除。

store 只在结果 hook 和全部关键结果消息观察成功后提交。最终观察或持久化失败会停止运行，保留旧 store；工具已经完成的事实不被改写为未执行。持久化发生在已观察的结果之后，若此时失败，Agent 另行报告运行错误，下一次加载仍使用旧状态。树状卡片保留失败子行并显示“completed with failures”；父调用完成不清空子失败历史。

Shell 保留真实进程状态。grep 退出 1 通常表示无匹配；只有在该具体查询的语义中明确处理这个状态，才能把空结果作为正常业务结果。不能统一忽略退出 1，也不能追加无条件成功命令来掩盖网络或写入错误。

若工具已经返回，但附加详情超限或无法序列化，Codemode 保存有界的实际结果状态并明确报告结果处理失败。这个状态不是完整的变更凭据；应检查 `/changes` 和目标当前状态，不能因为父调用失败就重做已经完成的变更。持久化本身不可用时也不会声称已保存。

## 工具发现

CodeMode 的 provider 入口说明固定。本地和 MCP 工具的激活、顺序、说明及 Schema 更新不再向入口拼接声明；完整契约按需查询。顶层控制工具、明确的系统规则、模型/会话配置和压缩仍可能改变真实请求前缀；固定入口不保证服务端缓存命中。

会话活动工具按准确注册名稳定排序，顶层声明、提示中的工具简述及规则使用一致顺序；仅重排同一工具集合不再改变前缀。普通工具的通用能力提示、Skills 展示条件和作用于该工具的规则，从允许的注册目录生成，激活/停用不会重写这些前置内容。目录和规则不授予权限，实际调用仍检查活动集、当前 Schema、Plan/Goal 及执行授权。真实规则内容更新和顶层控制工具增删仍如实发送，不保留过期契约来制造命中。跨 provider 发送边界验证见[记录](evidence/provider-prefix-matrix-2026-11-16.md)。

扩展可用 `pi.registerPendingNamespace({ name: "mcp__docs", aliases: ["docs"] }, ready, { signal })` 声明正在加载的工具组。工具按 `mcp__docs__search` 形式另行注册，完成后再兑现 `ready`。`pi.getPendingNamespaces()` 返回当前快照，等待其中一项的 `.ready` 后应重新查询活动工具。同一扩展实例可替换自己的声明，其他实例不能覆盖同名声明。加载失败、取消、替换和重载会拒绝相关等待并移除旧声明。声明只提供就绪信息，不会启用工具或授予权限。兼容旧宿主时需先检查这两个方法是否存在。

脚本开始时，CodeMode 会记录待就绪组。`ALL_TOOLS` 保持脚本开始时的快照。每次新查询和调用先检查当前已激活的准确名称，唯一的限定名大小写变体也能命中。已经等待旧声明的请求仍随旧声明结束。已知限定名可通过 `describeTools(["docs__lookup"])`、`callTool("docs__lookup", args)` 或 `tools.docs__lookup(args)` 等待相应组，单次请求最多等一分钟。多个前缀重叠时选最长的组，成员拼写有歧义时使用准确注册名。等待结束后仍需同一扩展拥有该工具，工具已激活且允许嵌套调用。取消、失败、组被替换或等待超时都不会重放调用。MCP 目录可用时，`tools.mcp_search_tools({mode:"servers"})` 会直接列出可见服务和正在连接的服务。尚未激活的工具仍需明确搜索并激活。

`ALL_TOOLS` 包含当前脚本可用工具的简述、`name`（`tools[name]` 的 JavaScript 属性）和 `toolName`（准确注册名）。使用目录中的准确名称。脚本访问 `tools.MCP__Docs__search` 或 `tools["mcp.docs.search"]` 时，大小写和标点变体可匹配唯一的活动注册名。发生冲突时使用目录中的准确属性名，带冲突后缀的生成名称也应照写。`describeTools`、`callTool` 使用 `toolName`。使用不熟悉的工具前，先读取当前完整说明和 Schema；TypeScript 摘要包含可容纳的参数约束，返回值为实际 `ToolResult`。

```js
text(ALL_TOOLS.filter(tool => tool.toolName.includes("search")));
text(await describeTools(["read"]));
```

`describeTools(names, options?)` 每次最多接受 16 个当前可用工具名。为兼容旧脚本也接受别名，但注册名优先，冲突时必须使用 `toolName`。默认返回最多 8,000 字符的文档正文；可用 `limit` 调整为 256–16,000 字符。只有返回 `[More tool documentation]` 提示时才请求续页，照抄其中的下一页 `offset` 和定义版本 `revision`，并保持名字和格式一致；所有 `offset > 0` 请求都必须带回该版本。完整文档会标记无需续页，不要自行猜测偏移重读。首页不传 `revision`；若 MCP 后台更新等原因使定义改变，会要求丢弃旧页、从 `offset:0` 且不带版本重读，不会混合两个版本。页头和续读提示不计入正文限额。

```js
// TypeScript 是便于阅读的摘要；精确约束和无法展开的类型可查询原始 JSON Schema。
text(await describeTools(["browser_exec"], { format: "json", limit: 8000 }));
// 若返回续读提示，按其给出的 offset、limit 和 revision 发起下一次请求。
// offset/limit 以 UTF-16 计数；分页保留完整 Unicode 字符，页尾可能比 limit 少一个代码单元。
```

连续翻页复用当前选择的已序列化 Schema，避免每页重新遍历全部 Schema。每个控制器只保留一组，最多 16 个、每个 65,536 个 UTF-16 代码单元，不保留工具对象或完整说明；读完、选择或目录变化、运行失败、取消和关闭时释放。每页仍重新核对当前工具权限及版本。

单个输入 Schema 沿用 65,536 字符及结构遍历保护；不可序列化或超限时明确报告限制，不能将 `unknown` 理解为任意参数都有效。工具目录变动后应从第一页重读。详情查询只读取当前工具元数据，不执行目标工具，也不激活被禁用的工具。资料较多时分轮展示，避免汇总全部文档后再次超过模型输出预算。

MCP 的完整说明通过宿主 `fullDescription` 元数据保留，工具目录说明使用摘要；实时发现和缓存恢复都不会先截掉 1,000 字符之后的内容。完整目录和缓存仍受 MCP 的 2 MiB 边界约束，旧摘要缓存会重新发现。

`ALL_TOOLS` 是本次脚本开始时的目录快照。`tools.tool_search(...)` 可以发现并激活允许使用的工具；`"mcp_search_tools" in tools` 成立时，可查询已配置的 MCP 服务器目录。发现工具缺席时，从 `ALL_TOOLS` 或顶层 schema 选择当前可用工具。激活后若工具不在脚本起始快照中，用 `await callTool(name, args)` 调用。发现结果不扩大权限，执行前仍检查当前活动工具和授权。

缺少所需工具时才搜索。准确搜索已激活本地工具会报告原名，不再激活描述碰巧匹配的其他工具；类别已用尽时也报告已激活项。MCP 搜索的结构化结果区分 `activated`、`alreadyActive`、`rejected`；只使用宿主接受的名称。无配置、无匹配和策略拒绝含义不同；搜索不是公网检索，也不执行目标工具。远端内容和发现结果均不能授予权限。

## 分支状态与限制

```js
store("nextPage", "cursor-value");
text(load("nextPage"));
```

store 只在脚本及最终结果处理成功后提交，随会话分支恢复；失败更新保留此前快照。`store(key, undefined)` 删除该键。恢复快照损坏或超限时会明确报告一次恢复失败，该次调用不执行工具，原历史文件不被修改；后续调用从空 store 继续。

只保存 ID、文件路径、游标和短摘要；本次脚本的大块结果留在局部变量，用 `show(r.ref)` 展示，不把完整 read/search/tool 结果存入 store。结果需要跨轮保留时，使用已有 Output 文件路径或通过正常工具保存文件。

`storeInfo({offset:0,limit:16})` 同步返回 `{usedChars,maxChars,maxValueChars,keyCount,entries:[{key,chars}],nextOffset}`，仅含键名和占用，不含值，也不执行工具。默认每页 16 项，`limit` 为 1–4096；`chars` 是键名加 JSON 字符串的 UTF-16 长度，单值上限只计算 JSON。按返回的 `nextOffset` 查看下一页；修改 store 或切换分支后从 0 重新查看。它反映本脚本的暂存状态，不在脚本间保留额外索引；每脚本原有的快照传输成本不变。

```js
// 容量报错后的新脚本：只查看键名和大小。
text(storeInfo());
```

确认哪些键不再需要后，再提交一个只做清理的脚本，例如 `store("已确认不用的键", undefined)`。清理脚本必须成功结束才会提交。若删除后又在同一脚本中报错，删除也不会提交。原来成功的工具操作仍已完成，不能为修复 store 而重跑。可选缓存可以自行捕获 `store()` 错误，并继续使用局部变量中已经获得的结果。

主要限额以 UTF-16 字符数计，图片与 Shell 原生输出另有自身限制：

| 范围 | 限额 |
| --- | --- |
| 每脚本子调用 | 256 次 |
| 默认/最长脚本时间 | 60 秒 / 300 秒 |
| 单 store 值的 JSON | 262,144 字符 |
| store 总体 | 1,048,576 字符，最多 4,096 个键 |
| 模型输出预算 | 默认 8,000，可设 256–16,384 |

宿主同时限制 JSON 遍历次数，防止大量被 JSON 忽略的字段耗尽处理时间。合法数字数组按实际编码长度验收。运行环境不提供 Node、文件系统、网络或计时器全局；这些能力通过宿主工具提供。

```js
// @options: {"timeout_ms":60000,"max_output_tokens":4000}
const result = await tools.read({ path: "README.md" });
await show(result.ref);
```

超出显示预算时保留有界预览和恢复位置；某些完整输出本身也有落盘上限，界面会标明。不要用重放副作用来恢复输出。每脚本独立 Worker 有固定启动成本，适合将相关操作合理合并，不保证单次简单读取比原生调用更快。

开发与验收见 [实施方案](codemode-default-execution-plan.md)、[审查复核](codemode-review-verification.md) 和 [执行记录](codemode-default-execution-log.md)。
