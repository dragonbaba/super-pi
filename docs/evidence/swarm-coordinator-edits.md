# 协调器与调查员的文件冲突

在 `2652e8918` 上让两个共享调查员保持工作，协调器通过 CodeMode 读取并修改第三个文件。修改被整轮读租约挡住，显示两个读租约、零排队。该计数无法判断成员此刻在读哪个文件。

派工时列出已知路径。保留回合的回执列出本批共享成员范围，提醒协调器同时核对简报和追加任务。重叠或不确定就等交接并重读。已授权的主机单文件操作按实际工具占用协调，未把范围说明当作权限。两个读取持有同一目标时依次释放，最后一次释放才放行写入。取消排队不推进版本。修改结束才允许排队的验证者启动。

离线构建后运行以下命令，235 项通过，1 项真实 MXC 条件测试跳过。使用合成模型、受控成员和会话原生文件服务，未验证在线模型遵循提示的比例。仅修改派工和工具调用边界，未修改进度或渲染热路径。

```powershell
node --expose-gc --experimental-strip-types --test --test-concurrency=1 tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-preview.test.ts tests/swarm-worker.test.ts tests/native-file-service.test.ts tests/native-file-operations.test.ts tests/native-file-revisions.test.ts
```
