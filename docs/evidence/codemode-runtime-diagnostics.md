# CodeMode 脚本诊断与命令退出状态

在 CodeMode 脚本中直接写 shell 语法时，分号诊断缺少正确放置命令的提示。子命令执行后如果脚本使用未绑定的结果变量，错误没有说明如何取回已有输出；旧的截断附注还会把非零退出的命令称为成功。

编译诊断给出按当前 shell 工具传入命令的提示，运行时引用错误提示检查返回值绑定。摘要单列非零退出计数并保留退出码；有保存输出时指向既有数据引用或路径。脚本状态、子工具事实、store 提交及历史结果渲染沿用原语义。修改在每次脚本结束时处理有界调用摘要，不涉及每次进度更新、输出捕获或渲染热路径。

Windows 上 `npm run check`、12 个包的 `npm run build:offline` 以及以下 189 项回归通过。复现覆盖裸 shell 未启动子工具、变量错误后恢复时生产者执行一次、退出 49 与裁剪同时出现，以及历史诊断兼容。

```powershell
node --import tsx --test --test-concurrency=1 tests/codemode-session.test.ts tests/codemode-shell-json.test.ts tests/codemode-tree.test.ts tests/codemode-file-retention.test.ts tests/codemode-partial-results.test.ts tests/codemode-r2-display.test.ts
```
