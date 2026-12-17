# SP110-33 后台包更新检查

`2ec2bbd57` 启动检查在 `git ls-remote` 设置了 `GIT_TERMINAL_PROMPT=0`，仍允许默认 SSH 向终端提问。隔离的模拟 Git 在首次远端查询记录到 SSH 参数缺失，两个回归用例失败。对应上游 `f083a529`。

后台检查的上游引用和 HEAD 查询共用一次配置判断。默认传输使用 [OpenSSH 批处理模式](https://man.openbsd.org/ssh_config.5#BatchMode)。按 [Git 环境变量](https://git-scm.com/docs/git) 和 [Git 配置优先级](https://git-scm.com/docs/git-config) 保留 `GIT_SSH_COMMAND`、`GIT_SSH` 和 `core.sshCommand`。显式传输自行负责无人值守。缺少环境覆盖时每个 Git 包多一次本地配置键名查询，不读取配置值。查询失败、传输失败沿用本次跳过，父进程环境及安装更新命令不变。此项不涉及渲染或事件热路径。

Windows，Node 26.13.0。修复后两次远端查询均收到批处理选项。覆盖三种显式设置、离线跳过、配置失败、传输退出 128 及下一次成功。Git 2.56.1 仅允许 file 协议，用独立临时仓库和克隆执行实际检查，同步时 0 项、源仓库前进后 1 项、设置显式传输后仍 1 项。用空配置运行 `ssh -G` 对比，batchmode 从 no 变为 yes。无真实 SSH 连接、密钥或交互终端提示实验。类型检查、12 包离线构建和 38 项定向测试通过。

```sh
npm run check
npm run build:offline
node --expose-gc --test --test-concurrency=1 tests/package-update-ssh.test.ts tests/local-package-identity.test.ts tests/dependency-security-compat.test.ts tests/source-invariants.test.ts
```
