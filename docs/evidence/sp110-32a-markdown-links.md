# SP110-32a 终端 Markdown 链接

基线 `6948ef964` 会把 `[文档](missing.md)` 和占位符包装成 OSC 8，支持超链接的终端只显示标签。最初版本默认接受可解析的 HTTP、HTTPS、mailto 和 file URL，拒绝控制字符。主题可替换解析函数。未解析目标按普通文本显示，保留有别于标签的原始地址。不支持 OSC 8 时也显示地址。`markdown.showLinkUrls` 默认关闭，打开后可点击链接也显示地址。后续收紧了文件链接，当前规则见 [32b](sp110-32b-local-links.md)。

从设置存储、选择器到 InteractiveMode、历史及流式消息、Markdown 行缓存、视口、终端写队列复查。每个模式持有一份读取实时主题色的 Markdown 主题，设置实际变化时使已有行与高度失效，不替换消息。选择器构造与配置持久化只发生在设置阶段。行内链接复用原有字符串、模块正则和 `URL.canParse`，未引入逐帧闭包、Promise、控制器、数组、包装对象或链接缓存。测试覆盖无效目标、定制解析、自动链接、设置搜索与重复切换、项目覆盖、重载和配置类型。

Windows x64，Node 26.13.0。暗色主题和 OSC 8 下，25 段 `中文 [Pi](https://pi.dev/i) <a@b.com> [file](file:///tmp/test%20i)`，i 为 0 到 24。每次 invalidate 后 render(100)，预热 30 次、测 150 次，前后各两轮，计时与分配分开。所有输出 SHA-256 前缀 `a45ed7163723`。首帧 13.51–14.16 → 13.72–14.04 ms，P50 0.187–0.189 → 0.192–0.199，P95 0.302–0.311 → 0.308–0.335。进程 CPU 31–77 → 32–79 ms。8 KiB 间隔采样 321602–327249 → 319236–327714 B/帧，主项 exec、inlineTokens。堆峰值增量 8.38–8.41 → 8.33 MB，释放后行和 token 引用均清空，受控 GC 增量约 −90 → −87 KB。校验带来少量时间成本。

备用屏各生成 2000 帧，采样 11072 → 11008 B/帧，释放后堆增量 1.41 → 1.35 MB。队列 20000 次写，采样 122 → 118 B/次。慢写门等待时活动、待发和意图引用 1/0/1，排空及中止后归零。三组各 150 次增长渲染最终哈希相同，P95 0.246/0.583/0.543 → 0.241/0.563/0.504 ms。类型检查、12 包离线构建和 194 项定向测试通过。未验证真实终端点击或外部应用打开。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/markdown-link-targets.test.ts tests/tui-markdown-incremental-wrap.test.ts tests/markdown-quoted-colors.test.ts tests/tui-complex-markdown.test.ts tests/alpha-markdown-ownership.test.ts tests/settings-json-schema.test.ts tests/source-invariants.test.ts tests/tui-async-owner-closeout.test.ts tests/tool-result-presentation-ui.test.ts tests/tui-tool-leaf-closeout.test.ts
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
