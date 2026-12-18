# 宿主搜索忽略规则验证

基线 `b3b11cab9`。仓库外的宿主 grep 默认枚举了项目明确忽略的缓存文件。现在 grep 与 find 在启动前共用一次向上查找，识别目录和文件形式的 Git 标记。仅在没有 Git 祖先时使用 `--no-require-git`。没有变更逐行热路径、授权、MXC 或工具参数。

Windows x64 候选通过类型检查、离线构建及十个相关文件的 104 项测试，跳过 1 项 Unix 专属测试。隔离夹具位于 Git 工作树内，因此仅模拟 JS 侧祖先标记不可见，同时断言真实 rg 参数。旧实现失败，修复通过，临时去掉该参数后再次失败，恢复后通过。真实嵌套 Git 夹具保留内层 `.gen` 文件。另测单文件起点、反选、工作树文件和中途取消。

两个仓库外工程的只读探针使用 rg 15.0.0。比较 `rg --no-config --files --hidden --null` 加参数前后的候选集，再调用真实宿主工具字面搜索 `res://`，限制 5 条，确认启动参数。不含模型请求。

| 工程 | 候选文件 | 缓存文件 | 命中 | 单次耗时 |
| --- | --- | --- | --- | --- |
| primary | 20823 → 10343 | 9903 → 0 | 5 | 15 ms |
| additional | 19158 → 1545 | 7200 → 0 | 5 | 28 ms |

候选范围同时受备份和生成数据等规则影响。文件数变化不能推算冷启动提速。

```powershell
npm.cmd run check
npm.cmd run build:offline
node --expose-gc --import tsx --test --test-concurrency=2 tests/grep-display-path.test.ts tests/grep-context-stream.test.ts tests/grep-context-allocation.test.ts tests/grep-config-isolation.test.ts tests/native-execution-policy.test.ts tests/tui-hot-paths.test.ts tests/native-search-trust.test.ts tests/native-search-ignore.test.ts tests/tools-manager.test.ts tests/read-path-spellings.test.ts
```
