# CodeMode 调用与后台任务查询

一次会话有 7 次 CodeMode 失败。两次脚本在查询已完成任务时裸调用 `tasks`，并把任务 ID 末尾的序号截掉。其余失败涉及首次覆盖已有文件、混用展示与数据引用、把内容块数组当字符串，以及传入裸 Base64。另有批处理退出 0，但程序报告目标全部失败。

CodeMode 的工具说明给出文件版本、结果形状、图片入参及批处理计数的使用规则。后台完成通知为每项列出的任务生成带完整 ID 的状态查询参数，指向顶层控制工具。数据引用不可用时，错误提示给出正确字段和输出恢复路径。

Windows 离线回归从 Bash 和 PowerShell 完成通知中取出参数，提交给同一会话的顶层 `tasks`，核对返回的任务 ID 和退出码。子代理用例核对同一通知中已取消和已完成两项任务的查询参数。五个测试文件共 221 项通过，1 项 POSIX 专用用例跳过。此验证覆盖工具行为与通知内容，线上模型误用率尚未测量。

```sh
node --experimental-strip-types --test --test-concurrency=1 tests/background-shell-tasks.test.ts tests/subagent-management.test.ts tests/codemode-r2-description.test.ts tests/codemode-session.test.ts tests/codemode-data-output.test.ts
```
