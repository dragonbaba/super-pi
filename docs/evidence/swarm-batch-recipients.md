# Swarm 批量派工拒绝

一批任务中包含已结束的共享成员时，旧报错只提示检查状态。协调器现在按提交顺序列出不可用的共享成员及其状态。未知地址与盲组只显示相同的序号提示，不回显未验证地址、任务正文或盲组状态。重复成员使用登记名提示。名单预检和协作板的整批容量校验均在投递前完成。

离线回归混合两名已完成成员、待命、休眠、工作中、盲组和未知目标。拒绝后版本和队列不变，休眠成员未被唤醒。修正后两名成员各读取一条新任务。另测大小写重复和 256 个不可用目标的摘要。Windows 通过类型检查和 288 项测试，真实 MXC 跳过 1 项。仅调整显式派工校验和工具说明，未改动热路径。

```sh
npm run check
node --expose-gc --test tests/swarm-team.test.ts tests/swarm-host.test.ts tests/swarm-admission.test.ts tests/worker-dock.test.ts tests/swarm-panel.test.ts tests/swarm-preview.test.ts
```
