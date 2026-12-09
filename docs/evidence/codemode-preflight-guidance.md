# CodeMode 执行前预防

会话中出现了在 JavaScript 开头直接写 shell 命令、使用未绑定的结果变量、依赖缺失、文件版本过期和批量输出触发展示上限。预防指引放在 CodeMode 工具说明开头，并在系统提示中提示命令边界、结果绑定和按需展示。

首次调用用带结果绑定的小例子。扩大批量前用实际环境试跑一个输入，按原生退出码和产物核验。修改前取得当前文件版本。计划长输出时让生产者在首次运行时写出报告或日志，返回短摘要、路径或分页引用。使用说明提供对应步骤，并分别描述短预览、整体展示和生产者捕获的恢复方式。

Windows 上 `npm run check` 通过，`npm run build:offline` 构建 12 个包。命令 `node --import tsx --test --test-concurrency=1 tests/codemode-r2-description.test.ts tests/codemode-session.test.ts` 通过 146 项，覆盖工具说明、实际会话请求里的工具声明、批读、原生版本延续和输出展示。变更只涉及静态提示和文档，没有改动热路径，也未通过真实模型重复会话来估算错误率。
