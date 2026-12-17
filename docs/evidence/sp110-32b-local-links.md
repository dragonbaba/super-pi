# SP110-32b 会话文件链接

在 `5c67a345b` 下，终端会显示 `[文件](a.ts:12)` 的原始地址，即使会话目录中有该文件也不能点击。上游 `119d5c9e` 同步检查文件。现在首帧保留地址，布局后串行检查，命中后按会话目录转换为 file URL，去掉行列号或行区间，保留字面 @、空格、百分号和井号。显式 file URL 直接传递，原始 UNC 路径不探测。该检查只给终端生成链接，不执行打开操作。

InteractiveMode 持有会话解析器。RetainedContainer 用 try/finally 标识布局中的子组件，Markdown 在首次遇到本地目标时保存独立短字符串，复用解析、调度和 I/O 回调。每批一个 setImmediate，至多一个在途 access。检查结束后只使仍在聊天区的候选消息失效，合并请求一次刷新。无逐帧闭包、控制器、Promise 或包装对象。队列、结果表和组件集合分别最多 512 项，单个本地目标最多 4096 个 UTF-16 单元，超额保留普通文本。新请求、工具结束清空命中和缺失记录，挂起批次重新检查。历史消息在下一次重新排版时使用新结果。换会话和退出时取消调度并释放队列、组件、缓存和 UI 引用，迟到的系统回调不再通知。测试覆盖 600 项饱和、渲染抛错、删除、重绑及迟到成功。

按 `53128d97` 对照工具链。现有实现先解码一次 file URL 再查候选。实测同名干扰文件、百分号、井号、Unicode 空格、Windows UNC 转换正确。制表符和反斜杠文件名由 Linux 测试覆盖。read、ls、find、grep 自定义操作首次查询成功并取消后各只访问一次，监听器归零。沿用精确写入，不将兼容候选引入编辑。未连接网络共享、真实终端应用或远端执行环境。

Windows x64、Node 26.13.0，两轮。100 条独立历史消息各指向一个真实文件，宽 100。与同目录 accessSync 加 pathToFileURL 的同步对照比较，150 次强制重新排版和首个完整输出哈希均为 `79a82637a9d3` 前缀。同步共 15100 次查询，异步首批 100 项、一次刷新。首帧 12.35–12.46 → 11.81–12.53 ms，全部链接就绪 12.41–12.52 → 16.83–16.96 ms。热重排 P50 0.770–0.776 → 0.262，P95 1.052–1.210 → 0.428–0.441 ms，进程 CPU 156–187 → 125 ms，峰值堆增量 9.42–9.46 → 9.27–9.29 MB，释放后受控 GC 增量 116–117 → 73–76 KB，三项引用计数均归零。该对照模拟同步方案，不代表旧版已支持本地链接。

保留容器中按 [32a](sp110-32a-markdown-links.md) 的 75 个直接 URL 样本对比基线渲染器，哈希相同。P95 0.297–0.317 → 0.313–0.329 ms，CPU 31–47 → 46–63 ms，分配采样 320489–320687 → 327220–329511 B/帧，主项 exec 和 inlineTokens。备用屏 2000 帧采样 10976 → 10846 B/帧，释放后堆增量 1.32 → 1.34 MB。20000 次写队列采样 121 → 119 B/次，慢写活动、待发和意图引用 1/0/1，排空和取消后为零。三组各 150 帧增长输出相同，P95 0.249/0.529/0.488 → 0.213/0.532/0.508 ms。类型检查、12 包离线构建及 374 项定向测试通过。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/markdown-link-targets.test.ts tests/markdown-local-links.test.ts tests/read-path-spellings.test.ts tests/tui-retained-source-invariants.test.ts tests/tui-retained-transcript.test.ts tests/tui-real-hot-paths.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-frame-queue.test.ts tests/tui-final-unmount-cache-owners.test.ts tests/tui-markdown-incremental-wrap.test.ts tests/markdown-quoted-colors.test.ts tests/tui-complex-markdown.test.ts tests/alpha-markdown-ownership.test.ts tests/settings-json-schema.test.ts tests/source-invariants.test.ts tests/tui-async-owner-closeout.test.ts tests/tool-result-presentation-ui.test.ts tests/tui-tool-leaf-closeout.test.ts
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
