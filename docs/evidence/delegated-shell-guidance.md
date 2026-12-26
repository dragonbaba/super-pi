# 成员工具验证

委派 Shell 的说明曾暴露主控专用的后台任务参数。成员误传后，异常会关闭父子通信。现在主控保留后台管理，委派工具只展示前台参数。父端在派发前返回未执行回执，原成员可继续工作。原生搜索和修改建议按当前可用工具生成。

本地模拟接口下，编译后的同一成员先直接调用，再通过 CodeMode 传入后台参数。两次均被拒绝，目标文件未产生，第三次读取成功，成员正常交卷。普通子代理同步验证拒绝和后续读取。另测主控后台命令启动、查询、取消和清理。未调用在线模型。

复跑命令为 `node --expose-gc --experimental-strip-types --test --test-name-pattern="stale background|hosted bash inherits|background shell|workspace choices" tests/swarm-preview.test.ts tests/subagent-parent-execution.test.ts tests/swarm-host.test.ts tests/prompt-composition.test.ts`。
