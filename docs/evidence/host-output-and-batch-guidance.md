# 完全权限的日志重定向和批量写入说明

> 本文保留当时的设计和验证结果。完全权限下的 Shell 自动预检已退役，现行规则见[会话权限与沙箱](../execution-environments.md#shell-命令何时需要确认)。

基线 `75b786cc2`。用合成命令和临时文件复现，不执行原项目命令，不连接线上模型。

## 重定向

宿主机完全权限下，构建命令单独执行可以通过授权，加上 `*> "$env:BUILD_LOG"` 后触发不确定目标确认。原逻辑对变量输出和目标未知的删除都应用同一条确认规则。

现有两套分析共用一次调用的记录。每次识别变更时记录是否仍然只有变量输出重定向，遇到其他变更就取消这个标记。无需展开变量、推测命令意图或重扫命令。仅当两套分析完整、处于完全权限模式且没有适用的路径限制时免去对应的额外询问。超过段数或嵌套上限时保留确认，并验证下一次普通重定向仍可直接运行。显式规则照常判断。人工确认框中相同的工作目录只展示一次。

- 对照 48 个宿主机完全权限和受限权限决策，只有 4 个完全权限变量输出样本由询问改为放行。其他 44 个一致，含删除、移动、命令替换及混合命令。
- 编译后的授权入口检查 6 次。两种日志文件名和一次混合请求后的独立授权共 3 次无需询问，受限模式 2 次和混合删除 1 次均询问。6 个分析对象完全释放，留存对象及缓存字节均为 0。
- 在独立临时目录通过原生 PowerShell 和 CodeMode 实际写入文件，内容核对成功，弹窗 0 次。另测 Auto 审查、路径限制、显式允许或拒绝与敏感目标保护。

## 批量写入

原生 `read` 后调用 `file_batch` 时缺少 `write.mode`，旧版在写入前返回 `TOOL_ARGS_INVALID`。模型说明原先以精确替换为例，未展示批量写入的参数。现在 CodeMode、工具和字段说明明确区分局部编辑、整文件覆盖与新建。缺参诊断直接提供字段示例。没有默认模式、隐式覆盖或重试。

- 直接执行模型收到的示例，核对三个文件的结果。另测缺少模式时，新文件未创建，已有文件及同批的编辑目标均未改动。
- 对照 120 组输入，覆盖四种快照校验入口、五种模式值、三类快照输入和两类正文。校验通过时比较规范化结果，失败时比较错误类别，结果全部一致。

## 复验

授权改动位于请求准备阶段，工具说明在注册时生成。未改动流式进度、输出处理或渲染热路径。Shell 分析源码约束通过。

Windows 离线类型检查和构建通过，确认默认使用 Bun AOT，5 个适配器检查通过。最初定向检查 8/8，全量 562 个测试单元，7,528 项通过、137 项跳过、0 项失败或取消。增加分析提前终止的保护后，重跑 11 个权限和分析测试文件，102 项通过，1 项仅适用 POSIX 的检查跳过。

```powershell
npm.cmd run check
npm.cmd run build:offline
node --expose-gc --experimental-strip-types --test --test-name-pattern="incomplete shell scans|variable log redirection|advertised file_batch|prior read never supplies|native file_batch uses|authorization scanners and cache" tests/host-shell-permissions.test.ts tests/auto-review.test.ts tests/codemode-session.test.ts tests/shell-analysis-source-invariants.test.ts
npm.cmd test -- --keep-going
```
