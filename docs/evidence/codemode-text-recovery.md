# CodeMode 纯文本溢出恢复

在纯文本展示超过预算时注入临时文件写入失败，旧版会将已成功的脚本转成失败。文件成功写入后，下一层模型预算也可能截断恢复路径。现在可选展示文件写入失败时保留有界结果、原执行状态和独立捕获的数据；已有路径通过模型投影时按完整提示保留或省略。测试核对一次 shell 执行、store 提交和下一脚本读取已有数据。

Windows 上类型检查、12 包离线构建和以下 172 项回归通过，覆盖纯文本、图片、读取边界、预算与续读。

```powershell
node --import tsx --test --test-concurrency=1 tests/codemode-session.test.ts tests/codemode-output.test.ts tests/codemode-image-files.test.ts tests/codemode-r2-display.test.ts tests/tool-result-budgeted-model-view.test.ts
```

分配核查在同一台机器和 Node v26.13.0 上依次运行基线与修复。5 次预热后，各运行 30 次相同的 72,000 字符输入，经过实际的 8,192 token 脚本投影、临时文件保存及 512 token 模型投影。两组均保存 2,160,930 字节，完整路径保留从 0/30 变为 30/30，模型视图都在预算内。采样分配 6,952,864 → 7,214,720 字节，主要位置为 `decode`、`fromStringFast` 和 `join`；堆峰值 23,982,296 → 23,634,440 字节，受控 GC 后堆 17,776,048 → 17,582,432 字节，观测的原投影、模型投影和 owner 引用均回收（3/3）。CPU 250 → 266 毫秒。这组测量用于描述完整路径保留的成本。捕获分块、文件上限和渲染调度沿用原实现。
