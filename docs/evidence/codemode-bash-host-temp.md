# CodeMode 首次 Bash 调用与宿主权限确认

> 本文保留当时的设计和验证结果。完全权限下的 Shell 自动预检已退役，现行规则见[会话权限与沙箱](../execution-environments.md#shell-命令何时需要确认)。

工具目录列出 `bash` 后，脚本曾直接调用 `bash(...)`，产生 `bash is not defined`，子调用数为零。模型可见说明现在以可执行的 `await tools.bash({command:"pwd"})` 开头。

Windows 的宿主机完全权限过去将 Git Bash 的字面 `/tmp` 子路径视作未知目标。权限检查现在使用所选 Git 安装的 `cygpath` 转换路径，并检查真实目标。回归覆盖实际创建、覆盖、删除，混合外部目标、受保护的目录链接、嵌套解释器和受限模式。另行验证默认 Bash 不可发现时，显式配置的 Git 安装仍能解析临时路径，项目覆盖和自定义启动前缀保留询问。测试夹具仅在挂载指向自己的目录时执行真实文件操作。

详情确认框过去要求先按方向键才接受 Enter。现在选项可见后即可确认高亮项。测试覆盖首次渲染前、窗口过小、粘贴、按键重复、关闭以及实际文件操作的允许和拒绝。

Windows 本地通过 125 项相关检查，离线构建完成 12 个包。相同工作负载包含 10 次预热、100 次测量、2,200 次渲染和 220 次详情缓存构建。修改前后采样分配分别为 240,240 和 256,512 字节，测量耗时约 667 和 675 毫秒。两次受控 GC 后，活动引用、待处理计时器和弹窗所有者均为零。渲染只更换按键提示文字，输入处理复用对话框的布尔状态。

重跑相关检查可使用以下命令。

```sh
node --test --test-concurrency=1 tests/host-shell-permissions.test.ts tests/host-file-permissions.test.ts tests/permission-interaction.test.ts tests/codemode-r2-description.test.ts tests/source-invariants.test.ts tests/tui-hot-paths.test.ts tests/tui-retained-source-invariants.test.ts tests/settings-json-schema.test.ts
node --expose-gc scripts/bench/permission-interaction.ts
```
