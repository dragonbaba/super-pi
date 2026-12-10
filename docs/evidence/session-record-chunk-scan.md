# 恢复会话时只扫描新块

4,194,338 个 UTF-16 码元的合成 JSONL 在旧读取器中产生 14,679,911 个码元的换行搜索范围。修复按新块查找换行，跨块记录仅在结束时拼接。片段数组由本次文件读取持有，完整行解析后释放其中的字符串。

Windows、Node 26.13.0，单条 32 MiB ASCII 负载以中文和 emoji 结束；两版完整解析结果相等。每侧三个独立进程的中位数，读取耗时 174.1 → 46.5 ms，CPU 172 → 48 ms，读取前后进程历史峰值 RSS 增量 318.7 → 155.5 MiB。这是会话恢复路径，未涉及流式或界面渲染热路径。

定向回归 16/16，覆盖跨块 UTF-8、CRLF、坏行、空行、无尾换行和后续记录。重跑 `node --expose-gc --test tests/session-first-user-persistence.test.ts tests/session-cwd-identity.test.ts`。类型检查和离线构建通过，构建后 CLI 和交互式恢复回归通过。
