# SP110-28 · 项目规则文件去重

基线 `f2bc418d5`，Windows x64，Node 26.13.0。复核 [Pi #13027](https://github.com/earendil-works/pi/pull/13027)。DefaultResourceLoader.reload 发现上下文后，AgentSession 将列表交给 buildSystemPromptComposition，后者逐项写入项目指令。原实现按展示路径比较，规则会重复进入模型提示。

| 本地复现 | 修复前 | 修复后 |
| --- | --- | --- |
| 全局目录是项目的 junction，另有外层规则及子目录 override | 4 份，含两次全局规则 | 3 份，重载后更新全局内容，保留显式别名 |
| 普通 Windows 目录 Demo 与 demo | 2 份 | 1 份 |
| 近层 CLAUDE.md 链接到祖先 AGENTS.md | 2 份 | 1 份，有全局配置时优先全局，否则保留近层路径 |
| 嵌套工作树中子文件链接主文件 | 0 份 | 保留工作树路径 1 份 |

按规范化目录和文件名识别工作树覆盖位置，再由现有 canonicalizePath 解析实际文件。已存在的文件在本机通过原生 realpath 获取磁盘拼写。没有统一转小写，实测启用目录大小写敏感后 Case 与 case 两个不同文件均保留。主仓库文件本身是链接时也能正确覆盖，移除子文件后恢复继承。保留原候选优先级、上层到下层顺序和读取失败处理。未扩展到硬链接身份或更改项目权限。扩展发现另见 SP110-29。

仅影响资源加载和重载，未改热路径，跳过分配基准。四项新增测试先在旧实现失败，修复后通过。类型检查、12 包离线构建和 83 项定向测试通过。文件链接权限不足的 Windows 环境会跳过相应用例，本机均执行。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/context-file-identity.test.ts tests/resource-source-identity.test.ts tests/project-trust-decisions.test.ts tests/project-trust-conflicts.test.ts tests/prompt-composition.test.ts tests/prefix-production-assembly.test.ts tests/prefix-production-diagnostics.test.ts tests/prefix-determinism.test.ts tests/alpha-session-replacement.test.ts tests/source-invariants.test.ts
```
