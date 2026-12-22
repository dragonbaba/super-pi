# 本地构建

依赖已经安装时，在仓库根目录的 PowerShell 7 中执行：

```powershell
npm run build:offline
npm run superpi -- --offline --version
npm run superpi -- --offline --help
```

首次安装或锁文件变化后先运行 `npm ci`。构建输出位于各包的 `dist/`；删除 `.task-tmp` 不会删除这些产物。

`npm run build:offline` 就是正式本地离线构建入口。PowerShell 执行策略若拦截 npm 安装目录中的 `npm.ps1`，可以使用 npm 自带的 `npm.cmd`，不需改永久策略或另建仓库 `.cmd`/`.ps1` 构建脚本；这与在线 npm 包是否发布无关。

## Swarm Worker

`npm ci` 按平台安装锁定的 Bun 1.5.0 可选编译器。根目录 `npm run build` 和 `npm run build:offline` 在所有包成功后编译独立 Swarm Worker，用隔离 IPC 逐个核对五个适配器。构建日志会标明 Bun AOT 或 Node。默认优先使用通过校验的 AOT 程序，不要求全局安装 Bun。编译器缺失或编译、启动检查失败时，默认保留 Node。

设置 `SP_SWARM_RUNTIME=node` 可跳过编译并强制 Node。设置 `SP_SWARM_RUNTIME=bun-aot` 可要求编译和启动必须使用 AOT。详见[选择与回退](bun-aot-plan.md#本地使用)。

## 内置扩展预编译

构建 coding-agent 时，`scripts/build-extension-transforms.mjs` 沿内置 TypeScript 扩展的源码依赖图生成 `dist/core/extensions/bundled-transforms/`，不执行扩展。每个模块用真实路径和虚拟路径各转译一次。结果相同时直接复用。若仅嵌入的模块 URL 不同，构建时验证模板能逐字重建两份输出，加载时填入新目录的 URL。其他差异回退到 jiti。代价是额外一次构建期转译。

Node 仍由 jiti 解析和执行。其磁盘缓存未命中时，按仓库相对路径、源码、转译参数、jiti 版本和产物校验复用。禁用缓存、要求重建、启用 source maps、源码宿主及 Bun 保留原路径。Windows 的盘符大小写共用相对路径键，其余路径保持原大小写，嵌入的模块 URL 使用调用方路径。

增量构建成功遍历源码图后，清理当前图未生成的旧转译文件，包括旧绝对路径键、已移除模块和旧版空数组标记。清理仅匹配输出目录内的 64 位小写十六进制 JSON 文件名和已知产物结构，跳过目录、链接和未知内容。输出目录被链接重定向时构建报错。中途转译失败不会执行清理，已经写入的模块不回滚。

Windows 增量复测从 410 个文件减至 204 个，移除 204 个旧绝对路径键和 2 个其他过期产物。总大小从 3,435,114 降至 1,713,050 字节。加入路径保护后再次构建清理 0 个。小写盘符的 204 份输出均与现场转译一致，包括 2 份嵌入 URL 的模块。隔离测试覆盖失败后重建、重复构建、无关文件和目录链接。此轮未重测启动耗时。

历史 #438 在原目录的首轮冷启动为 16,311 → 4,905 ms，五轮冷启动中位数为 2,166 → 862 ms，暖启动为 743 → 695 ms。旧构建有 203 个产物，跨目录全部回退。

#453 的迁移对照在 Windows 上另设含空格的安装目录，复制源码与预构建输出，用 `npm ci --offline --ignore-scripts` 独立安装依赖，不在该目录重新构建。每组五对离线 RPC，隔离 jiti、Node 缓存和用户目录，同一对第二次启动复用缓存。40 次均返回相同的 36 个命令及顺序，每对生成 156 个 jiti 缓存文件。另在带中文、空格、# 和 $& 的测试路径验证全部 204 个产物与现场转译完全一致，包括两个嵌入 URL 的模块。当时有效产物共 1,711,424 字节。

| 从启动到 get_commands，ms | 首轮冷启动 | 冷启动中位数 | 暖启动中位数 |
| --- | ---: | ---: | ---: |
| 旧版换目录 | 2,105 | 2,062 | 739 |
| 新版换目录 | 9,729 | 891 | 719 |
| 新版换目录重新测量 | 941 | 896 | 728 |
| 新版原目录 | 880 | 852 | 686 |

新版迁移后的首次启动出现明显延迟，复测未复现，原因未确定。这些数据只支持本机冷启动中位数改善，不能保证首次启动提速。

复测时先运行 `npm run build:offline` 和 `node --test tests/bundled-extensions.test.ts`。用隔离的 TMP、TEMP、TMPDIR 和空白用户目录运行 `node scripts/superpi.mjs --offline --mode rpc --no-session`，写入一行 `{"id":"audit","type":"get_commands"}`，在收到成功响应后关闭 stdin。

## 会话界面扩展

默认启动通过 [session-ui.ts](../.sp/extensions/session-ui.ts) 一次注册 GitHub 链接组件和 TPS 通知。启动或切换会话树节点时，链接组件沿当前叶节点的父链查找最近的相关用户请求，忽略旧分支迟到的元数据。没有图形终端时，回合结束仍清除计时。

手动指定旧路径的脚本需要把 `.sp/extensions/tps.ts` 和 `.sp/extensions/prompt-url-widget.ts` 改到 `.sp/extensions/session-ui/` 下。仅加载其中一项可在仓库根目录运行以下任一命令。默认启动已包含两项，请勿重复指定。

```powershell
node scripts/superpi.mjs --no-extensions --extension .sp/extensions/session-ui/tps.ts
node scripts/superpi.mjs --no-extensions --extension .sp/extensions/session-ui/prompt-url-widget.ts
```

按上节方法对比 5 组，文件入口由 23 个变为 22 个，另有 1 个内联入口，36 个命令和顺序不变。多一个组合模块，jiti 文件由 155 个变为 156 个。冷启动中位数从 869 ms 到 861 ms，暖启动从 686 ms 到 687 ms。手动加载与分支回归见 `node --test tests/bundled-extensions.test.ts tests/allocation-cleanup-hot-paths.test.ts`。

## 入口与行为

| 命令 | 行为 |
| --- | --- |
| `npm run build:offline` | 使用现有模型数据，自动为 npm 子构建启用离线模式，默认最多并行两个包 |
| `npm run build:offline -- --jobs 1` | 同一构建计划串行执行，便于诊断和对照 |
| `npm run build:offline -- --list` | 只显示包、构建脚本和依赖，不编译或刷新数据 |
| `npm run build` | 保留原在线构建语义，AI 包会先刷新模型数据，可能访问网络 |

`--jobs N` 接受 1–32 的整数；实际并发还受依赖关系和包数限制。默认值为 CPU 可用并行度与 2 的较小值。无需再写外层 `npm --offline`，原命令仍兼容。构建离线模式与 CLI 的 `--offline` 独立，均不意味着模型推理离线。

统一入口是 `scripts/build.mjs`。构建目标仍是原来的 12 个包；执行顺序来自这些包的 `dependencies`、`devDependencies` 和 `peerDependencies`。包必须等其依赖成功结束后才能开始，循环依赖或缺失构建脚本会在启动子进程前报错。各包继续负责自己的编译、资源复制、SQLite migration 和 MXC 运行时资源打包。

每次调用仍会构建全部目标，没有引入增量缓存或跳过产物检查的捷径。启动器也不会自动重建源码。更新源码后应显式构建，再检查 `--version` 和 `--help`。

## 失败、取消与输出

首次构建失败或取消后，入口不再启动新的包，等待已经启动的 npm 子进程退出后返回非零状态。取消时可能需要等待当前包完成。输出直接继承到终端，不在 JavaScript 中缓存或逐块处理；并行包的输出可能交错，`[build] START/END` 会标记包名、耗时和退出状态。需要连续查看单包输出时使用 `--jobs 1`。

## 退役与验证

根 `package.json` 中两条重复的 `cd ... && npm run ...` 串行长命令已由统一入口替代。在线与离线模式共用一份目标集合和调度逻辑，包内仍在使用的编译、模型数据校验、资源复制和沙箱打包步骤继续由原脚本负责。

回归测试覆盖依赖顺序、开发/peer 依赖、并发上限、循环拒绝、离线参数继承、失败与取消后的进程收尾。CI 仍执行现有的构建和完整测试流程。

2026-11-04 在同一 Windows 主机、Node 26.13.0 下，对同一入口进行了三次串行和三次双并发构建，顺序为 `1, 2, 2, 1, 1, 2`。测量使用预热后的文件系统环境，所有 12 个包都实际执行，没有省略构建步骤：

| 并发数 | 三次耗时（ms） | 中位数（ms） |
| --- | --- | --- |
| 1 | 10823、11122、11037 | 11037 |
| 2 | 7446、7422、7536 | 7446 |

该对照中位数下降约 32.5%。六次构建后的 2,848 个产物文件逐文件 SHA-256 指纹完全一致，同时运行的包构建数峰值分别为 1 和 2。数据属于此机器和此版本的验收结果，不是其他硬件上的耗时保证；此前一次独立完整构建的 26.6 秒不参与这个百分比计算。

精确计数、哈希和验证命令见[验收证据](evidence/build-pipeline-2026-11-04.json)。构建调度发生在显式构建命令生命周期内，没有修改模型流、工具输出、终端渲染或其他运行时热路径。
