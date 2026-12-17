# SP110-30e · 子代理工作目录的文件标识

基线 `4da563fd8`，Windows x64，Node 26.13.0。此前一次目录替换后未报身份变更，随后五轮原策略测试通过。未保留当时两个目录的原始标识，无法把那次失败唯一归因于精度损失。

独立验证发现，原生与兼容授权均用 number 传递设备和文件标识。首次检查 32 个临时工作目录，23 个 inode 转为 number 后与文件系统原值不同。随后让基线和候选的 `prepareNativeDelegation` 对同一批 32 个新目录分别授予只读权限，逐项将授权字段转为 bigint 与 `lstat(cwd, { bigint: true })` 比较。基线 21 个不一致，候选 0 个。具体比例取决于文件系统分配的标识。

两处签发、消费和启动前复核统一使用 bigint。授权仍是单次调用的非枚举属性，输入 JSON 不变，检查点延用精确十进制字符串。目录身份变更和已撤销授权仍拒绝。离线子进程测试在准备提示词时替换测试目录，原调用没有启动子进程，下一次重新授权后新目录有且仅有一个就绪标记。只改动授权和启动检查，未修改热路径，跳过分配基准。

`npm run check` 和 `npm run build:offline` 通过，12 包。`node --expose-gc --test --test-concurrency=1 tests/native-execution-policy.test.ts tests/permission-interaction.test.ts tests/subagent-management.test.ts tests/subagent-hot-paths.test.ts tests/subagent-parent-channel.test.ts tests/subagent-parent-execution.test.ts tests/subagent-stream.test.ts tests/source-invariants.test.ts tests/bundled-extensions.test.ts` 共 183 项，179 通过，Windows 上跳过 1 项 POSIX 和 3 项真实 MXC 测试。
