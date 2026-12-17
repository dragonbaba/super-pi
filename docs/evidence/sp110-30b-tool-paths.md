# SP110-30b · 工具路径中的字面 @

基线 `c300b36be` 已先交付[补全](sp110-31-file-completion.md)和 [CLI 附件](sp110-30b-cli-attachments.md)。对照 [Pi #13028](https://github.com/earendil-works/pi/pull/13028)，在 Windows x64、Node 26.13.0 隔离目录并排放置 paper.txt 和 @paper.txt。原异步读和编辑预览命中普通文件，单次和批量写入先后把普通文件改成 single 和 batch，带 @ 的原件没变。修复后四条路径均命中字面文件，普通文件保持原字节。CLI 的 `@paper.txt` 和 `@@paper.txt` 前后均分别附加普通文件和带 @ 的文件。

移除工具解析、Agent harness、原生文件层及权限控制中的前缀剥离。写入守卫删掉未用的旧 helper，恢复提示复用原生路径，验证范围、截图、计划导出都保留 @。显式图片本来就允许，原跳过条件属于音频。`/audio` 保留本地原名，仍拒绝网络和 URI 形式，普通粘贴不自动加载相对路径。旧会话无绑定的 @ 读取不恢复覆盖权限，单次写入核对收据目标和磁盘哈希，批次保留已绑定意图。两文件同内容也不能交叉授权。

同机验证覆盖单次及批量创建、覆盖、精确及锚点编辑、移动、删除、真实审批对话框、身份变化、中断、部分结果、重开、只读和反向目录拒绝。检查 read、grep、find、ls、ast_search 的宿主授权目标，另测沙箱策略及 MXC 读、搜、写 worker。未启动真实 MXC、浏览器或提供商。Unicode 空格与截图候选留给 30c/30d。

## 分配和生命周期

路径选择在调用、结果或恢复时发生。工具循环到失败提示、验证范围、写入证据和读取恢复均未增加逐项回调、Promise、控制器、缓存或队列。AST 跟进共享函数。以下是防回归对照，不据此声称提速。

- 工具循环用基线扩展源码和候选交替两轮，共用当前依赖。每轮预热 32 次，测 256 次。64 字符和 1 Mi 字符分别扫描 50,688 和 536,890,112 字节，各 256 次摘要，结果重复扫描和摘要均为零。大输入 P95 基线 1.163–1.177 ms，候选 1.161–1.184 ms，CPU 281–297 / 265–281 ms。采样主点 text，20,714–22,121 / 21,138–22,059 B/次。小输入主点 invoke，候选最高 6,478 B/次，基线最高 5,988。首轮基线大输入堆峰值 62.60 MB，清理后 57.46 MB，次轮 54.87 / 49.71 MB，候选约 54.86 / 49.70 MB。另测失败与取消，GC 后 288 个引用残留 0。
- 原生 v3 候选 copy、move、delete、file_batch 各 64 目标，堆峰值 53.37 MB，回收后 25.52 MB，449 个计划及树引用残留 0。TUI 2,000 帧 CPU P95 0.0448 → 0.0444 ms，采样 11,020 → 11,127 B/帧，主点 layoutComponent / renderComponentsViewport，RSS 峰值 109.27 → 108.47 MB，释放后堆增量 1.35 → 1.33 MB，各 2 次 minor 和 1 次 major GC。队列 20,000 帧采样 117 → 121 B/帧，回放 flush 和 abort 后无残留。三种增长场景各 150 次写入，最终哈希相同，正文首帧 1.204 → 1.284 ms，代码峰值 0.639 → 0.762 ms。

## 复跑

`npm run check`，`npm run build:offline`（12/12），再运行 `node --expose-gc --test --test-concurrency=1 tests/literal-tool-paths.test.ts tests/batch-path-semantics.test.ts tests/native-execution-policy.test.ts tests/mxc-file-worker.test.ts tests/mxc-file-mutation-worker-v3.test.mjs tests/tool-loop-repeat-hot-paths.test.ts`。扩展验证合计 658 项，653 通过，5 项因平台、文件系统拼写和真实 MXC 条件跳过。

在仓库根目录用 `node --expose-gc` 运行 `scripts/bench/` 下的 `tool-loop-repeat.ts`（传入仓库根目录比较成功路径，不传另测失败）、`file-mutations-v3.ts`（环境变量 `SP_FILE_BENCH_TARGETS=64`）、`tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200`、`tui-frame-queue-allocations.ts`、`tui-full-replay-backpressure.ts` 和 `tui-paced-real-leaf.ts --timing-only --growing --deliveries 150`。
