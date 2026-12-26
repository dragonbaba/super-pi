# CodeMode 图片和分页回归

一次前台命令已成功。工具输出保存完整，但读取整张图触发单值限制。第一页只取了 135,000 个字符，旧 `complete` 却报告原始捕获状态。脚本据此提前结束，返回缺失结束标记的 JPEG。拼全数据后又碰到了脚本的文本输出上限。

在 `850669801` 上用合成的 1368×1359 JPEG 复现。质量 85 时编码 766,188 字符通过，质量 94 时 1,250,876 字符触发 `OUTPUT_SELECTION_TOO_LARGE`。现仅给完整的单张原始图片使用累计桥接额度。文本和普通 JSON 上限保持原值。按 `nextOffset` 读到末页后再看源是否完整。详见[用法](../codemode.md#原始输出与结构化数据)。

在 Windows 的合成会话中，单次生产后直接取图和另一个无子调用的分页脚本各返回一张字节一致的图。每份结果文字少于 1,024 字符，未输出 Base64 正文。12 组测试 266 项通过、1 项环境条件跳过。未请求在线模型，无实际计费 token 数据。

同机运行文件捕获、QuickJS 和图片输出，冷启动一次后各测 8 次。小图修改前后冷启动 71/74 ms，总耗时 209/221 ms，进程 CPU 313/218 ms，峰值堆增量 8,509/8,487 KiB，GC 后增量 199/440 KiB。大图修改后为 59 ms、361 ms、391 ms、11,185 KiB、11 KiB。峰值 RSS 为进程累计值，小图两次为 373,768/372,800 KiB，大图运行后为 512,024 KiB。小图耗时及残留样本上升，单次采样不能说明有持续增长或提速。大图旧版本未完成，不作速度比较。序列化复用原载荷，按脚本计量，未新增逐块回调。每轮关闭后记录清零。1 MiB 工具输出基准 20 次，p95 为 0.433 ms。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/codemode-runtime.test.ts tests/codemode-session.test.ts tests/codemode-data-output.test.ts tests/codemode-hot-paths.test.ts tests/codemode-image-files.test.ts tests/codemode-output.test.ts tests/codemode-bounded-json.test.ts tests/codemode-r2-description.test.ts tests/codemode-shell-json.test.ts tests/codemode-worker-recovery.test.ts tests/codemode-r2-retention.test.ts tests/tool-result-presentation-source-invariants.test.ts
npm run bench:tool-output
```
