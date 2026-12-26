> 本文中的持久记忆功能、配置和指令仅作历史记录，已停止使用。现行用法见[独立技能和会话搜索](../packages/extensions/skills/README.md)。

# Super Pi 扩展升级评估与实施计划

核实日期为 2026-12-11。以下结果来自 Windows 本机、独立浏览器配置、临时会话及临时 SQLite 数据库。版本号用于定位对照样本。每项是否采用，取决于 Super Pi 的实际调用路径能否复现问题或测出收益。

## 首批结果

| 扩展或服务 | 决定 | 验证 |
| --- | --- | --- |
| LSP | 吸收 literal code action 能力声明和 Windows 盘符 URI 匹配修复 | 同一 Rust 文件上，rust-analyzer 从 0 项返回到 5 项。选中并应用编辑后通过离线 cargo check。[PR #429](https://github.com/dragonbaba/super-pi/pull/429) |
| Goal | 按父节点恢复当前分支状态，兼容旧会话 API | 5 万条记录连续恢复 100 次，最新记录为标准格式时从 144.89 ms 降至 0.06 ms。旧格式和无状态分支也有改善。回归覆盖旁支、清空记录、无效记录和旧队列。[复测方法](evidence/goal-state-restore.md) |
| SearXNG | 排除本轮升级 | 本机 web_search 两次查询各返回 5 条，失败引擎均为 0。两组 Mwmbl 直连对照中，新旧 User-Agent 的返回数分别同为 49 和 114。 |
| Browser Harness | 排除 0.1.13 → 0.1.16 | 两版在同一隔离 Chrome 中均能导航、截图、关闭自建标签并释放守护进程。测试覆盖本机受管浏览器流程。 |

## 后续交付

Hermes Memory 已完成[同作用域重复替换修复](https://github.com/dragonbaba/super-pi/pull/432)和[纯汉字关键词检索](https://github.com/dragonbaba/super-pi/pull/433)，可直接使用既有数据库。Plan Mode 已完成[空闲退出与分支状态修复](https://github.com/dragonbaba/super-pi/pull/434)。Statusline 已按可见页脚段恢复历史统计，RPC 启动和会话树事件的历史读取降为零。各项复现、边界和复测命令见[扩展验证记录](evidence/extension-followup-verification.md)。

## 原定范围与验收顺序

1. **Hermes Memory 的重复替换。** 通过已注册的 memory 工具在临时 USER.md 添加两个不同条目，将第一个替换成第二个，操作报告成功，临时目录中的 Markdown 写入了两份相同正文。先把这个工具入口的复现固化为回归测试，再对同一目标和作用域执行重复检查。验收覆盖原文无变化、已有相同正文、不同项目允许同文的情形，以及拒绝后 Markdown 和派生索引仍一致。[上游修复](https://github.com/chandra447/pi-hermes-memory/pull/306)
2. **Hermes Memory 的中文检索。** 在临时库保存“排查渲染卡顿先看主线程”。本地完整句命中，“渲染卡顿”和“卡顿”均为零结果。0.11.0 的搜索代码在采用其 trigram 表定义的对照库中三次均命中，显式指定项目能排除同文旁支项目。单独验证旧版 SQLite 索引升级和中断恢复，覆盖两字和多字查询、英文和 FTS 表达式、默认全局加当前项目、显式跨项目。保留 Markdown 的权威性和手动同步机制。短词回退要在代表性库上测量查询耗时。[上游搜索实现](https://github.com/chandra447/pi-hermes-memory/blob/ccdae89064e52a72a1cf55043e7a21964108fa31/src/store/sqlite-memory-store.ts)
3. **Plan Mode 的空闲退出写入。** 本地基线 0.49.3，上游 0.66.0。在从未开启计划的会话调用真实启动和退出处理器，新增了 1 条 plan-mode-state。针对这一处按分支判断实际状态变化。验收要求空闲退出、重复退出写入 0 条，同时覆盖切换分支、修改思考级别、恢复已完成计划与两个实例先后关闭。托管草稿、浮窗和讨论快捷键属于独立交互需求。[上游修复](https://github.com/narumiruna/pi-extensions/commit/757800feb8373ad64452cfa26d23f31eb84d3d40)
4. **Statusline 的无效历史读取。** 本地基线 0.41.0，上游 0.51.7。用已编译扩展处理 10,001 条记录的 RPC 会话，启动和会话树事件共取得 20,002 条历史记录，两个事件均无页脚。先消除这个路径的整表读取，再验证可见 tokens、cache、cost 的恢复、重载和增量统计。用调用计数验收无页脚时历史读取为 0，同时比较相同会话下可见页脚数值。[上游修复](https://github.com/narumiruna/pi-extensions/commit/252dcc09db9f597b8d7dfd9aa9b60414e46318b9)
5. **TUI Kit 暂缓。** 对照本地基线 0.49.3 和上游 0.76.0。本地 40 项选择菜单在每页 5 项时可前后翻页，分别激活第 6 和第 1 项。取消键设为 Escape 时，Ctrl+C 仍关闭菜单。此项验证覆盖组件输入。若后续决定引入浮窗或遇到全屏宿主拦截按键，先在实际宿主复现，再确定需要的 Kit 改动。

每个候选从当时的 main 复测。达到验收条件后独立推送，指定最终提交请求审核，等待两组 Linux 和四组 Windows 检查全部通过，再合并并同步。行为、数据归属和测量范围分别随对应改动复核。
