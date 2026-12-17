# SP110-30d · 兼容读取命中提示与精确编辑

基线 `ac22989cc`，Windows x64，Node 26.13.0。对照 [0eff2eb1](https://github.com/earendil-works/pi/commit/0eff2eb1)、[b6ec4209](https://github.com/earendil-works/pi/commit/b6ec4209)。只存在 `@a b.txt`（普通空格）时，读取 `@a　b.txt`（全角空格）原先只给正文。守卫的编辑失败后会搜索近似路径，原生单次和批次编辑会误报 REVISION_REQUIRED，快照也会按错误拼写查找。

采用[读取与修改的文件名](../execution-environments.md#读取与修改的文件名)约定。编辑、写入、创建和队列均只使用精确目标。缺版本时原生编辑只对该名字做一次 lstat，缺失返回 ENOENT，存在仍要求读取。编辑和批次失败不走邻近名称查找。两个文件独立读取后能在同一批次分别编辑。读取兼容命中不授予之后新出现的字面文件任何编辑证据。

- 宿主策略把选中的拼写与已核准路径绑定。默认 SDK、自定义后端和 Agent 从现有候选查找取回成功拼写，只有兼容命中才生成提示。精确命中仍返回原有内容。兼容提示给出可复制 JSON 路径和字符码位，保留所有 `@`。没有为显示重新查找或根据 realpath 推断用户所写名称。
- 实际读取凭据决定快照目标，提示不参与正文、哈希或行号。在原生完整和紧凑快照中，提示与快照合为配对的元数据。CodeMode 展示后，下一次离线模型请求包含实际名字和快照，随后的批量编辑成功。Evidence Ledger 用本次请求的匹配结果生成引用，按包含提示的实际令牌数复核收益和预算。保持授权消费、撤销和身份检查。没有增加逐行或缓存查找回调、控制器或常驻表，匹配记录按调用释放。
- 验证文字、文件 URL、Unicode 空格、弯引号与分解重音、续页、授权后出现同名文件、重新授权及错误分支。Windows 按现有策略禁用真实 Ledger 命中，非 Windows 测试要求精确与兼容交替读取产生 3 次命中。未接入真实提供商、远程后端、macOS 或 MXC。

## 同机成本

从基线和候选分别载入 read、path-utils。`@a b.txt` 正文为 `read 行一` 加 LF 重复 128 行。每种拼写预热 50 次，测 600 次，计时和分配各按基线、候选、候选、基线跑。所有正文 SHA-256 前缀 `eae71396123d0eee`。精确读取无提示，兼容读取每轮新增 600 条提示。输出增加，仅报告成本。

| 指标 | 精确读取 | 兼容命中 |
| --- | --- | --- |
| 首次耗时 ms | 12.13/2.68 → 2.63/2.28，基线首轮异常 | 0.78–0.87 → 0.90–0.98 |
| P50 ms | 0.350 → 0.340–0.343 | 0.379–0.389 → 0.377–0.388 |
| P95 ms | 0.496–0.498 → 0.454–0.490 | 0.522–0.527 → 0.527–0.545 |
| CPU ms | 328–344 → 249–296 | 266–297 → 282–329 |
| 采样 B/次，主点均为 split | 50,006–50,755 → 49,886–51,144 | 59,302–59,663 → 59,606–62,228 |
| 分配轮堆峰值最高 MB | 27.30 → 27.25 | 28.07 → 28.05 |
| 强制 GC 后增量最高 B | 239,656 → 239,424 | 76,856 → 97,688 |

读窗口前后均读 66,256,896 字节，24 次开关、264 次 read，主分配点 decode。堆峰值 35.49 → 35.50 MB。11 个引用残留 0。Ledger 十万次结构查询，4 个引用均释放。

## 复跑

`npm run check` 和 `npm run build:offline` 通过，12 包。`node --expose-gc --test --test-concurrency=1 tests/read-spelling-notice.test.ts tests/codemode-session.test.ts tests/native-execution-policy.test.ts tests/evidence-ledger-read.test.ts tests/evidence-ledger-source-invariants.test.ts tests/read-evidence-result-boundaries.test.ts tests/tool-loop-repeat-hot-paths.test.ts`。读窗口用 `node --expose-gc scripts/bench/read-windowing.ts` 加 `corrected-timing`、`allocation`、`gc`，Ledger 用 `node --expose-gc scripts/bench/evidence-ledger.ts gc <任务临时目录>`。

初轮 704 项，659 通过、44 条件跳过。子代理目录替换断言失败一次，原策略文件连续五次 29/29 通过，独立跟踪身份精度。补齐原生 ENOENT 后 512 项中 509 通过、2 跳过、1 项打包测试需要 npm_execpath，指定本机 npm 入口后源交付与打包测试 2/2 通过。
