# SP110-18 · 撤销历史的数量和容量

Windows x64，Node 26.13.0，对照 `93ca4d430`。[上游 #13059](https://github.com/earendil-works/pi/pull/13059) 限制 1,000 步。Super Pi 同时按每个 Editor 或 Input 估算 16 MiB。每次建立撤销点计 256 B 基础成本，每行或单行值计 32 B 加双字节 UTF-16 长度，每个隐藏粘贴再计 64 B 和同样的字符串成本。仅最新一步自身超过预算时单独保留，保证大输入清空后还能撤销。估值不等于 V8 实际堆上限。

按键、粘贴、历史或补全写入原有独立深拷贝，成功后再按最旧优先淘汰。两个实例私有环形数组各至多 1,000 槽，快照及数字成本分开存放，弹出和淘汰立即清引用。提交 Editor 或 Input.setValue 清空历史，普通渲染失效保留语义。失败克隆不改变旧历史。没有新增逐键包装、Promise、控制器、回调或全文编码。

同机 ABBA 本地探针，连续 1,100 次空格建立独立撤销点。五组最终文本哈希和最近 30 步撤销结果相同。下表为两个进程各自的典型 GC 后堆增量，单位 MB。

| 输入 | 保留步数 | 堆增量 | 采样峰值增量 |
| --- | --- | --- | --- |
| 千行中英提示词 | 1,101→80 | 221.64→16.26 | 222→109 |
| 同内容单行 Input | 1,100→94 | 194.94→17.03 | 216–218→142–144 |
| 隐藏 131,072 单位粘贴 | 1,101→63 | 289.47→16.68 | 290→108–109 |

短 Editor 和 Input 均从 1,100→1,000。清空后各组追踪快照全部回收。千行首键 0.16→0.16–0.17 ms，P95 0.090–0.104→0.097–0.102，CPU 125–156→109–156 ms。隐藏粘贴 CPU 78–79→109–141 ms，最大 0.64–0.74→5.76–5.81 ms，长 Input 最大 0.81–0.92→6.21–6.35 ms。仍有克隆成本及暂时堆峰值。

九组编辑基线输出一致。千行直接输入 P50 0.062→0.063 ms，采样 62,688→68,925 B/键，主分配点 `visibleWidth`，粘贴标记输入 20,303→19,972 B/键，主分配点 `structuredClone`。500 帧光标控制哈希一致，释放后缓存及弱引用为零。2,000 帧备用屏 10,864→10,913 B/帧，20,000 次写队列 120→118 B/帧。慢写门控 1/0/1，刷新和取消后归零。三组增长哈希相同，P95 0.215/0.547/0.509→0.241/0.534/0.538 ms。类型检查、12 包离线构建和 553 项定向测试通过，跳过两项真实 MXC 音频测试。

```sh
npm run build:offline
node --expose-gc --test tests/tui-undo-stack.test.ts tests/tui-b3-plan-gate.test.ts tests/tui-editor-cache-lifecycle.test.ts
node --expose-gc scripts/bench/tui-render-baseline.ts --group editor
node --expose-gc scripts/bench/tui-render-baseline.ts --group editor --sample
node --expose-gc scripts/bench/tui-b3-plan-gate.ts --candidate editor-frame --editor-update cursor --editor-lines 100 --measured 500 --warmup 50 --profile
node --expose-gc scripts/bench/tui-frame-allocations.ts --fixture production-alt --frames 2000 --warmup 200
node --expose-gc scripts/bench/tui-frame-queue-allocations.ts
node --expose-gc scripts/bench/tui-full-replay-backpressure.ts
node --expose-gc scripts/bench/tui-paced-real-leaf.ts --timing-only --growing --deliveries 150
```
