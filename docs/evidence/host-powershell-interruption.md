# Windows PowerShell 与操作中断

在 Windows 的宿主机模式中，SDK 已选定 PowerShell，工具分类扩展却在会话启动时移除了它。扩展现在保留 SDK 已启用的 PowerShell。工具未注册或当前配置未启用它时，扩展沿用原选择。权限判定和命令执行路径保持原有语义。

同一次用户中断会生成工具结束和助手停止两种事件。旧终端把前者绘成脚本失败，再显示助手中断。现在工具卡显示执行状态，助手显示一次中断提示。尚未派发的工具标记为未执行。超时、观察器失败和进程树清理失败仍展示具体原因。新记录有结构化的中断状态，旧记录通过引擎诊断和已取消调用识别。

## 验证

- Windows SDK 会话覆盖宿主机自动审核和宿主机受限模式。分类回归同时覆盖工具未注册和 SDK 未启用的配置。
- 只读回放同一段历史，助手中断提示始终为 1 条，重复的脚本错误由 1 条降为 0 条，折叠视图可见独立的清理失败原因。回放不执行历史命令。
- 助手终止记录携带独立异常时，中断提示下方会保留异常原文。普通取消消息和历史重试取消文案只显示一次中断。
- 在 Node 26.13.0 上用同一套依赖对比修改前后的折叠工具树。预热 256 次，测量 4096 次。两组各创建 1 行，完成 4352 次进度更新，事件 Promise 为 0，释放后剩余行数为 0，GC 后两项弱引用均已回收。采样分配最高的函数都是工具框的 `matchCache`。

| 每次更新或每轮进程指标 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 耗时 p50 / p95（毫秒） | 0.0024 / 0.0048 | 0.0024 / 0.0049 |
| 采样分配（字节/次） | 3565 | 3510 |
| 采样堆峰值（字节） | 67,297,176 | 67,243,992 |
| GC 后进程堆（字节） | 52,735,928 | 52,677,080 |

复测时从仓库根目录依次运行：

```powershell
npm run check
npm run build:offline -- --jobs 1
node --expose-gc --import tsx --test tests/codemode-tree.test.ts tests/codemode-independent-batch.test.ts tests/agent-settled-aborted.test.ts tests/tool-renderer-source-invariants.test.ts tests/tui-retained-source-invariants.test.ts tests/tool-search-category.test.ts
node --expose-gc scripts/bench/codemode-tree.ts
```
