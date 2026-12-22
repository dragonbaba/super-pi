# 两个读者并行时的 Bash 路径列表

Windows x64，Node v26.13.0，基线 `2478018bc`。工作区内有两个读者，没有排队任务。协调器获准继续调查，但 CodeMode 提交的复合搜索被判定为独占操作。此前写入交接的修复不涉及这种状态。

## 复现与处理

基线中，命令开头的目录列举和管道过滤能共享读租约。首个失败段为带有 `tools/{first,second}.py` 形式路径参数的 `rg` 搜索。保持两个读者不变，只改为两个显式文件名即可通过。

调度复用现有词法表，区分固定目录前缀的路径和可能展开成选项的单词。不会展开列表、生成新命令或增加轮询。仅普通读取程序的纯字面目录路径可用此规则。参数数量敏感的 `uniq`、结构化子命令、未知扩展、写重定向和其他段的写入仍需独占。权限检查、Plan 模式和代跑验收继续使用原始命令和原判定。

## 验证

- 编译后的交互会话使用模拟模型和两个受控读者，在隔离文件上实际执行 CodeMode、Bash、`rg` 和 `readOutput`。基线在执行前报忙。修复后连续三次退出码均为 0，目录过滤、两个源文件和中文搜索结果均返回。每次保持两个读者、零排队、工作区代次不变。未调用外部模型。
- 一次租约判断只进行一次 Bash 分词。反例覆盖命令前缀、排队作者、独占作者、后台命令、动态参数、重定向和 PowerShell。作者交还后同一搜索重新获准，只有写入推进代次。本次改动不涉及逐帧、逐增量或进度事件热路径。
- `npm run check`、`npm run build:offline` 的 12 个包和 `npm run test:hot` 的 140 项检查通过。19 个相关文件中 404 项通过，2 项跳过，分别为平台限定的 Bash 用例和可选在线 MXC 用例。

构建后可复跑最小回归。

```sh
node --expose-gc --experimental-strip-types --test tests/readonly-shell-command.test.ts tests/shell-analysis-source-invariants.test.ts tests/swarm-team.test.ts
```
