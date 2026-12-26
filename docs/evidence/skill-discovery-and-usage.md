# 技能发现与使用记录

`/session-status` 的 Skills 区使用当前目录和当前分支。页面按需统计，关闭后不保留统计索引，不写入文件、会话或提示。

- Base prompt 取自宿主基础提示的技能段，受 read 可用性和 disable-model-invocation 影响。扩展可能移动该段，原始提示覆盖也可能替换它。这个数字不能证明服务端收到了哪些内容。
- Expanded skill blocks 统计与当前名称和路径一致的用户消息技能块。它通常来自显式 `/skill:name`，手工粘贴完全相同的块也会计入。
- Successful read calls 统计与当前技能路径匹配的直接 read 和 CodeMode 成功子调用，包括局部读取。即使后续脚本处理失败，已成功的读取仍然计入。Body previews 只统计现有结果或预览中包含完整文件头及其后正文片段的次数。截断、从正文中间开始、路径别名、目录变更、旧记录和其他读取方式可能漏计。这些数字不能证明阅读完整或遵循了技能。

发现使用 4096 字节探测窗口。常规短文件头无需加载整个正文。超长、损坏或跨边界的文件头仍走完整解析。没有新增跨轮次元数据缓存。更新后用 `/reload` 重新发现。显式展开仍读取当前文件，动态指令沿用原有按内容变化更新的逻辑。

Windows 本机，24 个合成技能各有 1 MiB 正文，7 次独立扫描前主动 GC。发现中位数从 21.73 ms 降至 3.72 ms。该负载只测大正文发现，不能推算日常启动时间。另测 3 种换行、BOM、跨界中文、禁用、异常 YAML 边界、直接读取、嵌套读取与会话统计。

```powershell
npm run build:offline
node --test tests/skill-metadata-retention.test.ts tests/codemode-session.test.ts tests/dynamic-instructions.test.ts tests/cache-overlap.test.ts
```
