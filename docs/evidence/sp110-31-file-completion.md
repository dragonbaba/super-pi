# SP110-31 · 文件补全只插入路径

从 `0b6f335b3` 提前交付 [Pi #13028](https://github.com/earendil-works/pi/pull/13028) 编辑器部分和 [9a8fec8a](https://github.com/earendil-works/pi/commit/9a8fec8a)。旧版选中 src/main.ts 会留下 @src/main.ts，模型照抄后与真实文件名冲突。内置文件候选明确标记搜索用的 @，Editor 在应用时移除这一个标记。真实 @types 路径、带空格目录及续选保留。!date 加 ./，/export 加引号，避免提交时进入命令。CLI 附件仍按[单标记规则](sp110-30b-cli-attachments.md)处理。工具参数另行交付。

生产链为 InteractiveMode 的提供方及包装器、CustomEditor、Editor、CombinedAutocompleteProvider、SelectList、onChange 和提交。首批 9 个测试在旧实现均失败。覆盖单候选 Tab、菜单 Enter、刷新前继续输入、仅替换后缀、撤销、提交、历史、光标离开、同文本替换、切换提供方及卸载。继续搜索仅保留一处触发符和位置，不复制提示保存进历史。普通按键和渲染没有新增回调、Promise、控制器、包装对象或数组。只有仍在补全路径的提供方调用才按接口生成独立行数组，每次一个，长度为当前文档行数，只重建当前行。异步提供方可持有到调用结束。未引入缓存池。千行编辑器 24 次交替替换和卸载，挂起检索全部收到取消，返回后 5 轮受控 GC 回收 72/72 个视图、编辑器及提供方弱引用。

Windows x64、Node 26.13.0，计时和分配采样分开。九组编辑器输入及移动哈希一致。千行 setText 后上键 P50 0.021→0.019 ms，输入 0.063→0.065，输入 P95 0.100→0.125，首轮均 0.40。输入采样 72,824→69,290 B/次，首位 buildLayoutText，峰值堆 23.66→23.67 MB，受控 GC 增量均 329,560 B。千行历史输入 P95 0.070→0.198，未超过 16 ms。短样本进程 CPU 读数出现 0→78 ms，不能由此推断速度提升。上述基准覆盖普通输入，未计 fd 搜索耗时。

备用屏 2,000 帧均生成 366,000 字节，CPU P95 0.0448→0.0443 ms，采样 11,120→11,074 B/帧，首位 layoutComponent。峰值 RSS 109.94→109.51 MB，释放后受控 GC 增量 1.33→1.41 MB。20,000 次写队列约 120 B/次，慢写时活动帧、等待帧和意图为 1/0/1，排空和取消后归零。三组 150 帧增长哈希相同，P95 0.221/0.529/0.497→0.228/0.525/0.525 ms。类型检查、12 包离线构建及 259 项定向测试通过。未使用真实模型。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/tui-file-completion.test.ts tests/fd-completion-pattern.test.ts tests/tui-ansi-slash-correctness.test.ts tests/tui-editor-cache-lifecycle.test.ts tests/tui-final-unmount-cache-owners.test.ts tests/tui-hot-paths.test.ts tests/tui-real-hot-paths.test.ts tests/tui-frame-hot-paths.test.ts tests/tui-frame-queue.test.ts tests/tui-retained-source-invariants.test.ts tests/tool-result-presentation-ui.test.ts tests/source-invariants.test.ts tests/cli-attachment-paths.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group editor
node --expose-gc scripts/bench/tui-render-baseline.ts --group editor --sample
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
