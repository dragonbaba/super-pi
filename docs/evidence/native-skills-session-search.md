# 持久记忆移除与独立技能、会话搜索

旧扩展同时维护记忆、技能和会话搜索。关闭记忆注入后，技能仍来自旧记忆目录。本次移除旧包、记忆命令和工具、自动注入、索引及项目初始化写入。保留原生技能发现和[技能管理](../../packages/extensions/skills/README.md)。[会话搜索](../../packages/extensions/session-search/README.md)按需读取 JSONL。旧会话租约路径仅用于跨版本占用保护。

在 `7547b143a` 上的移除候选通过类型检查和离线构建。定向 125 项通过，1 项因文件系统条件跳过。隔离 RPC 检查了独立管理命令、原生技能命令和旧扩展命令缺席。合成用例覆盖可信目录、单个根技能对后代的遮蔽、被忽略和重新放行的子目录、创建和移入前的检查、带 BOM 的三种换行格式下技能修补和更新后的原生重载、模拟跨盘移动、源文件删除失败后的重载与重试、并发写入保护、发布失败时的原件恢复和冲突保留、直接会话搜索、项目初始化、启动图和分片测试发现。技能面板沿用原有渲染，16、1,000、10,000 条记录均为 23 行，200 次切换后引用全部释放。没有在线模型请求。

终端和子代理测试依赖原先由旧包间接安装的 `tsx`。根项目现直接声明相同版本。隔离目录 `npm ci` 后复验类型、离线构建及下方四组测试，118 项通过，4 项真实 MXC 条件测试跳过。

本机另行复制 4 个全局技能和两组各 3、2 个项目技能，386 个文件的源和目标摘要全部一致。三个工作目录的原生发现分别命中 4、7、6 项，零诊断。未修改源数据，未提交个人技能。已有进程应重启后再检查扩展和技能来源。

```powershell
npm run check
npm run build:offline
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/native-skills.test.mjs tests/skill-metadata-retention.test.ts tests/session-anchor-search.test.mjs tests/test-runner.test.ts tests/build-pipeline.test.mjs tests/bundled-extensions.test.ts tests/tui-resource-panels.test.ts tests/tui-hot-paths.test.ts tests/project-context-retirement.test.ts tests/tool-search-category.test.ts tests/tool-search-ranking.test.ts tests/session-manager-delete.test.ts
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/tui-frame-queue.test.ts tests/subagent-parent-execution.test.ts tests/native-swarm-evaluation.test.ts tests/swarm-worker.test.ts
node --expose-gc --experimental-strip-types scripts/bench/tui-secondary-panels.ts --skills --runs 200
```
