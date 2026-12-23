# Swarm 成员模型选择

在 Windows x64 的基线 `042656507` 上，完整命令能打开模型池，但斜杠菜单里的团队命令只有 `swarm` 和 `swarm stop`。精简菜单时遗漏了模型选择入口。恢复内置命令表中的 `swarm models`，沿用原有面板、模型授权和保存流程。

修复前，菜单列表和编辑器渲染两项断言均失败。修复后，在隔离配置中从菜单按 ↓ 和 Enter 进入模型池，勾选第二个模型并按 Ctrl+S，重新读取时两个模型均已启用。面板打开时未启动团队。普通任务输入和 Tab 补全保持原行为。本机 CLI 所用构建的 `/`、`/sw`、`/swarm` 候选均包含三个团队命令。

类型检查、12 包离线构建和 5 种 AOT 适配器检查通过。相关测试通过 63 项，跳过 1 项在线 MXC。生产代码仅新增一条静态命令定义，未改动热路径，未跑分配基准。

在仓库根目录复验

```sh
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test tests/swarm-preview.test.ts tests/tui-builtin-pickers.test.ts tests/tui-ansi-slash-correctness.test.ts
```
